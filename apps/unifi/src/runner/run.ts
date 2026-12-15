import type { SysInfo, UnifiSession } from "@ha/unifi-client"
import { getSysInfo } from "@ha/unifi-client"

import { describeController } from "../storage/probe"
import type { RunnerPort, SshSource } from "./config"
import {
  BY_NAME_QUESTION,
  applyPlan,
  applyPortSteps,
  observeRunner,
  portPhaseGate,
  removeRunner,
} from "./apply"
import type { Plan } from "./plan"
import { buildPlan, failed } from "./plan"
import { describeFirewall } from "./probe"
import type { ReachTarget, Remote } from "./reach"
import { checkReach } from "./reach"
import { CABLE_ENV, linkCabled } from "./settings"
import { verifyRunner } from "./verify"

type Mode = "probe" | "plan" | "apply" | "verify"

/** Set to "apply" to write, or to "remove" to take the setup out. */
const APPLY_ENV = "UNIFI_RUNNER"

/** A write on any other version is refused until someone has probed it and added it here. */
const KNOWN_MAJOR_VERSIONS = ["11."]

/** Set to "controller" to verify the controller alone, before the Mac is on the network. */
const VERIFY_ENV = "RUNNER_VERIFY"

interface RunDeps {
  session: UnifiSession
  ports: RunnerPort[]
  sources: SshSource[]
  env: NodeJS.ProcessEnv
  out: (line: string) => void
  /** SSH to the Mac, when its address is known. */
  remote?: Remote | undefined
  reach: ReachTarget[]
  fingerprint?: (() => string | undefined) | undefined
}

const printPlan = (
  plan: Plan & { notes: string[] },
  out: (line: string) => void,
): void => {
  out("Network phase (needs no cable):")
  for (const check of plan.checks) {
    out(`  ${check.ok ? "PASS" : "FAIL"} - ${check.name}`)
  }
  for (const note of plan.notes) {
    out(`  INFO - ${note}`)
  }
  if (plan.steps.length === 0) {
    out("  nothing to change")
  }
  for (const step of plan.steps) {
    out(`  would: ${step.summary}`)
  }
  for (const change of plan.policyChanges) {
    out(`    would: ${change}`)
  }
  out("Port phase (needs the Mac cabled):")
  for (const held of plan.portsHeld) {
    out(`  HELD: ${held}`)
  }
  for (const check of plan.portChecks) {
    out(`  ${check.ok ? "PASS" : "FAIL"} - ${check.name}`)
  }
  if (plan.portsHeld.length === 0 && plan.portSteps.length === 0) {
    out("  nothing to change")
  }
  for (const step of plan.portSteps) {
    out(`  would: ${step.summary}`)
  }
}

const assertKnownVersion = (info: SysInfo): void => {
  if (!KNOWN_MAJOR_VERSIONS.some((prefix) => info.version.startsWith(prefix))) {
    throw new Error(
      `Network application ${info.version} is not one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x). Run nx run unifi:probe and check the payloads before writing.`,
    )
  }
}

const run = async (mode: Mode, deps: RunDeps): Promise<boolean> => {
  const { session, ports, sources, env, out } = deps
  const info: SysInfo = await getSysInfo(session)

  if (mode === "probe") {
    const observed = await observeRunner(session)
    describeController(info, observed, {
      fingerprint: deps.fingerprint?.(),
      switchMac: env.UNIFI_PROBE_SWITCH_MAC,
    }).forEach(out)
    describeFirewall(observed).forEach(out)
    return true
  }

  const observed = await observeRunner(session)

  if (mode === "verify") {
    const { checks, notes } = verifyRunner(observed, ports, sources)
    if (env[VERIFY_ENV] === "controller") {
      notes.push(
        "HELD: the Mac was not asked what it can reach. Run without RUNNER_VERIFY=controller once it is on the network.",
      )
      checks.push({
        name: "the runner network was tested from the Mac",
        ok: false,
      })
    } else if (!deps.remote) {
      checks.push({
        name: "the runner network was tested from the Mac (RUNNER_MAC_SSH is not set)",
        ok: false,
      })
    } else {
      checks.push(...(await checkReach(deps.remote, deps.reach)))
    }
    for (const check of checks) {
      out(`${check.ok ? "PASS" : "FAIL"} - ${check.name}`)
    }
    notes.forEach((note) => out(`INFO - ${note}`))
    const bad = failed(checks)
    out(
      bad.length === 0
        ? `All ${checks.length} checks passed.`
        : `${bad.length} of ${checks.length} checks failed.`,
    )
    return bad.length === 0
  }

  const action = env[APPLY_ENV]
  if (action === "remove" && mode === "apply") {
    assertKnownVersion(info)
    ;(await removeRunner(session)).forEach(out)
    return true
  }

  const plan = buildPlan(observed, ports, {
    cabled: linkCabled(env),
    sources,
  })
  out(`Network application ${info.version}`)
  printPlan(plan, out)

  const networkOk = failed(plan.checks).length === 0
  if (mode === "plan" || action !== "apply") {
    if (mode === "apply") {
      out(
        `HELD: nothing was written. Set ${APPLY_ENV}=apply to apply this plan.`,
      )
    }
    return networkOk
  }

  assertKnownVersion(info)
  if (!networkOk) {
    out("REFUSED: a check failed, so nothing was changed.")
    return false
  }
  try {
    ;(await applyPlan(session, plan, observed, sources)).forEach(out)
  } catch (error) {
    out((error as Error).message)
    if (!(error as Error).message.includes(BY_NAME_QUESTION)) {
      throw error
    }
    return false
  }

  const gate = portPhaseGate(plan)
  gate.lines.forEach(out)
  if (gate.open) {
    if (plan.portSteps.length === 0 && plan.portChecks.length > 0) {
      out("Port already assigned.")
    } else if (plan.portSteps.length > 0) {
      ;(await applyPortSteps(session, plan)).forEach(out)
    }
  } else if (plan.portsHeld.length === 0) {
    return false
  }
  out(
    `Done. Check it with: nx run unifi:runner-verify (${CABLE_ENV} is ${linkCabled(env) ? "confirmed" : "not confirmed"}).`,
  )
  return true
}

export type { Mode, RunDeps }
export { APPLY_ENV, KNOWN_MAJOR_VERSIONS, VERIFY_ENV, run }
