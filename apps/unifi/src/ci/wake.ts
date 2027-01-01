import { connect, type TcpNetConnectOpts } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"

import type { UnifiSession } from "@ha/unifi-client"
import { listClients } from "@ha/unifi-client"

import type { NodeRef } from "./config"
import type { RunnerObserved } from "./firewall"
import { locate, nodeClients } from "./nodePort"
import { SSH_PORT } from "./settings"

const CONNECT_TIMEOUT_MS = 3_000
// The controller learns of a client from its switch, not at once.
const READS = 6
const READ_EVERY_MS = 5_000

interface NodeReach {
  connect: (address: string) => Promise<void>
  pause: (ms: number) => Promise<void>
}

// Only the node's sending matters: connected, refused and unanswered are all the
// same here, and the client list read afterwards decides.
const connectOnce = (
  address: string,
  overrides: Partial<TcpNetConnectOpts> = {},
): Promise<void> =>
  new Promise((resolve) => {
    const socket = connect({
      host: address,
      port: SSH_PORT,
      // Off, or a name with several addresses is tried on more than one.
      autoSelectFamily: false,
      ...overrides,
    })
    // Not socket.setTimeout: that counts idle time, and starts again once the
    // name is looked up.
    const deadline = setTimeout(() => done(), CONNECT_TIMEOUT_MS)
    const done = (): void => {
      clearTimeout(deadline)
      socket.destroy()
      resolve()
    }
    socket.once("connect", done)
    socket.once("error", done)
  })

const nodeReach: NodeReach = {
  connect: (address) => connectOnce(address),
  pause: (ms) => sleep(ms),
}

/**
 * The controller lists only clients it has lately heard from, so a quiet node
 * drops out of the list while it is up. One connection to its SSH port makes it
 * send, and the list is then read again for a while. A port named in
 * CI_NODE_PORT, or a listed node, is left alone: a row that does not say where
 * the node is plugged in is still a listed node.
 */
const wakeNode = async (
  session: UnifiSession,
  observed: RunnerObserved,
  node: NodeRef,
  reach: NodeReach,
): Promise<{ observed: RunnerObserved; woke: boolean }> => {
  if (node.port || nodeClients(observed, node).length > 0) {
    return { observed, woke: false }
  }
  await reach.connect(node.address)
  let latest = observed
  for (let read = 0; read < READS; read += 1) {
    await reach.pause(READ_EVERY_MS)
    latest = { ...observed, clients: await listClients(session) }
    if (locate(latest, node).length > 0) {
      break
    }
  }
  return { observed: latest, woke: true }
}

export type { NodeReach }
export { connectOnce, nodeReach, wakeNode }
