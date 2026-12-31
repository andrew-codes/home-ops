// Intent (the captain's ask): the wake is one bounded TCP connection to the
// node, and whether the node takes it does not matter.
import { createServer, type AddressInfo } from "node:net"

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

test("makes one connection and lets go of it", async () => {
  const server = await listen()

  await connectOnce("127.0.0.1", server.port)
  // Closing waits for open connections, so this returns only once it is let go.
  await server.close()

  expect(server.connections()).toBe(1)
})

test("takes a refused connection as sent", async () => {
  const server = await listen()
  await server.close()

  await expect(connectOnce("127.0.0.1", server.port)).resolves.toBeUndefined()
})
