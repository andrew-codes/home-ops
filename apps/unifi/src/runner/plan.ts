import type {
  FirewallPolicy,
  FirewallPolicyBody,
  FirewallPolicyEnd,
  FirewallZone,
  UnifiNetwork,
  UnifiPortProfile,
} from "@ha/unifi-client"

import type { Observed } from "../storage/plan"
import { currentProfileId } from "../storage/plan"
import type { RunnerPort, SshSource } from "./config"
import { normalizeMac } from "./config"
import { ALLOWED_DOMAINS, PRIVATE_RANGES, RUNNER } from "./settings"

interface RunnerObserved extends Observed {
  zones: FirewallZone[]
  policies: FirewallPolicy[]
}

interface Check {
  name: string
  ok: boolean
}

type Step =
  | { kind: "create-network"; summary: string }
  | {
      kind: "update-network"
      summary: string
      id: string
      patch: Partial<UnifiNetwork>
    }
  | { kind: "ensure-zone"; summary: string }
  | { kind: "create-profile"; summary: string }
  | {
      kind: "update-profile"
      summary: string
      id: string
      patch: Partial<UnifiPortProfile>
    }
  | { kind: "ensure-policies"; summary: string }

interface PortStep {
  kind: "assign-port"
  summary: string
  target: RunnerPort
  deviceId: string
}

interface Plan {
  steps: Step[]
  checks: Check[]
  /** Policies that would be created or changed, by name. */
  policyChanges: string[]
  portSteps: PortStep[]
  portChecks: Check[]
  portsHeld: string[]
}

const managedProfileFields = (networkId: string) => ({
  forward: "native",
  native_networkconf_id: networkId,
  tagged_vlan_mgmt: "block_all",
  isolation: false,
})

const desiredNetwork = {
  name: RUNNER.networkName,
  purpose: "corporate",
  enabled: true,
  vlan_enabled: true,
  vlan: RUNNER.vlan,
  networkgroup: "LAN",
  ip_subnet: RUNNER.gatewaySubnet,
  dhcpd_enabled: true,
  dhcpd_start: RUNNER.dhcpStart,
  dhcpd_stop: RUNNER.dhcpStop,
  dhcpd_leasetime: RUNNER.leaseSeconds,
}

const toInt = (ip: string): number =>
  ip.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0)

/** The first and last address a CIDR such as 192.168.40.1/24 covers. */
const span = (cidr: string): [number, number] | undefined => {
  const [ip, bits] = cidr.split("/")
  const prefix = Number(bits)
  if (!ip || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return undefined
  }
  const size = 2 ** (32 - prefix)
  const first = Math.floor(toInt(ip) / size) * size
  return [first, first + size - 1]
}

const overlaps = (a: string, b: string): boolean => {
  const left = span(a)
  const right = span(b)
  return (
    left !== undefined &&
    right !== undefined &&
    left[0] <= right[1] &&
    right[0] <= left[1]
  )
}

const zoneByKey = (
  zones: FirewallZone[],
  key: "external" | "gateway",
): FirewallZone | undefined =>
  zones.find(
    (zone) =>
      zone.zone_key?.toLowerCase() === key || zone.name.toLowerCase() === key,
  )

interface PolicyContext {
  runnersZone: string
  gatewayZone: string
  externalZone: string
  /** Every zone but the runners', in the controller's order. */
  otherZones: FirewallZone[]
  sources: SshSource[]
  internalZone: string
}

const policyBase = {
  enabled: true,
  ip_version: "IPV4",
  connection_state_type: "ALL",
  connection_states: [] as string[],
  logging: false,
  match_ip_sec: false,
  match_opposite_protocol: false,
  icmp_typename: "ANY",
  icmp_v6_typename: "ANY",
  schedule: { mode: "ALWAYS" },
}

const anyEnd = (zone: string, extra: Partial<FirewallPolicyEnd> = {}) => ({
  zone_id: zone,
  matching_target: "ANY",
  port_matching_type: "ANY",
  ...extra,
})

const policyName = (suffix: string): string => `${RUNNER.policyPrefix}${suffix}`

/**
 * The firewall policies of the runner network, in the order they must be
 * evaluated: SSH in, DNS to the gateway only, every private range blocked
 * before the one allow to the internet, then everything else out is blocked,
 * one policy for each other zone.
 */
