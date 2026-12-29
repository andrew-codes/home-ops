import { spawnSync } from "node:child_process"
import { once } from "node:events"
import net from "node:net"
import { holdPort } from "../hold-port"

// The ask: a test's port stays the test's, so that another program on a busy computer cannot take it.
describe("a port that a test holds", () => {
  let port: number

  beforeAll(async () => {
    port = await holdPort()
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
