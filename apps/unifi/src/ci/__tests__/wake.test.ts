// Intent (the captain's ask): the wake is one bounded TCP connection to the
// node's SSH port, and whether the node takes it does not matter.
import type { LookupOptions } from "node:dns"
import {
  createServer,
  Socket,
  type AddressInfo,
  type LookupFunction,
} from "node:net"

import { connectOnce, nodeReach } from "../wake"

// Jest's fake timers do not reach node:timers/promises, so its timer is put on
// the global one, which they do.
jest.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}))

const listen = async () => {
  let connections = 0
  const server = createServer(() => {
    connections += 1
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

// A name that never resolves leaves the connection unanswered without sending
// anything, so only the deadline can end it.
const silent: LookupFunction = () => undefined

test("makes one connection and lets go of it", async () => {
  const server = await listen()

  await connectOnce("127.0.0.1", { port: server.port })
  // Closing waits for open connections, so this returns only once it is let go.
  await server.close()

  expect(server.connections()).toBe(1)
})

test("takes a refused connection as sent", async () => {
  const server = await listen()
  await server.close()

  await expect(
    connectOnce("127.0.0.1", { port: server.port }),
  ).resolves.toBeUndefined()
})

// Runs a connect with every socket it opens at hand.
const watched = async (
  work: (opened: Socket[], asked: unknown[]) => Promise<void>,
) => {
  const connect = Socket.prototype.connect
  const opened: Socket[] = []
  const asked: unknown[] = []
  Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
    opened.push(this)
    asked.push(args)
    return connect.apply(this, args as Parameters<typeof connect>)
  } as typeof connect
  try {
    await work(opened, asked)
  } finally {
    Socket.prototype.connect = connect
  }
}

test("goes to port 22 and gives up on a node that never answers", async () => {
  await watched(async (_opened, asked) => {
    await connectOnce("node.invalid", { lookup: silent })

    expect(JSON.stringify(asked)).toContain('"port":22,')
  })
}, 4_000)

// A failed expectation must not leave fake timers or the spy to later tests.
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

// The next two drive the reach the job itself is given, not a stand-in's.
test("the job's connect makes one attempt, at the node's port 22", async () => {
  const attempts: unknown[] = []
  // Ends here: a real attempt could reach an SSH server.
  jest.spyOn(Socket.prototype, "connect").mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    // net.connect hands the socket its normalised [options, listener].
    attempts.push((args[0] as unknown[])[0])
    process.nextTick(() => this.emit("error", new Error("ends here")))
    return this
  })

  await nodeReach.connect("192.0.2.7")

  expect(attempts).toEqual([
    expect.objectContaining({ host: "192.0.2.7", port: 22 }),
  ])
})

test("the job's pause lasts as long as asked", async () => {
  jest.useFakeTimers()
  let over = false
  const paused = nodeReach.pause(5_000).then(() => {
    over = true
  })

  await jest.advanceTimersByTimeAsync(4_999)
  expect(over).toBe(false)
  await jest.advanceTimersByTimeAsync(1)
  expect(over).toBe(true)

  await paused
})

test("gives a late lookup no new time", async () => {
  await watched(async (opened) => {
    // The name answers after two seconds, then the node says nothing: the
    // TCP handle is told the attempt is under way and never reports back.
    const late: LookupFunction = (_host, _options, answer) => {
      setTimeout(() => {
        const { _handle: handle } = opened[0] as unknown as {
          _handle: { connect: () => number }
        }
        handle.connect = () => 0
        answer(null, "127.0.0.1", 4)
      }, 2_000)
    }
    const started = Date.now()

    await connectOnce("node.invalid", { lookup: late })

    expect(Date.now() - started).toBeLessThan(4_000)
  })
}, 6_000)

test("tries only one of the addresses a name has", async () => {
  const server = await listen()
  // The first address refuses; only the second is listened on.
  const two: LookupFunction = (_host, options: LookupOptions, answer) =>
    options.all
      ? answer(null, [
          { address: "127.0.0.2", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ])
      : answer(null, "127.0.0.2", 4)

  await connectOnce("node.invalid", { port: server.port, lookup: two })
  await server.close()

  expect(server.connections()).toBe(0)
})