const desiredPolicies = (context: PolicyContext): Array<FirewallPolicyBody> => {
  const allow = {
    ...policyBase,
    action: "ALLOW",
    create_allow_respond: true,
  }
  const block = { ...policyBase, action: "BLOCK", create_allow_respond: false }
  return [
    ...context.sources.map((source) => ({
      ...allow,
      name: policyName(`ssh from ${source.label}`),
      protocol: "tcp",
      source: anyEnd(context.internalZone, {
        matching_target: "IP",
        ips: source.ips,
      }),
      destination: anyEnd(context.runnersZone, {
        port_matching_type: "SPECIFIC",
        port: "22",
      }),
    })),
    {
      ...allow,
      name: policyName("dns to the gateway"),
      protocol: "tcp_udp",
      source: anyEnd(context.runnersZone),
      destination: anyEnd(context.gatewayZone, {
        port_matching_type: "SPECIFIC",
        port: "53",
      }),
    },
    {
      ...block,
      name: policyName("block private addresses"),
      protocol: "all",
      source: anyEnd(context.runnersZone),
      destination: anyEnd(context.externalZone, {
        matching_target: "IP",
        ips: PRIVATE_RANGES,
      }),
    },
    {
      ...allow,
      name: policyName("https to GitHub and package sources"),
      protocol: "tcp",
      source: anyEnd(context.runnersZone),
      destination: anyEnd(context.externalZone, {
        matching_target: "WEB",
        web_domains: ALLOWED_DOMAINS,
        port_matching_type: "SPECIFIC",
        port: "443",
      }),
    },
    ...context.otherZones.map((zone) => ({
      ...block,
      name: policyName(`block to ${zone.name}`),
      protocol: "all",
      source: anyEnd(context.runnersZone),
      destination: anyEnd(zone._id),
    })),
  ]
}

const sorted = (list: string[] | undefined): string =>
  JSON.stringify([...(list ?? [])].sort())

/** The fields we manage, in a form two policies can be compared by. */
const essence = (policy: FirewallPolicyBody) => ({
  enabled: policy.enabled !== false,
  action: policy.action,
  protocol: policy.protocol,
  respond: policy.create_allow_respond === true,
  source: [
    policy.source?.zone_id,
    policy.source?.matching_target,
    sorted(policy.source?.ips),
  ],
  destination: [
    policy.destination?.zone_id,
    policy.destination?.matching_target,
    sorted(policy.destination?.ips),
    sorted(policy.destination?.web_domains),
    policy.destination?.port_matching_type,
    policy.destination?.port ?? null,
  ],
})

const sameEssence = (a: FirewallPolicyBody, b: FirewallPolicyBody): boolean =>
  JSON.stringify(essence(a)) === JSON.stringify(essence(b))

type PolicyChange =
  | { kind: "create"; policy: FirewallPolicyBody }
  | { kind: "update"; id: string; policy: FirewallPolicyBody }

/**
 * What is left to do for the policies. A policy is ours by its name prefix.
 * Existing ones are brought to the wanted fields in place, so their order
 * stays, and are never created twice.
 */
const diffPolicies = (
  existing: FirewallPolicy[],
  wanted: Array<FirewallPolicyBody>,
): PolicyChange[] =>
  wanted.flatMap((policy): PolicyChange[] => {
    const found = existing.find((entry) => entry.name === policy.name)
    if (!found) {
      return [{ kind: "create", policy }]
    }
    if (sameEssence(found, policy)) {
      return []
    }
    return [
      {
        kind: "update",
        id: found._id,
        policy: {
          ...found,
          ...policy,
          source: { ...found.source, ...policy.source },
          destination: { ...found.destination, ...policy.destination },
        },
      },
    ]
  })

/** The keys apply writes, which must already exist on the live objects. */
const POLICY_KEYS = [
  "name",
  "enabled",
  "action",
  "protocol",
  "source",
  "destination",
  "index",
]

/**
 * Proof that the field names are the controller's own: at least one policy
 * it already holds carries every key apply writes, with the zone and target
 * fields inside source and destination, and a zone carries its networks.
 * The domain list key can only be seen on a policy that already matches by
 * name, so it is reported and checked by reading back after a write instead.
 */
