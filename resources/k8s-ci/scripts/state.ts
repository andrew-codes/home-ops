import * as terraform from "@ha/terraform"
import { vmId, vmName } from "./vm"

/**
 * The project's Terraform state may track the CI VM and nothing else: an apply or a
 * destroy of anything more would reach another guest. The state is read through
 * Terraform, so it is what the shared bucket holds under this project's key.
 */
const assertOwnState = async (
  provisionDir: string,
  dataDir: string,
): Promise<{ holdsVm: boolean }> => {
  // A key with no state prints nothing on older Terraform and a state with no
  // resources on newer ones.
  const raw = await terraform.statePull(provisionDir, dataDir)
  if (!raw.trim()) return { holdsVm: false }

  let state: any
  try {
    state = JSON.parse(raw)
  } catch {
    throw new Error(
      "`terraform state pull` did not print JSON for the k8s-ci state. Nothing was changed.",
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
        `The k8s-ci state tracks ${resource.type}.${resource.name}, which is not the ${vmName} VM (${vmId}). Nothing was changed. Do not apply this state: ask who wrote it to the k8s-ci key of the Terraform state bucket.`,
      )
    }
    holdsVm = holdsVm || instances.length > 0
  }
  return { holdsVm }
}

export { assertOwnState }
