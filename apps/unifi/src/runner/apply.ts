import type {
  FirewallPolicy,
  FirewallPolicyBody,
  PortOverride,
  UnifiDeviceState,
  UnifiSession,
} from "@ha/unifi-client"
import {
  createFirewallPolicy,
  createFirewallZone,
  createNetwork,
  createPortProfile,
  deleteFirewallPolicy,
  deleteFirewallZone,
  deleteNetwork,
  deletePortProfile,
  listClients,
  listDeviceConfigs,
  listFirewallPolicies,
  listFirewallZones,
  listNetworks,
  listPortProfiles,
  setPortOverrides,
  updateFirewallPolicy,
  updateNetwork,
  updatePortProfile,
} from "@ha/unifi-client"

import { assignProfile, portGate, releaseProfile } from "../ports"
import type { RunnerPort, SshSource } from "./config"
import type { Plan, RunnerObserved } from "./plan"
import {
  buildPlan,
  conflictingAllows,
  desiredNetwork,
  desiredPolicies,
  diffPolicies,
  duplicateNames,
  failed,
  isOurNetwork,
  isOurPolicy,
  managedProfileFields,
  orderProblem,
  policyProblem,
  samePolicy,
  WEB_POLICY,
  zoneByKey,
} from "./plan"
import { RUNNER } from "./settings"
import { verifyRunner } from "./verify"

/**
 * One read of the controller. `devices` and `states` come from the same
 * `stat/device` answer, so adoption, link, assignment and the override list
 * a port write replaces all describe one moment, not two.
 */
const observeRunner = async (
  session: UnifiSession,
): Promise<RunnerObserved> => {
  const devices = await listDeviceConfigs(session)
  return {
    networks: await listNetworks(session),
    profiles: await listPortProfiles(session),
    devices,
    states: devices as unknown as UnifiDeviceState[],
    clients: await listClients(session),
    zones: await listFirewallZones(session),
    policies: await listFirewallPolicies(session),
  }
}

/** A run that stopped on purpose, with what the captain needs to read. */
class StopError extends Error {}

/**
 * The question the captain asked to be asked: this controller did not keep
 * the domain list, so the only way to open HTTPS is to open it to every
 * address. Nothing here ever does that on its own.
 */
const BY_NAME_QUESTION =
  "STOP: this controller cannot match HTTPS by name, so the runner network was not given any way to the internet. Ask the captain whether general HTTPS (port 443 to any public address) is acceptable. Nothing opens it until they say so."

const UNKNOWN_OUTCOME =
  "STOP: the result of writing the HTTPS rule could not be confirmed. Run nx run unifi:runner-plan to see where it stands, then apply again."

const REJECTED =
  "STOP: the controller rejected the HTTPS rule. That does not show it cannot match by name, so general HTTPS was not proposed. The policies after it were not written and the Mac was not put on the network. Read the message above, fix the cause and apply again."

const MISMATCH =
  "STOP: the HTTPS rule did not read back as written, though its domain list is there. The Mac was not put on the network. Run nx run unifi:runner-plan to see where it stands."

const UNCONTAINED =
  "STOP: the HTTPS rule may be active and could not be confirmed disabled. Do not put the Mac on the runner port. Disable the policy in the UniFi console or take everything out with UNIFI_RUNNER=remove, then run nx run unifi:runner-plan."

const CONFIRMED_OFF =
  "The HTTPS rule was read back as disabled or absent, so nothing reaches the internet through it."

const find = (
  list: FirewallPolicy[],
  name: string,
): FirewallPolicy | undefined => list.find((entry) => entry.name === name)

const isWeb = (policy: FirewallPolicyBody): boolean =>
  policy.destination?.matching_target === "WEB"

/**
 * Writes the rule disabled and reads it back. A rule is only called disabled
 * once the controller says `enabled: false`; silence or a failed read is not
 * an answer.
 */
