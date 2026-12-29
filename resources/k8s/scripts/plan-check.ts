import type { TerraformPlan } from "@ha/terraform"
import fs from "node:fs"
import path from "node:path"
import { parse } from "yaml"

const storageVars = parse(
  fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "src",
      "deployment",
      "vars",
      "storage-network.yml",
    ),
    "utf8",
  ),
) as { storage_nic_mac: string }

/** The VM resource in provision.tf. */
const VM_ADDRESS = "proxmox_vm_qemu.k8s-main-node"
/** The storage NIC in provision.tf: its Terraform network id and bridge, and the MAC from vars/storage-network.yml. */
const STORAGE_NIC = {
  id: 1,
  bridge: "vmbr1",
  macaddr: storageVars.storage_nic_mac.toLowerCase(),
}

type Nic = {
  id?: unknown
  bridge?: unknown
  model?: unknown
  macaddr?: unknown
}

type Verdict = {
  ok: boolean
  /** False when there is nothing for `vm-apply` to send to Proxmox. */
  changesVm: boolean
  summary: string[]
  problems: string[]
}

const nics = (value: unknown): Nic[] => (Array.isArray(value) ? value : [])

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

/**
 * Decides whether a Terraform plan is the storage NIC and nothing else.
 *
 * `provision` also resets kubeadm, so the live VM is changed with `vm-apply` only, and only
 * for a plan that adds the second NIC to the VM in place. Anything else is refused and
 * listed: a destroy or replace of the VM (which would take the cluster with it), any other
 * attribute that changes, a changed or removed first NIC, or any other resource.
 */
const checkPlan = (plan: TerraformPlan): Verdict => {
  const problems: string[] = []
  const summary: string[] = []
  let changesVm = false
  const changes = plan.resource_changes ?? []

  for (const { address, change } of changes) {
    const actions = change.actions.join("+")
    if (actions === "no-op" || actions === "read") continue
    if (address !== VM_ADDRESS) {
      summary.push(`${address}: ${actions}`)
      changesVm = true
      problems.push(`${address} would change (${actions}); only the VM may.`)
      continue
    }
    if (actions !== "update") {
      summary.push(`${address}: ${actions}`)
      changesVm = true
      problems.push(
        `${address} would be ${actions}. That takes the VM and the cluster with it. Refusing.`,
      )
      continue
    }

    const before = change.before ?? {}
    const after = change.after ?? {}
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    // automatic_reboot is the provider's own setting and is never sent to Proxmox. A state
    // written before it was turned off still says true, so turning it off is no change to
    // the VM. Turning it on is refused like any other attribute.
    const changed = keys.filter(
      (key) =>
        !same(before[key], after[key]) &&
        !(key === "automatic_reboot" && after[key] === false),
    )
    if (changed.length === 0) continue
    summary.push(`${address}: ${actions}`)
    changesVm = true
    const others = changed.filter((key) => key !== "network")
    if (others.length > 0) {
      problems.push(
        `${address} would also change: ${others.join(", ")}. Only the network may.`,
      )
    }

    const beforeNics = nics(before.network)
    const afterNics = nics(after.network)
    const added = afterNics.filter(
      (nic) => !beforeNics.some((old) => old.id === nic.id),
    )
    const removed = beforeNics.filter(
      (old) => !afterNics.some((nic) => nic.id === old.id),
    )
    const kept = afterNics.filter((nic) =>
      beforeNics.some((old) => old.id === nic.id),
    )

    if (removed.length > 0) {
      problems.push(
        `${address} would remove network ${removed.map((n) => n.id).join(", ")}.`,
      )
    }
    for (const nic of kept) {
      const old = beforeNics.find((o) => o.id === nic.id)
      if (old && (old.bridge !== nic.bridge || old.model !== nic.model)) {
        problems.push(
          `${address} would change network ${String(nic.id)} (bridge ${String(old.bridge)} to ${String(nic.bridge)}).`,
        )
      }
    }
    if (
      added.length !== 1 ||
      added[0].id !== STORAGE_NIC.id ||
      added[0].bridge !== STORAGE_NIC.bridge ||
      String(added[0].macaddr).toLowerCase() !== STORAGE_NIC.macaddr
    ) {
      problems.push(
        `${address} must add exactly one NIC: id ${STORAGE_NIC.id} on ${STORAGE_NIC.bridge} with MAC ${STORAGE_NIC.macaddr}. The plan adds ${added.length === 0 ? "none" : JSON.stringify(added)}.`,
      )
    } else {
      summary.push(
        `  adds network ${STORAGE_NIC.id} on ${STORAGE_NIC.bridge} (${STORAGE_NIC.macaddr})`,
      )
    }
  }

  if (summary.length === 0) {
    summary.push("Nothing to change: the VM already has the storage NIC.")
  }
  return { ok: problems.length === 0, changesVm, summary, problems }
}

/**
 * What a plan would change, by name alone, empty only when it changes nothing. Terraform's own
 * verdict (`applyable`) decides: a move, an import or an output changes something without a
 * resource action. A plan without the VM says nothing about it.
 */
const plannedChanges = (plan: TerraformPlan): string[] => {
  const changes = plan.resource_changes ?? []
  const acts = (actions: string[]) => actions.join("+") !== "no-op"
  const planned =
    plan.applyable === false
      ? []
      : [
          ...changes
            .filter(
              ({ change, previous_address }) =>
                acts(change.actions) || previous_address || change.importing,
            )
            .map(({ address, change, previous_address }) => {
              const { before, after } = change
              const keys = Object.keys({ ...before, ...after }).filter(
                (key) => !same(before?.[key], after?.[key]),
              )
              const moved = previous_address
                ? `, moved from ${previous_address}`
                : ""
              const imported = change.importing ? ", imported" : ""
              return `${address}: ${change.actions.join("+")}${moved}${imported} (${keys.join(", ")})`
            }),
          ...Object.entries(plan.output_changes ?? {})
            .filter(([, { actions }]) => acts(actions))
            .map(
              ([name, { actions }]) => `output ${name}: ${actions.join("+")}`,
            ),
        ]
  if (plan.applyable !== false && planned.length === 0) {
    planned.push("Terraform does not say the plan changes nothing.")
  }
  if (!changes.some(({ address }) => address === VM_ADDRESS)) {
    planned.push(`${VM_ADDRESS} is not in the plan.`)
  }
  return planned
}

/**
 * True when the plan changes the VM's CPU type on the running VM. The provider would send it to
 * Proxmox, where it waits for a restart that is not picked: the restart is move-node's restart
 * mode, which the captain times. `provision` refuses such a plan. A create has no running VM to
 * change, so it is not a CPU change.
 */
const cpuTypeChanges = (plan: TerraformPlan): boolean => {
  const vm = (plan.resource_changes ?? []).find(
    ({ address }) => address === VM_ADDRESS,
  )
  if (!vm || vm.change.actions.join("+") !== "update") return false
  const cpuType = (value: unknown) =>
    (value as { cpu?: { type?: unknown }[] } | null)?.cpu?.[0]?.type
  return cpuType(vm.change.before) !== cpuType(vm.change.after)
}

export { checkPlan, cpuTypeChanges, plannedChanges, STORAGE_NIC, VM_ADDRESS }
export type { Verdict }
