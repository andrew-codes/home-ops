import { join } from "node:path"

import type { SysInfo, UnifiSession } from "@ha/unifi-client"
import { SITE, getSysInfo, normalizeFingerprint } from "@ha/unifi-client"

import {
  applyNetworkSteps,
  applyPortSteps,
  observe,
  portPhaseGate,
  removeStorage,
  undoPort16,
} from "./apply"
import type { PortTarget } from "./config"
import type { Plan } from "./plan"
import { buildPlan, failed } from "./plan"
import { describeController } from "./probe"
import { CABLES_ENV, UNDO_ENV, linksCabled } from "./settings"
import { verifyStorage } from "./verify"

type Mode = "probe" | "plan" | "apply" | "verify"

/**
 * Set to "apply" to write, to "undo-port16" to take pve-node-2's port override off
 * its switch, or to "remove" to take the whole setup out. The remove is not an undo: it
 * strips Storage access from every port, so it cuts live iSCSI, and it is refused for a
 * network or profile the tool has no record of making. Without it every mode
 * only reads, like TRUENAS_ISCSI_EXPOSURE does for the NAS play.
 */
const APPLY_ENV = "UNIFI_STORAGE"

/**
 * The Network versions the field names and payloads were written against. A
 * write on any other version is refused until someone has probed it and added
 * it here: the endpoints are not documented and change between releases.
 */
const KNOWN_MAJOR_VERSIONS = ["11."]

interface RunDeps {
  session: UnifiSession
  targets: PortTarget[]
  /** Where apply records what it made, and remove reads it. */
  madeDir: string
  env: NodeJS.ProcessEnv
  out: (line: string) => void
  /** The certificate the login was checked against, which the probe prints. */
  fingerprint?: (() => string | undefined) | undefined
}

const printPlan = (plan: Plan, out: (line: string) => void): void => {
  out("Network phase (needs no cable):")
  for (const check of plan.networkChecks) {
    out(`  ${check.ok ? "PASS" : "FAIL"} - ${check.name}`)
  }
  if (plan.networkSteps.length === 0) {
    out("  nothing to change")
  }
  for (const step of plan.networkSteps) {
    out(`  would: ${step.summary}`)
  }
  out("Port phase (needs the cables in):")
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

const run = async (mode: Mode, deps: RunDeps): Promise<boolean> => {
  const { session, targets, madeDir, env, out } = deps
  // Before any read, so a failing read cannot hide which router answered.
  const fingerprint = deps.fingerprint?.()
  if (mode === "probe" && fingerprint) {
    out(
      `Certificate SHA-256 fingerprint: ${fingerprint} (matches UNIFI_TLS_FINGERPRINT)`,
    )
  }
  const info: SysInfo = await getSysInfo(session)

  if (mode === "probe") {
    const observed = await observe(session)
    describeController(info, observed, {
      switchMac: env.UNIFI_PROBE_SWITCH_MAC,
    }).forEach(out)
    return true
  }

  const observed = await observe(session)

  if (mode === "verify") {
    const { checks, notes } = verifyStorage(observed, targets)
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
    const removed = await removeStorage(
      session,
      recordOf(madeDir, fingerprint),
    )
    removed.lines.forEach(out)
    return removed.ok
  }
  if (action === "undo-port16" && mode === "apply") {
    assertKnownVersion(info)
    ;(await undoPort16(session, targets)).forEach(out)
    return true
  }
  const undoFile = env[UNDO_ENV]

  const plan = buildPlan(observed, targets, { cabled: linksCabled(env) })
  out(`Network application ${info.version}`)
  printPlan(plan, out)

  const networkOk = failed(plan.networkChecks).length === 0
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
    out("REFUSED: a network check failed, so nothing was changed.")
    return false
  }
  if (plan.portSteps.length > 0 && undoFile === undefined) {
    out(`REFUSED: a port step needs ${UNDO_ENV}, the file the undo record is saved to, so nothing was changed.`)
    return false
  }
  ;(
    await applyNetworkSteps(
      session,
      plan,
      observed,
      recordOf(madeDir, fingerprint),
    )
  ).forEach(out)

  const gate = portPhaseGate(plan)
  gate.lines.forEach(out)
  if (gate.open) {
    if (plan.portSteps.length === 0 && plan.portChecks.length > 0) {
      out("Ports already assigned.")
    } else if (plan.portSteps.length > 0) {
      ;(await applyPortSteps(session, plan, undoFile)).forEach(out)
    }
  } else if (plan.portsHeld.length === 0) {
    return false
  }
  out(
    `Done. Check it with: yarn nx run unifi:storage-verify (${CABLES_ENV} is ${linksCabled(env) ? "confirmed" : "not confirmed"}).`,
  )
  return true
}

/**
 * Where this controller's record is. A copy of a controller's database keeps
 * every id, so the record goes by the certificate the login was checked against
 * and the site written to, neither of which the database carries.
 */
const recordOf = (madeDir: string, fingerprint: string | undefined): string => {
  const seen = normalizeFingerprint(fingerprint ?? "")
  if (!seen) {
    throw new Error(
      "The controller showed no certificate to keep its record under.",
    )
  }
  return join(madeDir, seen, SITE)
}

const assertKnownVersion = (info: SysInfo): void => {
  if (!KNOWN_MAJOR_VERSIONS.some((prefix) => info.version.startsWith(prefix))) {
    throw new Error(
      `Network application ${info.version} is not one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x). Run yarn nx run unifi:probe and check the payloads before writing.`,
    )
  }
}

export type { Mode, RunDeps }
export { APPLY_ENV, KNOWN_MAJOR_VERSIONS, run }
