import { once } from "node:events"
import net from "node:net"

const holding: Array<() => void> = []
afterAll(() => holding.splice(0).forEach((release) => release()))

/**
 * A port on 127.0.0.1 for a server that a test starts later or stops for a while. The system gives
 * it to no other program until the test file ends, and it refuses connections while no server
 * listens there.
 *
 * It is the near end of an open connection. A port that is only bound would not do: no server could
 * listen on it, and macOS leaves a connection to it waiting. The server has to set SO_REUSEADDR, as
 * sshd and node do. Node sets it for this connection too, because it names its `localAddress`.
 */
export const holdPort = async (): Promise<number> => {
  const peer = net.createServer()
  holding.push(() => peer.close())
  await once(peer.listen(0, "127.0.0.1"), "listening")
  const near = net.connect({
    port: (peer.address() as net.AddressInfo).port,
    host: "127.0.0.1",
    localAddress: "127.0.0.1",
  })
  holding.push(() => near.destroy())
  await once(near, "connect")
  return (near.address() as net.AddressInfo).port
}
