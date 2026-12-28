import { logger } from "@ha/logger"
import type { TerraformPlan } from "@ha/terraform"

/** Logs one line per resource change: the address and its actions. */
const logPlan = (plan: TerraformPlan): void => {
  const changes = plan.resource_changes ?? []
  if (changes.length === 0) {
    logger.info("Terraform plan: no resource changes")
    return
  }
  for (const { address, change } of changes) {
    logger.info(`Terraform plan: ${address} ${change.actions.join(",")}`)
  }
}

/** Addresses of resources the plan would delete or replace. */
const destructiveAddresses = (plan: TerraformPlan): string[] =>
  (plan.resource_changes ?? [])
    .filter(({ change }) => change.actions.includes("delete"))
    .map(({ address }) => address)

type Settings = Record<string, unknown> | null | undefined

/** What the error calls a cloud-init value, with the 1Password field it comes from. */
const valueNames: Record<string, string> = {
  ciuser: "admin username (firstmate-vm/username)",
  nameserver: "nameserver (proxmox/nameserver)",
  searchdomain: "search domain (never set by this project)",
  "ipconfig0 ip": "address (firstmate-vm/ip)",
  "ipconfig0 gw": "gateway (unifi/ip)",
}

/**
 * The cloud-init values of a VM by name. `ipconfig0` reads `ip=<address>,gw=<gateway>`
 * and comes from two 1Password fields, so each part is a value of its own.
 *
 * These are the settings the provider (Telmate 3.0.2-rc10, `cloudinit.NeedsReboot`)
 * refuses to change without a restart. `sshkeys` is not one of them: it sends that one.
 * Three others it refuses cannot come up here: a new `cicustom` plans a replacement, and
 * provision.tf sets neither `cipassword` nor `ciupgrade`.
 */
const cloudInitValues = (settings: Settings): Map<string, string> => {
  const values = new Map<string, string>()
  for (const [setting, value] of Object.entries(settings ?? {})) {
    if (typeof value !== "string" || value === "") continue
    if (/^(ciuser|nameserver|searchdomain)$/.test(setting)) {
      values.set(setting, value)
    } else if (/^ipconfig\d+$/.test(setting)) {
      for (const part of value.split(",")) {
        const [name, ...rest] = part.split("=")
        values.set(`${setting} ${name}`, rest.join("="))
      }
    }
  }
  return values
}

/** One line per cloud-init value the plan would change on the VM that exists. */
const cloudInitChanges = (plan: TerraformPlan): string[] =>
  (plan.resource_changes ?? [])
    .filter(({ change }) => change.actions.includes("update"))
    .flatMap(({ change }) => {
      const current = cloudInitValues(change.before)
      const planned = cloudInitValues(change.after)
      return [...new Set([...current.keys(), ...planned.keys()])]
        .filter((name) => current.get(name) !== planned.get(name))
        .map(
          (name) =>
            `${valueNames[name] ?? name}: the VM has ${current.get(name) ?? "none"}, provision would set ${planned.get(name) ?? "none"}`,
        )
    })

/** The first block of a nested block list, as `terraform show -json` prints one. */
const block = (parent: unknown, name: string): Settings => {
  const list = (parent as Settings)?.[name]
  return Array.isArray(list) ? list[0] : undefined
}

/** The storage of the EFI disk in a plan's `efidisk` block, a list of at most one. */
const efiDiskStorage = (settings: Settings): string | undefined => {
  const storage = block(settings, "efidisk")?.storage
  return typeof storage === "string" && storage !== "" ? storage : undefined
}

/**
 * One line per EFI disk the plan would move to another storage on a VM that is not stopped.
 *
 * The provider (Telmate 3.0.2-rc10, proxmox-api-go's `updateNoCheck`) moves an EFI disk only
 * on a stopped VM. On a running one it would have to shut the VM down, which
 * `automatic_reboot` off forbids, so it returns before it writes the VM's settings, after it
 * can already have resized or moved a data disk. On a stopped VM it moves the disk and starts
 * the VM. provision.tf sets no power state, so the refresh before the plan writes the VM's
 * own to `vm_state`: anything but "stopped" counts as running.
 */
