import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { holdPort } from "../hold-port"

const holders: Array<ReturnType<typeof spawn>> = []
afterAll(() => holders.forEach((holder) => holder.stdin?.end()))

// Holds the port until its input ends, as a unittest holds it until its cleanups run.
const holdPortInPython = async (): Promise<number> => {
  const holder = spawn(
    "python3",
    [
      "-c",
      `import sys
sys.path.insert(0, sys.argv[1])
from hold_port import hold_port
cleanups = []
print(hold_port(cleanups.append), flush=True)
sys.stdin.read()`,
      path.join(__dirname, ".."),
      // The run's own folder, by which the next run finds a holder that a killed run left.
      os.tmpdir(),
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  )
  holders.push(holder)
  const [port] = await Promise.race([
    once(holder, "close").then(([code]) => {
      throw new Error(`python3 ended with ${code} before it named its port`)
    }),
    once(createInterface({ input: holder.stdout }), "line"),
  ])
  return Number(port)
}

// The ask: a test's port stays the test's, so that another program on a busy computer cannot take it.
describe.each([
  ["hold-port.ts", holdPort],
  ["hold_port.py", holdPortInPython],
])("a port that a test holds with %s", (_, hold) => {
  let port: number

  beforeAll(async () => {
    port = await hold()
  })

  const dial = async () => {
    const socket = net.connect(port, "127.0.0.1")
    try {
      await once(socket, "connect")
      return "answered"
    } catch (error) {
      return (error as NodeJS.ErrnoException).code
    } finally {
      socket.destroy()
    }
  }

  // Python, because node sets SO_REUSEADDR on every server. The system gives out only ports that a
  // program can have without it.
  test("is not free for another program", () => {
    const other = spawnSync(
      "python3",
      [
        "-c",
        "import socket, sys; socket.socket().bind(('127.0.0.1', int(sys.argv[1])))",
        String(port),
      ],
      { encoding: "utf8" },
    )

    expect(other.stderr).toContain("Address already in use")
  })

  test("refuses connections until the test's own server listens there, and again once it stopped", async () => {
    expect(await dial()).toBe("ECONNREFUSED")

    for (const start of ["first", "second"]) {
      const server = net.createServer()
      try {
        await once(server.listen(port, "127.0.0.1"), "listening")
        expect([start, await dial()]).toEqual([start, "answered"])
      } finally {
        server.close()
        await once(server, "close")
      }
      expect([start, await dial()]).toEqual([start, "ECONNREFUSED"])
    }
  })
})
