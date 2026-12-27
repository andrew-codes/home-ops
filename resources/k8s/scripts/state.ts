import * as terraform from "@ha/terraform"
import { VM_ADDRESS } from "./plan-check"

type Tracked = { address: string; id: string | undefined }

/** What a `terraform state pull` print says the state tracks. */
const trackedBy = (raw: string): Tracked[] => {
  const state = (raw.trim() ? JSON.parse(raw) : {}) as {
    resources?: Array<{
      type: string
      name: string
      instances?: Array<{ attributes?: { id?: string } }>
    }>
  }
  return (state.resources ?? []).flatMap((resource) =>
    (resource.instances ?? []).map((instance) => ({
      address: `${resource.type}.${resource.name}`,
      id: instance.attributes?.id,
    })),
  )
}

// The node part of the state's ID is the node the VM was created on: the provider keeps it
// after a move (it reads the VM by its ID), so the VM is matched by its type and guest ID.
const holdsVm = (raw: string, guestId: string): boolean => {
  const vmid = guestId.split("/").pop()
  return trackedBy(raw).some(({ address, id }) => {
    const parts = id?.split("/") ?? []
    return (
      address === VM_ADDRESS &&
      parts.length === 3 &&
      parts[1] === "qemu" &&
      parts[2] === vmid
    )
  })
}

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
  if (holdsVm(raw, guestId)) {
    return
  }
  const held =
    trackedBy(raw)
      .map(({ address, id }) => `${address} (${id})`)
      .join(", ") || "nothing"
  throw new Error(
    `The Terraform state does not hold the running VM ${guestId}: it holds ${held}. It reads the state from the shared Terraform state bucket (key k8s), so a clone is not the cause. Do not run provision or clean/provision to get past this. Nothing was changed.`,
  )
}

export { assertVmState, holdsVm }