const contain = async (
  session: UnifiSession,
  rule: FirewallPolicy,
): Promise<boolean> =>
  updateFirewallPolicy(session, rule._id, { ...rule, enabled: false })
    .then(async () => {
      // The same rule by id, with nothing else under its name.
      const rows = (await listFirewallPolicies(session)).filter(
        (entry) => entry.name === rule.name,
      )
      return (
        rows.length === 1 &&
        rows[0]?._id === rule._id &&
        rows[0].enabled === false
      )
    })
    .catch(() => false)

/**
 * Where the HTTPS rule stands once a run must stop: reads it, and writes it
 * disabled with a read-back when it is not already. Only "off" and "absent"
 * are claims the run may make; anything that could not be read is "unknown".
 */
const containWeb = async (
  session: UnifiSession,
  name: string,
): Promise<"absent" | "off" | "unknown"> => {
  let rule: FirewallPolicy | undefined
  try {
    const named = (await listFirewallPolicies(session)).filter(
      (entry) => entry.name === name,
    )
    const runners = (await listFirewallZones(session)).find(
      (zone) => zone.name === RUNNER.zoneName,
    )
    // Two rules with the name, or one that is not exactly ours: which rule is
    // ours is unknown, so nothing is claimed about any of them.
    if (named.length > 1) {
      return "unknown"
    }
    rule = named[0]
    if (
      rule &&
      (!runners ||
        !isOurPolicy(rule, runners, await listFirewallZones(session)))
    ) {
      return "unknown"
    }
  } catch {
    return "unknown"
  }
  if (!rule) {
    return "absent"
  }
  if (rule.enabled === false) {
    return "off"
  }
  return (await contain(session, rule)) ? "off" : "unknown"
}

/** Stops the run, and says only what a read-back showed about the HTTPS rule. */
const stopWith = async (
  session: UnifiSession,
  name: string,
  lines: string[],
  text: string,
): Promise<never> => {
  const state = await containWeb(session, name)
  throw new StopError(
    [...lines, text, state === "unknown" ? UNCONTAINED : CONFIRMED_OFF].join(
      "\n",
    ),
  )
}

/** Whether any switch port carries the runner profile. */
const runnerAttached = async (session: UnifiSession): Promise<boolean> => {
  const profile = (await listPortProfiles(session)).find(
    (entry) => entry.name === RUNNER.profileName,
  )
  return (
    profile !== undefined &&
    (await listDeviceConfigs(session)).some((device) =>
      (device.port_overrides ?? []).some(
        (override) => override.portconf_id === profile._id,
      ),
    )
  )
}

/**
 * The controller's own words that name the domain match as unsupported, as
 * against any other refusal.
 */
const unsupportedDomains = (error: unknown): boolean =>
  /HTTP 4\d\d/.test((error as Error).message ?? "") &&
  /matching_target|web_domains|domain/i.test((error as Error).message ?? "")

/** A refusal by the controller itself, as against a write whose answer was lost. */
const isRejection = (error: unknown): boolean =>
  /HTTP 4\d\d/.test((error as Error).message ?? "")

/**
 * Writes the policies in their evaluation order, with the HTTPS allow staged.
 * It is written disabled with everything else, and enabled only after the
 * whole set has been read back and every deny is confirmed in place. Then it
 * is read back once more. A controller that rejects it or drops its domain
 * list gets the question for the captain. Every stop says only what a
 * read-back showed: a rule is "disabled" or "absent" when the controller said
 * so, and otherwise the run says it may be active.
 */
