// Intent (the captain's ask): the wake is one bounded TCP connection to the
// node's SSH port, and whether the node takes it does not matter.
import type { LookupOptions } from "node:dns"
import {
  createServer,
  Socket,
  type AddressInfo,
  type LookupFunction,
} from "node:net"

import { connectOnce } from "../wake"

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

test("goes to port 22 and gives up on a node that never answers", async () => {
  const connect = Socket.prototype.connect
  const asked: unknown[] = []
  Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
    asked.push(args)
    return connect.apply(this, args as Parameters<typeof connect>)
  } as typeof connect
  try {
    await connectOnce("node.invalid", { lookup: silent })
  } finally {
    Socket.prototype.connect = connect
  }

  expect(JSON.stringify(asked)).toContain('"port":22,')
}, 4_000)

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
