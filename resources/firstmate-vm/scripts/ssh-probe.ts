import { execFile } from "node:child_process"
import net from "node:net"

/**
 * Whether the operator can log in to the guest over SSH right now: the server
 * answers on the port and accepts the operator key. A read-only probe: it runs
 * `exit` in the guest, trusts no host key and writes no known_hosts entry. Any
 * failure (no route, closed port, rejected key, locked agent) is "no", which
 * only means the idempotent enable-ssh step runs before deploy.
 */
const canLogin = (
  ip: string,
  username: string,
  sshCommonArgs: string,
  connectTimeoutSeconds = 5,
): Promise<boolean> =>
  new Promise((resolve) => {
    execFile(
      "ssh",
      [
        ...sshCommonArgs.split(/\s+/).filter(Boolean),
        "-o",
        "BatchMode=yes",
        "-o",
        `ConnectTimeout=${connectTimeoutSeconds}`,
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "LogLevel=ERROR",
        `${username}@${ip}`,
        "exit",
      ],
      { timeout: (connectTimeoutSeconds + 10) * 1000 },
      (error) => resolve(error === null),
    )
  })

const tryConnect = (host: string, port: number, timeoutMs: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port })
    const finish = (up: boolean) => {
      socket.destroy()
      resolve(up)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })

/**
 * Waits until something accepts TCP connections on host:port. Throws `message`
 * when it has not within `timeoutMs`, so a guest that never comes up ends the
 * run with a clear error instead of hanging.
 */
const waitForPort = async (
  host: string,
  port: number,
  timeoutMs: number,
  message: string,
  intervalMs = 5000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await tryConnect(host, port, 5000)) return
    if (Date.now() + intervalMs >= deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

export { canLogin, waitForPort }
