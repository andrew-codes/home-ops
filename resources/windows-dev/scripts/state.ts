import * as terraform from "@ha/terraform"
import { nodeName, vmId } from "./vm"

const VM_ADDRESS = "proxmox_vm_qemu.windows_dev"

/**
 * Whether the shared Terraform state holds the windows-dev VM. Terraform gives no error
 * for an empty or wrong place for the state: it only plans to create the VM, which
 * fails on the guest id after the prepare play has written to the host.
 */
const stateHoldsVm = async (
  provisionDir: string,
  dataDir: string,
): Promise<boolean> => {
  const raw = await terraform.statePull(provisionDir, dataDir)
  const state = (raw.trim() ? JSON.parse(raw) : {}) as {
    resources?: Array<{
      type: string
      name: string
      instances?: Array<{ attributes?: { id?: string } }>
    }>
  }
  return (state.resources ?? []).some(
    (resource) =>
      `${resource.type}.${resource.name}` === VM_ADDRESS &&
      (resource.instances ?? []).some(
        (instance) => instance.attributes?.id === `${nodeName}/qemu/${vmId}`,
      ),
  )
}

export { stateHoldsVm }