const ensurePolicies = async (
  session: UnifiSession,
  sources: SshSource[],
  lines: string[],
): Promise<void> => {
  const zones = await listFirewallZones(session)
  const runners = zones.find((zone) => zone.name === RUNNER.zoneName)
  const external = zoneByKey(zones, "external")
  const gateway = zoneByKey(zones, "gateway")
  const internal = zones.find(
    (zone) =>
      zone.zone_key?.toLowerCase() === "internal" ||
      zone.name.toLowerCase() === "internal",
  )
  if (!runners || !external || !gateway || !internal) {
    throw new Error(
      "The Runners, Internal, Gateway and External zones are needed before the policies.",
    )
  }
  const wanted = desiredPolicies({
    runnersZone: runners._id,
    gatewayZone: gateway._id,
    externalZone: external._id,
    internalZone: internal._id,
    otherZones: zones.filter((zone) => zone._id !== runners._id),
    sources,
  })
  const web = wanted.find(isWeb)
  const ours = (await listFirewallPolicies(session)).filter((policy) =>
    policy.name.startsWith(RUNNER.policyPrefix),
  )
  // The list the update ids come from is the list that is checked.
  const problem =
    policyProblem(ours, runners, zones) ?? orderProblem(ours, wanted)
  if (problem) {
    throw new StopError(
      `REFUSED: ${problem}. Nothing was written. Fix or remove it in the UniFi console, or take the policies out with UNIFI_RUNNER=remove, and apply again.`,
    )
  }

  // An allow rewritten in place on an attached runner would be live before
  // its match is read back, so it waits until the Mac is off the port.
  const allowRepairs = diffPolicies(ours, wanted).filter(
    (change) =>
      change.kind === "update" &&
      change.policy.action === "ALLOW" &&
      !isWeb(change.policy),
  )
  if (allowRepairs.length > 0 && (await runnerAttached(session))) {
    throw new StopError(
      `REFUSED: ${allowRepairs.map((c) => `"${c.policy.name}"`).join(", ")} needs repair while the Mac is on the runner port, and an allow rewritten in place would be live before it is read back. The HTTPS allow was left off. Take the Mac off with UNIFI_RUNNER=remove, then apply again.`,
    )
  }

  for (const change of diffPolicies(ours, wanted)) {
    const staged = isWeb(change.policy)
      ? { ...change.policy, enabled: false }
      : change.policy
    try {
      if (change.kind === "create") {
        await createFirewallPolicy(session, staged)
      } else {
        await updateFirewallPolicy(session, change.id, staged)
      }
    } catch (error) {
      if (!isWeb(change.policy)) {
        throw error
      }
      lines.push(
        `FAIL: the controller said no to "${change.policy.name}": ${(error as Error).message}`,
      )
      // The policies after it are not written: they would sit before this one
      // when it is created later, and the order is the rule.
      return stopWith(
        session,
        change.policy.name,
        lines,
        unsupportedDomains(error)
          ? BY_NAME_QUESTION
          : isRejection(error)
            ? REJECTED
            : UNKNOWN_OUTCOME,
      )
    }
    lines.push(`done: ${change.kind} policy "${change.policy.name}"`)
  }
  if (!web) {
    return
  }
  let stored: FirewallPolicy[]
  try {
    stored = await listFirewallPolicies(session)
  } catch {
    return stopWith(session, web.name, lines, UNKNOWN_OUTCOME)
  }
  const missingDeny = wanted.filter((policy) => {
    const found = find(stored, policy.name)
    return !isWeb(policy) && (found === undefined || !samePolicy(found, policy))
  })
  if (missingDeny.length > 0) {
    return stopWith(
      session,
      web.name,
      lines,
      `STOP: ${missingDeny.map((p) => p.name).join(", ")} did not read back as written.`,
    )
  }
  const staged = find(stored, web.name)
  if (staged && staged.enabled === undefined) {
    return stopWith(session, web.name, lines, UNKNOWN_OUTCOME)
  }
  // An omitted `enabled` reads as disabled to samePolicy, so staging also
  // needs the controller to say so: a rule is never taken as off on silence.
  const holds =
    staged !== undefined &&
    ((staged.enabled === false &&
      samePolicy(staged, { ...web, enabled: false })) ||
      (staged.enabled === true && samePolicy(staged, web)))
  if (!staged) {
    return stopWith(session, web.name, lines, UNKNOWN_OUTCOME)
  }
  if (!holds) {
    // Only a rule that came back without its domain list shows that this
    // controller cannot match by name; any other difference is not that.
    const lost =
      staged.destination?.matching_target !== "WEB" ||
      (staged.destination?.web_domains ?? []).length === 0
    if (!lost) {
      return stopWith(session, web.name, lines, MISMATCH)
    }
    // A same-name row that is not the one written is not deleted.
    if (duplicateNames(stored).includes(web.name)) {
      return stopWith(session, web.name, lines, UNKNOWN_OUTCOME)
    }
    lines.push(
      `FAIL: the controller did not keep the domain list of "${web.name}"; it is being switched off.`,
    )
    await deleteFirewallPolicy(session, staged._id).catch(() => undefined)
    return stopWith(session, web.name, lines, BY_NAME_QUESTION)
  }

  // The order and the absence of other allows are read from what the
  // controller stored, before anything is enabled and not only before it is
  // written: a rule that was moved or added since would put the allow first.
  const ourStored = stored.filter((policy) =>
    policy.name.startsWith(RUNNER.policyPrefix),
  )
  const unsafe =
    duplicateNames(ourStored).length > 0
      ? "a policy of ours is listed twice"
      : (orderProblem(ourStored, wanted) ??
        (conflictingAllows(
          stored,
          runners._id,
          new Set(wanted.map((policy) => policy.name)),
        ).length > 0
          ? "another policy allows traffic into or out of the runner zone"
          : undefined))
  if (unsafe) {
    return stopWith(
      session,
      web.name,
      lines,
      `STOP: ${unsafe}. Run nx run unifi:runner-plan.`,
    )
  }

  if (staged.enabled === true) {
    return
  }
  try {
    await updateFirewallPolicy(session, staged._id, {
      ...staged,
      enabled: true,
    })
    const after = find(await listFirewallPolicies(session), web.name)
    if (!after || after.enabled !== true || !samePolicy(after, web)) {
      throw new Error("the enabled rule did not read back as written")
    }
  } catch {
    // The enable may have taken effect before its answer failed.
    return stopWith(session, web.name, lines, UNKNOWN_OUTCOME)
  }
  lines.push(
    `done: enabled policy "${web.name}" after the denies were confirmed`,
  )
}