const efiDiskMoves = (plan: TerraformPlan): string[] =>
  (plan.resource_changes ?? [])
    .filter(({ change }) => change.actions.includes("update"))
    .filter(({ change }) => change.before?.vm_state !== "stopped")
    .flatMap(({ change }) => {
      const current = efiDiskStorage(change.before)
      const planned = efiDiskStorage(change.after)
      return current && planned && current !== planned
        ? [
            `EFI disk: the VM has it on ${current}, provision would move it to ${planned}`,
          ]
        : []
    })

/**
 * Why provision refuses the plan, and what to do about it, or `undefined` when it does not.
 * provision.tf turns `automatic_reboot` off, so the provider drops an update that changes a
 * cloud-init value, with every other change in it. An update that moves the EFI disk of a
 * running VM loses the VM's settings changes the same way, though the provider can already
 * have resized or moved a data disk. Either apply still succeeds, with a warning that
 * packages/terraform does not print, so the plan is the only place to see it, and refusing
 * it before the apply is what keeps the run from sending anything. The provider can drop an
 * update for other reasons too, which this does not look for.
 */
const droppedPlanReason = (plan: TerraformPlan): string | undefined => {
  const lines: string[] = []
  const cloudInit = cloudInitChanges(plan)
  if (cloudInit.length > 0) {
    lines.push(
      "These cloud-init values differ on the VM, and Terraform cannot change them without restarting it:",
      ...cloudInit.map((change) => `  - ${change}`),
      "If the VM is right, correct the 1Password field. If 1Password is right, change the VM by hand.",
    )
  }
  const efiDisk = efiDiskMoves(plan)
  if (efiDisk.length > 0) {
    lines.push(
      "The VM's EFI disk is on another storage, and Terraform cannot move it while the VM runs:",
      ...efiDisk.map((move) => `  - ${move}`),
      "Move it back by hand.",
    )
  }
  if (lines.length === 0) return undefined
  return [
    ...lines,
    `See "Resizing, rebuilding, removing" in resources/firstmate-vm/README.md. Then run provision again.`,
  ].join("\n")
}

const gibPerUnit: Record<string, number> = {
  K: 1 / 1024 ** 2,
  M: 1 / 1024,
  G: 1,
  T: 1024,
}

/** The system disk's size in GiB. The provider writes it with the largest unit that fits: 500G, 1T. */
const systemDiskGiB = (settings: Settings): number | undefined => {
  const scsi = block(block(settings, "disks"), "scsi")
  const size = block(block(scsi, "scsi0"), "disk")?.size
  const [, amount, unit] = /^(\d+)([KMGT])$/.exec(String(size)) ?? []
  return unit ? Number(amount) * gibPerUnit[unit] : undefined
}

/**
 * What to say when the VM that exists has a system disk of another size than `declaredGiB`.
 * provision.tf ignores that difference, so the plan does not list it as a change.
 */
const diskSizeNote = (
  plan: TerraformPlan,
  declaredGiB: number,
): string | undefined => {
  const [actual] = (plan.resource_changes ?? [])
    .map(({ change }) => systemDiskGiB(change.before))
    .filter((size) => size !== undefined)
  if (actual === undefined || actual === declaredGiB) return undefined
  const sizes = `The VM's system disk is ${actual} GiB and this project declares ${declaredGiB} GiB. provision leaves the disk of a VM that exists as it is.`
  return actual < declaredGiB
    ? `${sizes} \`yarn nx run firstmate-vm:resize-disk\` grows it.`
    : `${sizes} Nothing here makes a disk smaller: correct diskGiB in resources/firstmate-vm/scripts/vm.ts.`
}

export { destructiveAddresses, diskSizeNote, droppedPlanReason, logPlan }
