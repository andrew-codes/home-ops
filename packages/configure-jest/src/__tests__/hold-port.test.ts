import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import net from "node:net"
import path from "node:path"
import { holdPort } from "../hold-port"

const python = (script: string) => ["-c", script, path.join(__dirname, "..")]

const holders: Array<ReturnType<typeof spawn>> = []
afterAll(() => holders.forEach((holder) => holder.stdin?.end()))

// Holds the port until its input ends, as a unittest holds it until its cleanups run.
const holdPortInPython = async (): Promise<number> => {
  const holder = spawn(
    "python3",
    python(`import sys
sys.path.insert(0, sys.argv[1])
from hold_port import hold_port
cleanups = []
print(hold_port(cleanups.append), flush=True)
sys.stdin.read()`),
    { stdio: ["pipe", "pipe", "inherit"] },
  )
  holders.push(holder)
  const [port] = await once(holder.stdout, "data")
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

// The same ask, for a UDP port that nothing can hold for the program under test.
test("the free UDP ports are none that the system gives to a program that asks for any", () => {
  const range =
    process.platform === "darwin"
      ? spawnSync(
          "sysctl",
          ["-n", "net.inet.ip.portrange.first", "net.inet.ip.portrange.last"],
          { encoding: "utf8" },
        ).stdout
      : readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
  const [first, last] = range.trim().split(/\s+/).map(Number)

  const chosen = spawnSync(
    "python3",
    python(`import json, sys
sys.path.insert(0, sys.argv[1])
from hold_port import free_udp_ports
print(json.dumps([free_udp_ports(2) for _ in range(200)]))`),
    { encoding: "utf8" },
  )

  expect(first).toBeLessThan(last)
  const ports = (JSON.parse(chosen.stdout) as number[]).flatMap((port) => [
    port,
    port + 1,
  ])
  expect(ports.filter((port) => port >= first && port <= last)).toEqual([])
})