/**
 * Creates the network, its zone and the profile, then the policies. Needs no
 * cable and never touches a port.
 */
const applyPlan = async (
  session: UnifiSession,
  plan: Plan,
  observed: RunnerObserved,
  sources: SshSource[],
): Promise<string[]> => {
  const lines: string[] = []
  let networkId = observed.networks.find(
    (network) => network.name === RUNNER.networkName,
  )?._id

  // Nothing is changed beside an HTTPS allow that is on: a network, profile
  // or deny rewritten while it stays enabled would leave it live next to
  // something not yet confirmed. It is switched off and read back first, and
  // enabled again only by ensurePolicies after everything reads back.
  const live = observed.policies.find((policy) => policy.name === WEB_POLICY)
  const contained =
    plan.steps.length > 0 && live !== undefined && live.enabled !== false
  if (contained && (await containWeb(session, WEB_POLICY)) === "unknown") {
    throw new StopError(UNCONTAINED)
  }

  for (const step of plan.steps) {
    switch (step.kind) {
      case "create-network":
        networkId = (await createNetwork(session, desiredNetwork))._id
        break
      case "update-network":
        await updateNetwork(session, step.id, step.patch)
        break
      case "create-zone":
        if (!networkId) {
          throw new Error(
            "The runner network has no id, so its zone cannot hold it.",
          )
        }
        await createFirewallZone(session, {
          name: RUNNER.zoneName,
          network_ids: [networkId],
        })
        break
      case "create-profile":
        if (!networkId) {
          throw new Error(
            "The runner network has no id, so the profile cannot point at it.",
          )
        }
        await createPortProfile(session, {
          name: RUNNER.profileName,
          ...managedProfileFields(networkId),
        })
        break
      case "update-profile":
        await updatePortProfile(session, step.id, step.patch)
        break
      case "ensure-policies":
        await ensurePolicies(session, sources, lines)
        continue
    }
    lines.push(`done: ${step.summary}`)
  }
  if (
    contained &&
    !plan.steps.some((step) => step.kind === "ensure-policies")
  ) {
    await ensurePolicies(session, sources, lines)
  }
  return lines
}

