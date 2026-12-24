import type { UnifiSession } from "@ha/unifi-client"
import {
  getSysInfo,
  listClients,
  listKnownClients,
  listNetworks,
  reserveAddress,
} from "@ha/unifi-client"

import type { NodeAddress } from "./plan"
import { buildPlan, failed, verifyReservations } from "./plan"

/** Set to "apply" to write. Without it the run only reads and says what it would do. */
const APPLY_ENV = "UNIFI_NODE_ADDRESS"

/**
 * The Network versions the reservation fields were written against; a write on any other is
 * refused until someone has checked them, like the storage and runner setups.
 */
const KNOWN_MAJOR_VERSIONS = ["11."]

interface RunDeps {
  session: UnifiSession
  nodes: NodeAddress[]
  env: NodeJS.ProcessEnv
  out: (line: string) => void
}

const run = async (deps: RunDeps): Promise<boolean> => {
  const { session, nodes, env, out } = deps
  const info = await getSysInfo(session)
  const [known, online, networks] = await Promise.all([
    listKnownClients(session),
    listClients(session),
    listNetworks(session),
  ])
  const plan = buildPlan(known, online, networks, nodes)
  out(`Network application ${info.version}`)
  for (const check of plan.checks) {
    out(`${check.ok ? "PASS" : "FAIL"} - ${check.name}`)
  }
  if (failed(plan).length > 0) {
    out("REFUSED: a check failed, so nothing was changed.")
    return false
  }
  if (plan.steps.length === 0) {
    // Nothing to write is not proof: the same read-back that follows a write judges the records.
    const held = verifyReservations(known, networks, nodes, plan.clients)
    for (const check of held) {
      out(`${check.ok ? "PASS" : "FAIL"} - ${check.name}`)
    }
    if (held.every((check) => check.ok)) {
      out("Nothing to change: both addresses are reserved.")
    }
    return held.every((check) => check.ok)
  }
  plan.steps.forEach((step) => out(`would: ${step.summary}`))
  if (env[APPLY_ENV] !== "apply") {
    out(`HELD: nothing was written. Set ${APPLY_ENV}=apply to apply this plan.`)
    return true
  }
  if (!KNOWN_MAJOR_VERSIONS.some((prefix) => info.version.startsWith(prefix))) {
    throw new Error(
      `Network application ${info.version} is not one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x). Check the reservation payload before writing.`,
    )
  }
  for (const step of plan.steps) {
    await reserveAddress(session, step.clientId, {
      address: step.address,
      networkId: step.networkId,
    })
    out(`DONE: ${step.summary}`)
  }
  // The controller can accept a write and keep another value, so read it back.
  const verified = verifyReservations(
    await listKnownClients(session),
    networks,
    nodes,
    plan.clients,
  )
  for (const check of verified) {
    out(`${check.ok ? "PASS" : "FAIL"} - ${check.name}`)
  }
  return verified.every((check) => check.ok)
}

export type { RunDeps }
export { APPLY_ENV, KNOWN_MAJOR_VERSIONS, run }
