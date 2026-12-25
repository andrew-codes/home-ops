import type { SysInfo, UnifiSession } from "@ha/unifi-client"
import { getSysInfo } from "@ha/unifi-client"

import { describeController } from "../storage/probe"
import type { RunnerPort, SshSource } from "./config"
import {
  STOPPED_ENV,
  StopError,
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
import { CABLE_ENV, KNOWN_MAJOR_VERSIONS, linkCabled } from "./settings"
import { checkProbedClient, verifyRunner } from "./verify"

type Mode = "probe" | "plan" | "apply" | "verify"

/** Set to "apply" to write, or to "remove" to take the setup out. */
const APPLY_ENV = "UNIFI_RUNNER"

/** Set to "controller" to verify the controller alone, before the Mac is on the network. */
const VERIFY_ENV = "RUNNER_VERIFY"

interface RunDeps {
  session: UnifiSession
  ports: RunnerPort[]
  sources: SshSource[]
  env: NodeJS.ProcessEnv
  out: (line: string) => void
  /** SSH to the Mac, when its address is known, and the address it was made to. */
  remote?: Remote | undefined
  sshHost?: string | undefined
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

const knownVersion = (info: SysInfo): boolean =>
  KNOWN_MAJOR_VERSIONS.some((prefix) => info.version.startsWith(prefix))

const assertKnownVersion = (info: SysInfo): void => {
  if (!knownVersion(info)) {
    throw new Error(
      `Network application ${info.version} is not one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x). Run yarn nx run unifi:probe and check the payloads before writing.`,
    )
  }
}

const run = async (mode: Mode, deps: RunDeps): Promise<boolean> => {
  const { session, ports, sources, env, out } = deps
  // The login has already shown the certificate. Print it before any read so
  // a failing read cannot hide the one thing the operator needs to pin.
  const fingerprint = deps.fingerprint?.()
  if (mode === "probe" && fingerprint) {
    out(
      `Certificate SHA-256 fingerprint: ${fingerprint} (set UNIFI_TLS_FINGERPRINT to this to pin it)`,
    )
  }
  const info: SysInfo = await getSysInfo(session)

  if (mode === "probe") {
    const observed = await observeRunner(session)
    describeController(info, observed, {
      switchMac: env.UNIFI_PROBE_SWITCH_MAC,
    }).forEach(out)
    describeFirewall(observed, knownVersion(info)).forEach(out)
    return true
  }

  const observed = await observeRunner(session)

  if (mode === "verify") {
    const { checks, notes } = verifyRunner(observed, ports, sources, {
      ports: true,
    })
    checks.push({
      name: `the Network application version is one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x; saw ${info.version})`,
      ok: knownVersion(info),
    })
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
      checks.push(
        ...(await checkReach(deps.remote, deps.reach, deps.sshHost ?? "")),
        ...checkProbedClient(observed, ports, deps.sshHost ?? ""),
      )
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
    try {
      ;(
        await removeRunner(session, {
          stopped: env[STOPPED_ENV] === "confirmed",
          ports,
        })
      ).forEach(out)
    } catch (error) {
      if (!(error instanceof StopError)) {
        throw error
      }
      out(error.message)
      return false
    }
    return true
  }

  const planOptions = {
    cabled: linkCabled(env),
    sources,
    versionKnown: knownVersion(info),
  }
  const plan = buildPlan(observed, ports, planOptions)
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
    if (!(error instanceof StopError)) {
      throw error
    }
    out(error.message)
    return false
  }

  // The Mac goes on the network only after a fresh read shows the isolation
  // holds: the controller may have changed since the first read, and a retried
  // apply must not skip this. A failed isolation fails the apply whether or not
  // the port phase is held.
  const fresh = await observeRunner(session)
  const isolation = failed(
    verifyRunner(fresh, ports, sources, { ports: false }).checks,
  )
  for (const check of isolation) {
    out(`FAIL: ${check.name}`)
  }
  if (isolation.length > 0) {
    out("REFUSED: the isolation is not confirmed, so no port was changed.")
    return false
  }
  const freshPlan = buildPlan(fresh, ports, planOptions)
  const gate = portPhaseGate(freshPlan)
  gate.lines.forEach(out)
  if (gate.open) {
    if (freshPlan.portSteps.length === 0 && freshPlan.portChecks.length > 0) {
      out("Port already assigned.")
    } else if (freshPlan.portSteps.length > 0) {
      try {
        ;(await applyPortSteps(session, ports, planOptions)).forEach(out)
      } catch (error) {
        if (!(error instanceof StopError)) {
          throw error
        }
        out(error.message)
        return false
      }
    }
  } else if (freshPlan.portsHeld.length === 0) {
    return false
  }
  out(
    `Done. Check it with: yarn nx run unifi:runner-verify (${CABLE_ENV} is ${linkCabled(env) ? "confirmed" : "not confirmed"}).`,
  )
  return true
}

export type { Mode, RunDeps }
export { APPLY_ENV, VERIFY_ENV, run }
