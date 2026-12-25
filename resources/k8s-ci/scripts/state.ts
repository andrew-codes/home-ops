import * as terraform from "@ha/terraform"
import { vmId, vmName } from "./vm"

/** The one VM a CI project's Terraform state may hold, and the name of that project. */
type OwnVm = { project: string; vmId: string; vmName: string }

/**
 * A project's Terraform state may track its own VM and nothing else: an apply or a
 * destroy of anything more would reach another guest. The state is read through
 * Terraform, so it is what the shared bucket holds under this project's key.
 * resources/windows-ci guards its VM with the same two checks.
 */
const readOwnState = async (
  provisionDir: string,
  dataDir: string,
  { project, vmId, vmName }: OwnVm,
): Promise<{
  holdsVm: boolean
  attributes: Record<string, unknown> | undefined
}> => {
  // A key with no state prints nothing on older Terraform and a state with no
  // resources on newer ones.
  const raw = await terraform.statePull(provisionDir, dataDir)
  if (!raw.trim()) return { holdsVm: false, attributes: undefined }

  let state: any
  try {
    state = JSON.parse(raw)
  } catch {
    throw new Error(
      `\`terraform state pull\` did not print JSON for the ${project} state. Nothing was changed.`,
    )
  }

  let attributes: Record<string, unknown> | undefined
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
        `The ${project} state tracks ${resource.type}.${resource.name}, which is not the ${vmName} VM (${vmId}). Nothing was changed. Do not apply this state: ask who wrote it to the ${project} key of the Terraform state bucket.`,
      )
    }
    attributes ??= instances[0]?.attributes
  }
  return { holdsVm: attributes !== undefined, attributes }
}

/** Throws unless the destroy plan deletes nothing but the VM at `address`. */
const assertPlanDestroysOnly = (
  plan: terraform.TerraformPlan,
  address: string,
  { vmId, vmName }: OwnVm,
): void => {
  // The plan refreshes each resource, so `before` is what Proxmox holds under
  // the id now, which may no longer be what the state was read with.
  const others = (plan.resource_changes ?? []).filter(
    (entry) =>
      !entry.change.actions.every((action) => action === "no-op") &&
      !(
        entry.address === address &&
        entry.change.actions.join() === "delete" &&
        String(entry.change.before?.vmid) === vmId &&
        entry.change.before?.name === vmName
      ),
  )
  if (others.length > 0) {
    throw new Error(
      `The destroy plan reaches more than the ${vmName} VM (${vmId}): ${others.map((entry) => entry.address).join(", ")}. Nothing was destroyed.`,
    )
  }
}

const assertOwnState = (provisionDir: string, dataDir: string) =>
  readOwnState(provisionDir, dataDir, ownVm)

const ownVm: OwnVm = { project: "k8s-ci", vmId, vmName }

export { assertOwnState, assertPlanDestroysOnly, ownVm, readOwnState }
export type { OwnVm }