/**
 * Assigns the profile to the Mac's port. Each port is decided on one fresh
 * read of the controller: the same read supplies the isolation checks, the
 * port checks (adopted, link, not an uplink, what the port has now) and the
 * override list that is written back, because the controller replaces the
 * whole `port_overrides` list and a plan from earlier may be out of date.
 */
const applyPortSteps = async (
  session: UnifiSession,
  ports: RunnerPort[],
  options: { cabled: boolean; sources: SshSource[]; versionKnown: boolean },
): Promise<string[]> => {
  const lines: string[] = []
  for (const target of ports) {
    const fresh = await observeRunner(session)
    const bad = failed(
      verifyRunner(fresh, [target], options.sources, { ports: false }).checks,
    )
    if (bad.length > 0) {
      throw new StopError(
        [
          ...bad.map((check) => `FAIL: ${check.name}`),
          "REFUSED: the isolation is not confirmed, so no port was changed.",
        ].join("\n"),
      )
    }
    const plan = buildPlan(fresh, [target], options)
    const gate = portPhaseGate(plan)
    if (!gate.open) {
      throw new StopError(gate.lines.join("\n"))
    }
    const step = plan.portSteps[0]
    if (!step) {
      lines.push(`Port ${target.port} of ${target.switchMac} already assigned.`)
      continue
    }
    const profile = fresh.profiles.find(
      (entry) => entry.name === RUNNER.profileName,
    )
    const device = fresh.devices.find((entry) => entry._id === step.deviceId)
    if (!profile || !device) {
      throw new Error(
        `Port profile "${RUNNER.profileName}" or switch ${step.deviceId} is missing; run the network phase first.`,
      )
    }
    // The controller replaces the whole list, so it is written from the
    // switch's answer right before the write, and the same answer decides
    // again whether the port may be assigned: adoption, link, uplink and what
    // the port has now are read from it, not from the earlier read.
    const devices = await listDeviceConfigs(session)
    const last = buildPlan(
      {
        ...fresh,
        devices,
        states: devices as unknown as UnifiDeviceState[],
      },
      [target],
      options,
    )
    const lastGate = portPhaseGate(last)
    // The switch written is the one the last plan validated, by its id.
    const latest = devices.find(
      (entry) => entry._id === last.portSteps[0]?.deviceId,
    )
    if (!lastGate.open || !latest) {
      throw new StopError(
        [
          ...lastGate.lines,
          `REFUSED: the port of ${device.name ?? device.mac} changed while this ran. Nothing was written. Run it again.`,
        ].join("\n"),
      )
    }
    await setPortOverrides(
      session,
      latest._id,
      assignProfile(latest.port_overrides ?? [], target.port, profile._id),
    )
    lines.push(`done: ${step.summary}`)
  }
  return lines
}

const portPhaseGate = (plan: Plan): { open: boolean; lines: string[] } =>
  portGate(plan.portsHeld, plan.portChecks)

const STOPPED_ENV = "RUNNER_MAC_STOPPED"

/**
 * Takes the runner network out, in the order that keeps the firewall until
 * the Mac is off the network. A port that still carries the profile is only
 * touched once the captain has said the Mac's runner is stopped and the Mac
 * is unplugged or off (RUNNER_MAC_STOPPED=confirmed). Each switch is read
 * again right before it is written. The firewall policies go only when no
 * port, no other profile and no client still uses the network. Only objects
 * that pass the same ownership tests apply uses are removed.
 */
