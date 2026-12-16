import fs from "fs/promises"
import path from "path"
import { vmId, vmName } from "./vm"

/**
 * The project's Terraform state may track the firstmate VM and nothing else.
 * Anything more (another VM, an LXC from copied code, a leftover from another
 * project) would be planned and could be destroyed by the next apply, so stop
 * before Terraform runs. `nx run firstmate-vm:clean/provision` removes a state
 * that does not belong here.
 */
const assertOwnState = async (
  provisionDir: string,
): Promise<{ holdsVm: boolean }> => {
  const raw = await fs
    .readFile(path.join(provisionDir, "terraform.tfstate"), "utf8")
    .catch(() => "")
  if (!raw.trim()) return { holdsVm: false }

  let state: any
  try {
    state = JSON.parse(raw)
  } catch {
    throw new Error(
      "src/provision/terraform.tfstate is not valid JSON. Run `nx run firstmate-vm:clean/provision` only if the VM does not exist yet.",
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
        `src/provision/terraform.tfstate tracks ${resource.type}.${resource.name}, which is not the ${vmName} VM (${vmId}). Run \`nx run firstmate-vm:clean/provision\` so Terraform does not touch it.`,
      )
    }
    holdsVm = holdsVm || instances.length > 0
  }
  return { holdsVm }
}

export { assertOwnState }