const shapeChecks = (
  observed: RunnerObserved,
): { checks: Check[]; notes: string[] } => {
  const notes: string[] = []
  const policyOk = observed.policies.some(
    (policy) =>
      POLICY_KEYS.every((key) => key in policy) &&
      policy.source?.zone_id !== undefined &&
      policy.destination?.matching_target !== undefined,
  )
  const zoneOk = observed.zones.some(
    (zone) => "network_ids" in zone && "name" in zone,
  )
  const seenWeb = observed.policies.some(
    (policy) => policy.destination?.matching_target === "WEB",
  )
  if (!seenWeb) {
    notes.push(
      'No existing policy matches by domain, so the key "web_domains" is not seen on this controller. Apply reads the policy back and stops if the domain list was not kept.',
    )
  }
  return {
    checks: [
      {
        name: `zone-based firewall is on and its policies carry the keys apply writes (${POLICY_KEYS.join(", ")}, source.zone_id, destination.matching_target)`,
        ok: policyOk,
      },
      { name: "zones carry name and network_ids", ok: zoneOk },
    ],
    notes,
  }
}

const buildPlan = (
  observed: RunnerObserved,
  ports: RunnerPort[],
  options: { cabled: boolean; sources: SshSource[] },
): Plan & { notes: string[] } => {
  const steps: Step[] = []
  const checks: Check[] = []

  const shape = shapeChecks(observed)
  checks.push(...shape.checks)

  const clash = observed.networks.filter(
    (network) =>
      network.name !== RUNNER.networkName &&
      (Number(network.vlan) === RUNNER.vlan ||
        (network.ip_subnet !== undefined &&
          overlaps(network.ip_subnet, RUNNER.gatewaySubnet))),
  )
  checks.push({
    name: `VLAN ${RUNNER.vlan} and ${RUNNER.gatewaySubnet} are not used by another network${
      clash.length ? ` (used by ${clash.map((n) => n.name).join(", ")})` : ""
    }`,
    ok: clash.length === 0,
  })

  const network = observed.networks.find(
    (entry) => entry.name === RUNNER.networkName,
  )
  if (!network) {
    steps.push({
      kind: "create-network",
      summary: `create network "${RUNNER.networkName}": VLAN ${RUNNER.vlan}, gateway ${RUNNER.gatewaySubnet}, DHCP ${RUNNER.dhcpStart} to ${RUNNER.dhcpStop}`,
    })
  } else {
    const matches =
      network.purpose === desiredNetwork.purpose &&
      Number(network.vlan) === RUNNER.vlan &&
      network.ip_subnet === RUNNER.gatewaySubnet
    checks.push({
      name: `existing network "${RUNNER.networkName}" is ours: VLAN ${RUNNER.vlan}, ${RUNNER.gatewaySubnet} (found ${network.purpose}, VLAN ${network.vlan}, ${network.ip_subnet ?? "no subnet"})`,
      ok: matches,
    })
    if (matches && network.enabled === false) {
      steps.push({
        kind: "update-network",
        id: network._id,
        patch: { enabled: true },
        summary: `enable network "${RUNNER.networkName}"`,
      })
    }
  }

  const zone = observed.zones.find((entry) => entry.name === RUNNER.zoneName)
  const strangers = (zone?.network_ids ?? []).filter(
    (id) => id !== network?._id,
  )
  if (zone) {
    checks.push({
      name: `existing zone "${RUNNER.zoneName}" holds only the runner network${strangers.length ? ` (also ${strangers.join(", ")})` : ""}`,
      ok: strangers.length === 0,
    })
  }
  if (!zone || !network || !(zone.network_ids ?? []).includes(network._id)) {
    steps.push({
      kind: "ensure-zone",
      summary: `${zone ? "put the runner network in" : "create"} firewall zone "${RUNNER.zoneName}"`,
    })
  }

  const profile = observed.profiles.find(
    (entry) => entry.name === RUNNER.profileName,
  )
  if (!profile) {
    steps.push({
      kind: "create-profile",
      summary: `create port profile "${RUNNER.profileName}": native "${RUNNER.networkName}", no tagged VLANs, no isolation`,
    })
  } else if (network) {
    const wanted = managedProfileFields(network._id)
    const patch = Object.fromEntries(
      Object.entries(wanted).filter(
        ([key, value]) => profile[key as keyof UnifiPortProfile] !== value,
      ),
    )
    if (Object.keys(patch).length > 0) {
      steps.push({
        kind: "update-profile",
        id: profile._id,
        patch,
        summary: `update port profile "${RUNNER.profileName}": ${Object.keys(patch).join(", ")}`,
      })
    }
  }

  const external = zoneByKey(observed.zones, "external")
  const gateway = zoneByKey(observed.zones, "gateway")
  const internal = observed.zones.find(
    (entry) =>
      entry.zone_key?.toLowerCase() === "internal" ||
      entry.name.toLowerCase() === "internal",
  )
  checks.push({
    name: "the Internal, Gateway and External zones exist",
    ok:
      external !== undefined && gateway !== undefined && internal !== undefined,
  })

  const policyChanges: string[] = []
  if (external && gateway && internal) {
    const context: PolicyContext = {
      runnersZone: zone?._id ?? "(new zone)",
      gatewayZone: gateway._id,
      externalZone: external._id,
      internalZone: internal._id,
      otherZones: observed.zones.filter(
        (entry) => entry.name !== RUNNER.zoneName,
      ),
      sources: options.sources,
    }
    const wanted = desiredPolicies(context)
    const known = new Set(wanted.map((policy) => policy.name))
    const unknown = observed.policies.filter(
      (policy) =>
        policy.name.startsWith(RUNNER.policyPrefix) && !known.has(policy.name),
    )
    checks.push({
      name: `no other policy carries the name prefix "${RUNNER.policyPrefix}"${unknown.length ? ` (found ${unknown.map((p) => p.name).join(", ")})` : ""}`,
      ok: unknown.length === 0,
    })
    for (const change of diffPolicies(zone ? observed.policies : [], wanted)) {
      policyChanges.push(
        `${change.kind === "create" ? "create" : "update"} policy "${change.policy.name}"`,
      )
    }
    if (policyChanges.length > 0) {
      steps.push({
        kind: "ensure-policies",
        summary: `${policyChanges.length} firewall policies to write`,
      })
    }
  }

  const portChecks: Check[] = []
  const portSteps: PortStep[] = []
  const portsHeld: string[] = []
  if (ports.length === 0) {
    portsHeld.push(
      "No port is listed in apps/unifi/src/runner/ports.json. Port assignment is skipped. Run `nx run unifi:probe`, pick the Mac's port, then fill the file in.",
    )
  } else if (!options.cabled) {
    portsHeld.push(
      "PAUSED until the Mac is cabled: RUNNER_MAC_CABLED is not 'confirmed'. Plug the Mac into the listed port, then set RUNNER_MAC_CABLED=confirmed.",
    )
  }
  const defaultProfile = observed.profiles.find(
    (entry) => entry.name === RUNNER.defaultProfileName,
  )
  for (const target of ports) {
    const label = `the Mac (${target.switchMac} port ${target.port})`
    const config = observed.devices.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    const state = observed.states.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    portChecks.push({
      name: `${label}: the switch is adopted`,
      ok: config !== undefined,
    })
    const portState = state?.port_table?.find(
      (entry) => entry.port_idx === target.port,
    )
    portChecks.push({
      name: `${label}: the port exists`,
      ok: portState !== undefined,
    })
    if (!config || !portState) {
      continue
    }
    portChecks.push({
      name: `${label}: link is up (${portState.speed ?? 0} Mbit/s)`,
      ok: portState.up === true,
    })
    const current = currentProfileId(config, state, target.port)
    const alreadyOurs = profile !== undefined && current === profile._id
    portChecks.push({
      name: `${label}: the port is unused (profile "${RUNNER.defaultProfileName}") or already "${RUNNER.profileName}"`,
      ok:
        current === undefined || current === defaultProfile?._id || alreadyOurs,
    })
    if (target.expectedMacs) {
      const strangerMacs = observed.clients.filter(
        (client) =>
          client.sw_mac !== undefined &&
          normalizeMac(client.sw_mac) === target.switchMac &&
          client.sw_port === target.port &&
          !target.expectedMacs?.includes(normalizeMac(client.mac)),
      )
      portChecks.push({
        name: `${label}: only the Mac is behind the port${strangerMacs.length ? ` (also ${strangerMacs.map((c) => c.mac).join(", ")})` : ""}`,
        ok: strangerMacs.length === 0,
      })
    }
    if (!alreadyOurs) {
      portSteps.push({
        kind: "assign-port",
        target,
        deviceId: config._id,
        summary: `${label}: assign profile "${RUNNER.profileName}"`,
      })
    }
  }

  return {
    steps,
    checks,
    policyChanges,
    portSteps,
    portChecks,
    portsHeld,
    notes: shape.notes,
  }
}

const failed = (checks: Check[]): Check[] => checks.filter((check) => !check.ok)

export type {
  Check,
  Plan,
  PolicyChange,
  PolicyContext,
  PortStep,
  RunnerObserved,
  Step,
}
export {
  buildPlan,
  desiredNetwork,
  desiredPolicies,
  diffPolicies,
  failed,
  managedProfileFields,
  sameEssence,
  zoneByKey,
}