const removeRunner = async (
  session: UnifiSession,
  options: { stopped: boolean; ports: RunnerPort[] },
): Promise<string[]> => {
  const lines: string[] = []
  const observed = await observeRunner(session)
  const found = observed.networks.find(
    (entry) => entry.name === RUNNER.networkName,
  )
  const network = found && isOurNetwork(found) ? found : undefined
  if (found && !network) {
    lines.push(
      `KEPT: network "${RUNNER.networkName}" is not the one this made (VLAN ${found.vlan}, ${found.ip_subnet ?? "no subnet"})`,
    )
  }
  const profile = observed.profiles.find(
    (entry) => entry.name === RUNNER.profileName,
  )
  const profileOurs =
    profile !== undefined &&
    network !== undefined &&
    profile.native_networkconf_id === network._id
  if (profile && !profileOurs) {
    lines.push(
      `KEPT: port profile "${RUNNER.profileName}" is not the one this made`,
    )
  }
  // The same test apply uses: the zone holds our network and nothing else.
  const zone = observed.zones.find((entry) => entry.name === RUNNER.zoneName)
  const zoneOurs =
    zone !== undefined &&
    network !== undefined &&
    (zone.network_ids ?? []).length === 1 &&
    zone.network_ids?.[0] === network._id
  if (zone && !zoneOurs) {
    lines.push(`KEPT: zone "${RUNNER.zoneName}" is not the one this made`)
  }
  // Ownership is settled before anything is released or deleted.
  const unclear =
    zone && zoneOurs
      ? policyProblem(observed.policies, zone, observed.zones)
      : undefined
  if (unclear) {
    throw new StopError(
      `REFUSED: ${unclear}. Nothing was changed. Fix or remove it in the UniFi console and run this again.`,
    )
  }

  if (profile && profileOurs) {
    // This controller may have no profile named "All"; the port is then
    // released by clearing only the runner profile from it.
    const defaultProfile = observed.profiles.find(
      (entry) => entry.name === RUNNER.defaultProfileName,
    )
    const holds = (device: { port_overrides?: PortOverride[] }) =>
      (device.port_overrides ?? []).some(
        (override) => override.portconf_id === profile._id,
      )
    const onProfile = observed.devices.filter(holds)
    if (onProfile.length > 0 && !options.stopped) {
      throw new StopError(
        `REFUSED: a port still has "${RUNNER.profileName}". Stop the runner on the Mac and unplug it or turn it off, then run this again with ${STOPPED_ENV}=confirmed. Nothing was changed.`,
      )
    }
    if (onProfile.length > 0 && options.ports.length === 0) {
      throw new StopError(
        `REFUSED: a port holds "${RUNNER.profileName}" but no port is configured, so which one is the Mac's is not known. Set it in ports.json and run this again. Nothing was changed.`,
      )
    }
    // Only a configured port that was confirmed offline is released. Any
    // other port with the profile keeps it, and with it the firewall.
    for (const target of options.ports) {
      const listed = onProfile.find(
        (entry) => entry.mac.toLowerCase() === target.switchMac.toLowerCase(),
      )
      if (!listed) {
        continue
      }
      const device = (await listDeviceConfigs(session)).find(
        (entry) => entry._id === listed._id,
      )
      const overrides = device?.port_overrides ?? []
      if (
        !device ||
        !overrides.some(
          (o) => o.portconf_id === profile._id && o.port_idx === target.port,
        )
      ) {
        continue
      }
      // The Mac is said to be stopped; the switch has to agree before the
      // port is touched.
      const link = (
        device as { port_table?: Array<{ port_idx?: number; up?: boolean }> }
      ).port_table?.find((entry) => entry.port_idx === target.port)
      if (link?.up !== false) {
        throw new StopError(
          `REFUSED: port ${target.port} of ${device.name ?? device.mac} still shows a link (or none is reported), so the Mac is not confirmed off the network. Unplug it or turn it off and run this again. Nothing was changed.`,
        )
      }
      // A name or setting someone gave the port stays; only the profile goes.
      await setPortOverrides(
        session,
        device._id,
        releaseProfile(
          overrides,
          profile._id,
          defaultProfile?._id,
          ["port_idx", "portconf_id"],
          target.port,
        ),
      )
      lines.push(
        `done: port ${target.port} of ${device.name ?? device.mac} released from "${RUNNER.profileName}"`,
      )
    }
    const stillUsed = (await listDeviceConfigs(session)).some((device) =>
      (device.port_overrides ?? []).some(
        (override) => override.portconf_id === profile._id,
      ),
    )
    if (stillUsed) {
      lines.push(
        `KEPT: profile "${RUNNER.profileName}" is still on a port, so the firewall policies were left in place`,
      )
      return lines
    }
  }

  if (network) {
    const others = (await listPortProfiles(session)).filter(
      (entry) =>
        entry.native_networkconf_id === network._id &&
        entry._id !== profile?._id,
    )
    const clients = (await listClients(session)).filter(
      (client) =>
        client.network === RUNNER.networkName ||
        (client.ip ?? "").startsWith(
          RUNNER.gateway.split(".").slice(0, 3).join(".") + ".",
        ),
    )
    if (others.length > 0 || clients.length > 0) {
      lines.push(
        others.length > 0
          ? `KEPT: the firewall policies and the network, because ${others.map((p) => `"${p.name}"`).join(", ")} still uses it`
          : `KEPT: the firewall policies and the network, because ${clients.length} client(s) are still on it (${clients.map((c) => c.ip ?? c.mac).join(", ")})`,
      )
      return lines
    }
  }

  if (zone && zoneOurs) {
    // Teardown is authorized on this last list, not the one read at the start:
    // a rule of someone else that refers to the zone, or one of ours that is
    // no longer exactly ours, keeps the zone and the denies.
    const final = await listFirewallPolicies(session)
    const dependents = final.filter(
      (policy) =>
        !policy.name.startsWith(RUNNER.policyPrefix) &&
        policy.predefined !== true &&
        (policy.source?.zone_id === zone._id ||
          policy.destination?.zone_id === zone._id),
    )
    const unclear = policyProblem(final, zone, observed.zones)
    if (dependents.length > 0 || unclear) {
      lines.push(
        `KEPT: the firewall policies, the zone, the network and the profile, because ${
          unclear ??
          `${dependents.map((p) => `"${p.name}"`).join(", ")} refers to the zone`
        }`,
      )
      return lines
    }
    const policies = final.filter((entry) =>
      entry.name.startsWith(RUNNER.policyPrefix),
    )
    for (const policy of policies) {
      await deleteFirewallPolicy(session, policy._id)
      lines.push(`done: deleted policy "${policy.name}"`)
    }
  }
  if (profile && profileOurs) {
    await deletePortProfile(session, profile._id)
    lines.push(`done: deleted port profile "${RUNNER.profileName}"`)
  }
  if (network) {
    await deleteNetwork(session, network._id)
    lines.push(`done: deleted network "${RUNNER.networkName}"`)
  }
  if (zone && zoneOurs) {
    const stillThere = (await listNetworks(session)).some(
      (entry) => entry._id === network?._id,
    )
    if (stillThere) {
      lines.push(
        `KEPT: zone "${RUNNER.zoneName}" still holds the runner network`,
      )
    } else {
      await deleteFirewallZone(session, zone._id)
      lines.push(`done: deleted zone "${RUNNER.zoneName}"`)
    }
  }
  if (lines.length === 0) {
    lines.push("Nothing to remove.")
  }
  return lines
}

export {
  BY_NAME_QUESTION,
  STOPPED_ENV,
  StopError,
  UNCONTAINED,
  UNKNOWN_OUTCOME,
  applyPlan,
  applyPortSteps,
  observeRunner,
  portPhaseGate,
  removeRunner,
}
