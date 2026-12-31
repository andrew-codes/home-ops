import type { SysInfo, UnifiSession } from "@ha/unifi-client"
import { getSysInfo } from "@ha/unifi-client"

import { StopError, observeRunner as observe } from "./observe"
import { describeFirewall } from "./probe"
import { describeController } from "../storage/probe"
import { applyPlan, removeCi } from "./apply"
import type { CiSources, NodeRef } from "./config"
import { checkNodePort } from "./nodePort"
import { isOurNetwork } from "./ownership"
import { buildPlan, ciShapeEvidence, vlanClashes } from "./plan"
import type { CiCheck } from "./rules"
import { APPLY_ENV, CI, KNOWN_MAJOR_VERSIONS } from "./settings"
import { verifyCi } from "./verify"
import { wakeNode, type NodeReach } from "./wake"

type Mode = "probe" | "plan" | "apply" | "verify"

interface RunDeps {
  session: UnifiSession
  /** Empty for the probe and the rollback, which need no address. */
  sources: CiSources
  node: NodeRef
  env: NodeJS.ProcessEnv
  out: (line: string) => void
  /** How verify wakes a node the controller does not list. */
  reach: NodeReach
  /** Told the checks that refused the run. */
  notPassed?: ((checks: CiCheck[]) => void) | undefined
  fingerprint?: (() => string | undefined) | undefined
}

const printChecks = (checks: CiCheck[], out: (line: string) => void): void =>
  checks.forEach((check) =>
    out(`${check.ok ? "PASS" : "FAIL"} - ${check.name}`),
  )

const knownVersion = (info: SysInfo): boolean =>
  KNOWN_MAJOR_VERSIONS.some((prefix) => info.version.startsWith(prefix))

const assertKnownVersion = (info: SysInfo): void => {
  if (!knownVersion(info)) {
    throw new Error(
      `Network application ${info.version} is not one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x). Run yarn nx run unifi:ci-probe and check the payloads before writing.`,
    )
  }
}

/** Prints a stop and fails the run; anything else is an error to raise. */
const stoppable = async (
  out: (line: string) => void,
  write: () => Promise<string[]>,
): Promise<boolean> => {
  try {
    ;(await write()).forEach(out)
    return true
  } catch (error) {
    if (!(error instanceof StopError)) {
      throw error
    }
    out(error.message)
    return false
  }
}

const run = async (mode: Mode, deps: RunDeps): Promise<boolean> => {
  const { session, sources, node, env, out } = deps
  const fingerprint = deps.fingerprint?.()
  if (mode === "probe" && fingerprint) {
    out(
      `Certificate SHA-256 fingerprint: ${fingerprint} (matches UNIFI_TLS_FINGERPRINT)`,
    )
  }
  const info = await getSysInfo(session)
  const observed = await observe(session)

  if (mode === "probe") {
    describeController(info, observed, {
      switchMac: env.UNIFI_PROBE_SWITCH_MAC,
    }).forEach(out)
    describeFirewall(
      observed,
      knownVersion(info),
      ciShapeEvidence(observed),
    ).forEach(out)
    const clash = vlanClashes(observed)
    const configured = observed.networks.some(
      (network) => network.name === CI.networkName && isOurNetwork(network),
    )
    out("")
    out(
      clash.length > 0
        ? `CI network: VLAN ${CI.vlan} or ${CI.gatewaySubnet} is TAKEN by ${clash.map((n) => n.name).join(", ")}.`
        : configured
          ? `CI network: VLAN ${CI.vlan} and ${CI.gatewaySubnet} are already configured as network "${CI.networkName}".`
          : `CI network: VLAN ${CI.vlan} and ${CI.gatewaySubnet} are free.`,
    )
    const port = checkNodePort(observed, node)
    printChecks(port, out)
    return !port.some((check) => check.blocks)
  }

  if (mode === "verify") {
    const found = await wakeNode(session, observed, node, deps.reach)
    if (found.woke) {
      out(
        "INFO - the controller did not list the node, so one connection to its port 22 was tried and the client list read again",
      )
    }
    const checks: CiCheck[] = [
      {
        rule: "network application version",
        name: `the Network application version is one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x; saw ${info.version})`,
        ok: knownVersion(info),
      },
      ...verifyCi(found.observed, sources, node),
    ]
    printChecks(checks, out)
    deps.notPassed?.(checks.filter((check) => !check.ok))
    out(
      "INFO - this reads what the controller stores. That the router refuses CI is shown by a probe from a runner pod.",
    )
    const bad = checks.filter((check) => !check.ok).length
    out(
      bad === 0
        ? `All ${checks.length} checks passed.`
        : `${bad} of ${checks.length} checks failed.`,
    )
    return bad === 0
  }

  const action = env[APPLY_ENV]
  if (mode === "apply" && action === "remove") {
    assertKnownVersion(info)
    return stoppable(out, () => removeCi(session))
  }

  const plan = buildPlan(observed, sources, knownVersion(info))
  out(`Network application ${info.version}`)
  printChecks(plan.checks, out)
  if (plan.steps.length === 0) {
    out("nothing to change")
  }
  plan.steps.forEach((step) => out(`would: ${step.summary}`))
  plan.policyChanges.forEach((change) => out(`  would: ${change}`))
  const port = checkNodePort(observed, node)
  printChecks(port, out)
  // What holds the run: a port that cannot be judged does not.
  deps.notPassed?.([
    ...plan.checks.filter((check) => !check.ok),
    ...port.filter((check) => check.blocks),
  ])

  // A port that cannot be judged does not hold the run: the node may not be
  // listed yet. One known to drop the VLAN does.
  const planOk =
    plan.checks.every((check) => check.ok) &&
    !port.some((check) => check.blocks)
  if (mode === "plan" || action !== "apply") {
    if (mode === "apply") {
      out(
        `HELD: nothing was written. Set ${APPLY_ENV}=apply to apply this plan.`,
      )
    }
    return planOk
  }

  assertKnownVersion(info)
  if (!planOk) {
    out("REFUSED: a check failed, so nothing was changed.")
    return false
  }
  let written = observed
  const applied = await stoppable(out, async () => {
    const result = await applyPlan(session, sources, node)
    written = result.observed
    return result.lines
  })
  if (!applied) {
    return false
  }

  // Judged on what apply last read back, the node's port included: the CI
  // network now exists, so a port that excludes it can be seen.
  const failures = verifyCi(written, sources, node).filter((check) => !check.ok)
  if (failures.length > 0) {
    printChecks(failures, out)
    out(
      "The run did not pass. Fix what failed, then run yarn nx run unifi:ci-verify.",
    )
    return false
  }
  out("Done. Check it with: yarn nx run unifi:ci-verify.")
  return true
}

export type { Mode, RunDeps }
export { run }
