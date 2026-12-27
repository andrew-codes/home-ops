// The review's choice for the connection limit: at most three new connections to the guest
// in any two minutes, and a fourth waits for its slot, within a deadline. Replays the
// orders the spec check of that rule walked against connection_limit.py, with its clock
// and sleep in the test's hands.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const scripts = path.join(__dirname, "..")

const directories: string[] = []
afterAll(() => {
  directories.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})
const temporaryLog = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connection-limit-"))
  directories.push(dir)
  return path.join(dir, "connections")
}

const python = (source: string, ...args: string[]) => {
  const done = spawnSync("python3", ["-c", source, ...args], {
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: scripts },
  })
  if (done.status !== 0) throw new Error(done.stderr)
  return JSON.parse(done.stdout)
}

// Asks for a slot at each time given; a wait moves the clock on. Answers when each
// connection was let through, or null for none.
const replay = `
import json, sys
import connection_limit
log, times = sys.argv[1], json.loads(sys.argv[2])
now = 0.0
def sleep(seconds):
    global now
    now += seconds
through = []
for at in times:
    now = float(at) if at < 0 else max(now, float(at))
    got = connection_limit.wait_for_slot(log, clock=lambda: now, sleep=sleep)
    through.append(round(now, 1) if got else None)
print(json.dumps(through))
`
const through = (log: string, times: number[]) =>
  python(replay, log, JSON.stringify(times)) as (number | null)[]

test.each([
  ["a fourth at once waits past two minutes", [0, 0, 0, 0], [0, 0, 0, 120.1]],
  [
    "exactly two minutes later it still waits",
    [0, 1, 2, 120],
    [0, 1, 2, 120.1],
  ],
  ["after that it does not", [0, 1, 2, 120.5], [0, 1, 2, 120.5]],
  [
    "each slot frees on its own",
    [0, 60, 90, 90, 90],
    [0, 60, 90, 120.1, 180.1],
  ],
  [
    "after a restart of this computer the earlier ones count from then",
    [500, 500, 500, -10],
    [500, 500, 500, 110.1],
  ],
])("%s", (_name, asked, expected) => {
  expect(through(temporaryLog(), asked)).toEqual(expected)
})

test("gives up, recording nothing, when other runs take every slot for too long", () => {
  const log = temporaryLog()

  // While it waits, another run takes each slot as it frees.
  const result = python(
    `
import json, sys
import connection_limit
log = sys.argv[1]
now = 0.0
def take():
    with open(log, "a") as file:
        file.write(f"{now!r}\\n" * 3)
def sleep(seconds):
    global now
    now += seconds
    take()
take()
got = connection_limit.wait_for_slot(log, clock=lambda: now, sleep=sleep)
print(json.dumps([got, now, len(open(log).read().split())]))
`,
    log,
  )

  // Its one wait, then no other: the next slot would come past the deadline.
  expect(result).toEqual([false, 120.1, 6])
})

test("connects nothing when the log cannot be read", () => {
  const log = temporaryLog()
  fs.writeFileSync(log, "not a time\n")

  const done = spawnSync(
    "python3",
    [path.join(scripts, "connection_limit.py"), log, "127.0.0.1", "1"],
    { encoding: "utf8" },
  )

  expect(done.status).not.toBe(0)
  expect(done.stderr).not.toContain("Could not connect")
})

test("lets three of eight simultaneous connections through at once", () => {
  const log = temporaryLog()

  const result = python(
    `
import json, subprocess, sys, time, socket
script, log = sys.argv[1], sys.argv[2]
server = socket.create_server(("127.0.0.1", 0), backlog=16)
port = str(server.getsockname()[1])
runs = [subprocess.Popen([sys.executable, script, log, "127.0.0.1", port, "--check"],
                         stderr=subprocess.DEVNULL) for _ in range(8)]
end = time.monotonic() + 10
while time.monotonic() < end and sum(run.poll() is not None for run in runs) < 3:
    time.sleep(0.05)
time.sleep(1)
done = [run.poll() for run in runs if run.poll() is not None]
for run in runs:
    run.kill()
    run.wait()
print(json.dumps(done))
`,
    path.join(scripts, "connection_limit.py"),
    log,
  )

  expect(result).toEqual([0, 0, 0])
}, 60_000)
