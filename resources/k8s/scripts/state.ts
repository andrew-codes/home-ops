import * as terraform from "@ha/terraform"
import { VM_ADDRESS } from "./plan-check"

/**
 * Terraform plans to create the VM that is already running when its state is missing or
 * old, so `vm-plan` and `vm-apply` stop here and say what the state holds. It is read
 * through Terraform, so it is whatever backend the project is configured with.
 */
const assertVmState = async (
  provisionDir: string,
  dataDir: string,
  guestId: string,
): Promise<void> => {
  const raw = await terraform.statePull(provisionDir, dataDir)
  // Terraform prints nothing, and exits 0, when there is no state at all.
  const state = (raw.trim() ? JSON.parse(raw) : {}) as {
    resources?: Array<{
      type: string
      name: string
      instances?: Array<{ attributes?: { id?: string } }>
    }>
  }

  const tracked = (state.resources ?? []).flatMap((resource) =>
    (resource.instances ?? []).map((instance) => ({
      address: `${resource.type}.${resource.name}`,
      id: instance.attributes?.id,
    })),
  )
  if (
    tracked.some(({ address, id }) => address === VM_ADDRESS && id === guestId)
  ) {
    return
  }
  const holds =
    tracked.map(({ address, id }) => `${address} (${id})`).join(", ") ||
    "nothing"
  throw new Error(
    `The Terraform state does not hold the running VM ${guestId}: it holds ${holds}. Run this from the clone that ran provision, or copy its src/provision/terraform.tfstate here. Do not run provision or clean/provision to get past this. Nothing was changed.`,
  )
}

export { assertVmState }
