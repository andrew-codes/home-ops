// The review's choice for the connection limit: at most three new connections to the guest
// in any two minutes, and a fourth waits for its slot, within a deadline. Replays the
// orders the spec check of that rule walked against connection_limit.py, with its clock
// and sleep in the test's hands.
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

const scripts = path.join(__dirname, "..")

const directories: string[] = []
afterAll(() => {
  directories.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})
const guests: ChildProcess[] = []
afterAll(() => guests.forEach((guest) => guest.kill()))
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
    got = connection_limit.dial_within_limit(log, lambda: True, clock=lambda: now, sleep=sleep)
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

// Runs `body` with a clock it moves, a log, and `ask`, which dials once within the limit.
const scenario = (body: string, log = temporaryLog()) =>
  python(
    `
import fcntl, json, os, sys
import connection_limit
log = sys.argv[1]
now = 0.0
def sleep(seconds):
    global now
    now += seconds
def ask(dial=lambda: True, sleep=sleep):
    return connection_limit.dial_within_limit(log, dial, clock=lambda: now, sleep=sleep)
def entries():
    return open(log).read().split()
${body}
`,
    log,
  )

test("counts a slow dial from when it ends, not from when it was let through", () => {
  const result = scenario(`
def slow():
    sleep(2)
    return True
ask(slow)
ask(); ask()
ask()
print(json.dumps(round(now, 1)))
`)

  // The slot of the slow one frees two minutes after it ended, at 2 seconds.
  expect(result).toBe(122.1)
})

test("counts a run killed while dialing from when it is next seen", () => {
  const result = scenario(`
ask(); ask()
now = 1.0
def killed():
    os._exit(0)
child = os.fork()
if child == 0:
    ask(killed)
os.waitpid(child, 0)
now = 119.0
ask()
print(json.dumps(round(now, 1)))
`)

  // Two free at 120.1; the pending one counts from 119, so the new dial is the second.
  expect(result).toBe(120.1)
})

test("keeps the earlier count when a run is killed while replacing it", () => {
  const result = scenario(`
ask(); ask(); ask()
now = -10.0
def killed(*paths):
    raise KeyboardInterrupt
replace, os.replace = os.replace, killed
try:
    ask()
except KeyboardInterrupt:
    pass
os.replace = replace
kept = len(entries())
ask()
print(json.dumps([kept, round(now, 1)]))
`)

  expect(result).toEqual([3, 110.1])
})

test("has the pending entry on the disk before it dials", () => {
  const result = scenario(`
import stat
done = []
replace, fsync = os.replace, os.fsync
def replaced(*paths):
    replace(*paths)
    done.append("replaced")
def synced(fd):
    fsync(fd)
    if stat.S_ISDIR(os.fstat(fd).st_mode):
        done.append("folder synced")
os.replace, os.fsync = replaced, synced
ask(lambda: done.append("dialed") or True)
print(json.dumps(done[:3]))
`)

  expect(result).toEqual(["replaced", "folder synced", "dialed"])
})

test.each([
  [
    "another run takes each slot as it frees",
    `
def take():
    with open(log, "w") as file:
        file.write(f"{now!r}\\n" * 3)
def taken(seconds):
    sleep(seconds)
    take()
take()
got = ask(sleep=taken)
`,
    [null, 120.1],
  ],
  [
    "another run holds the lock",
    `
holder = open(log + ".lock", "a")
fcntl.flock(holder, fcntl.LOCK_EX)
got = ask()
`,
    [null, 180.1],
  ],
  [
    "recording the connection takes past the deadline",
    `
fsync = os.fsync
def slow(fd):
    global now
    fsync(fd)
    now += 200
os.fsync = slow
got = ask(dial=lambda: "dialed")
assert entries() == []
`,
    [null, 800],
  ],
  [
    "this run wakes too late",
    `
with open(log, "w") as file:
    file.write("0.0\\n" * 3)
got = ask(sleep=lambda seconds: sleep(seconds + 100))
`,
    [null, 220.1],
  ],
])("gives up, dialing nothing, when %s", (_name, body, expected) => {
  const result = scenario(`${body}
print(json.dumps([got, round(now, 1)]))
`)

  expect(result).toEqual(expected)
})

test("connects nothing when the log cannot be read", () => {
  const log = temporaryLog()
  fs.writeFileSync(log, "not a time\n")

  const done = spawnSync(
    "python3",
    [
      path.join(scripts, "connection_limit.py"),
      log,
      "127.0.0.1",
      "1",
      `${log}.notices`,
    ],
    { encoding: "utf8" },
  )

  // Not the status of a guest that does not answer, which verify reads as off.
  expect(done.status).toBe(1)
  expect(done.stderr).not.toContain("Could not connect")
})

test("a check gives a starting guest its time from the first try, not from before a wait", () => {
  const log = temporaryLog()

  // All three slots are taken until two minutes in; nothing answers.
  const result = python(
    `
import json, socket, sys, time
now = 0.0
def sleep(seconds):
    global now
    now += seconds
time.sleep, time.clock_gettime = sleep, lambda clock: now
dialed = []
def refused(address, timeout):
    dialed.append(round(now, 1))
    raise ConnectionRefusedError
socket.create_connection = refused
import connection_limit
log = sys.argv[1]
with open(log, "w") as file:
    file.write("0.0\\n" * 3)
sys.stderr = open(log + ".stderr", "w")
status = connection_limit.main([log, "guest", "22", log + ".notices", "--check"])
print(json.dumps([status, dialed]))
`,
    log,
  )

  expect(result).toEqual([69, [120.1, 135.1]])
})

test("a check asks again while the guest starts, each try counted", async () => {
  const log = temporaryLog()

  const guest = spawn(
    "python3",
    [
      "-c",
      `
import json, subprocess, sys, time, socket
from connection_limit import PENDING, read
script, log = sys.argv[1], sys.argv[2]
def check(port):
    return subprocess.Popen([sys.executable, script, log, "127.0.0.1", str(port), log + ".notices", "--check"],
                            stderr=subprocess.DEVNULL)
# Bound from the start, so that no other program can take the guest's port, and listening
# once the first try has failed: Linux refuses that try, macOS lets it time out.
server = socket.socket()
server.bind(("127.0.0.1", 0))
port = server.getsockname()[1]
began = time.monotonic()
starting = check(port)
while starting.poll() is None and read(log) in ([], [PENDING]):
    time.sleep(0.05)
server.listen()
answered = starting.wait()
took = time.monotonic() - began
print(json.dumps([answered, took >= 14, len(open(log).read().split())]), flush=True)
# Keeps the port until the test file ends.
sys.stdin.read()
`,
      path.join(scripts, "connection_limit.py"),
      log,
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, PYTHONPATH: scripts },
    },
  )
  guests.push(guest)
  const [result] = await Promise.race([
    once(guest, "close").then(([code]) => {
      throw new Error(`python3 ended with ${code} before its result`)
    }),
    once(createInterface({ input: guest.stdout }), "line"),
  ])

  expect(JSON.parse(result)).toEqual([0, true, 2])
}, 60_000)

test("lets three of eight simultaneous connections through at once", () => {
  const log = temporaryLog()

  const result = python(
    `
import json, subprocess, sys, time, socket
script, log = sys.argv[1], sys.argv[2]
server = socket.create_server(("127.0.0.1", 0), backlog=16)
port = str(server.getsockname()[1])
runs = [subprocess.Popen([sys.executable, script, log, "127.0.0.1", port, log + ".notices", "--check"],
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
