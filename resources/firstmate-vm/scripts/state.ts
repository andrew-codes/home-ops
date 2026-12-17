import * as terraform from "@ha/terraform"
import { vmId, vmName } from "./vm"

/**
 * The project's Terraform state may track the firstmate VM and nothing else.
 * Anything more (another VM, an LXC from copied code, a leftover from another
 * project) would be planned and could be destroyed by the next apply, so stop
 * before Terraform runs. The state is read through Terraform, so it is what the
 * shared bucket holds under this project's key; it is not a file in this clone.
 */
const assertOwnState = async (
  provisionDir: string,
  dataDir: string,
): Promise<{ holdsVm: boolean }> => {
  // A key with no state prints nothing on older Terraform and a state with no
  // resources on 1.15.3.
  const raw = await terraform.statePull(provisionDir, dataDir)
  if (!raw.trim()) return { holdsVm: false }

  let state: any
  try {
    state = JSON.parse(raw)
  } catch {
    throw new Error(
      "`terraform state pull` did not print JSON for the firstmate-vm state. Nothing was changed.",
    )
  }

  let holdsVm = false
  for (const resource of state.resources ?? []) {
    const instances: any[] = resource.instances ?? []
    const own =
      resource.mode === "managed" &&
      resource.type === "proxmox_vm_qemu" &&
      instances.every(
        (instance) =>
          String(instance.attributes?.vmid) === vmId &&
          instance.attributes?.name === vmName,
      )
    if (!own) {
      throw new Error(
        `The firstmate-vm state tracks ${resource.type}.${resource.name}, which is not the ${vmName} VM (${vmId}). Nothing was changed. Do not apply this state: ask who wrote it to the firstmate-vm key of the Terraform state bucket.`,
      )
    }
    holdsVm = holdsVm || instances.length > 0
  }
  return { holdsVm }
}

export { assertOwnState }
