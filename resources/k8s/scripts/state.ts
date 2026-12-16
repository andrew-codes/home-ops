import fs from "fs/promises"
import path from "path"
import { VM_ADDRESS } from "./plan-check"

// Where the VM's state file is, for every script that reads it.
const STATE_FILE = "terraform.tfstate"
const STATE_LABEL = `src/provision/${STATE_FILE}`
const statePath = (provisionDir: string): string =>
  path.join(provisionDir, STATE_FILE)

/**
 * There is no remote backend: each clone has its own state file, or none. With a
 * missing or old one Terraform plans to create the VM that is already running, so
 * `vm-plan` and `vm-apply` stop here and say which file is wrong.
 */
const assertVmState = async (
  provisionDir: string,
  guestId: string,
): Promise<void> => {
  const stop = (problem: string): never => {
    throw new Error(
      `${STATE_LABEL} ${problem}, so it is not the state of the running VM ${guestId}. Run this from the clone that holds that state, or copy its ${STATE_FILE} here. Do not run provision or clean/provision to get past this. Nothing was changed.`,
    )
  }

  const raw = await fs
    .readFile(statePath(provisionDir), "utf8")
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return stop("does not exist")
      throw error
    })
  if (!raw.trim()) stop("is empty")

  let state: {
    resources?: Array<{
      type: string
      name: string
      instances?: Array<{ attributes?: { id?: string } }>
    }>
  }
  try {
    state = JSON.parse(raw)
  } catch {
    return stop("is not valid JSON")
  }

  const tracked = (state.resources ?? []).flatMap((resource) =>
    (resource.instances ?? []).map((instance) => ({
      address: `${resource.type}.${resource.name}`,
      id: instance.attributes?.id,
    })),
  )
  if (
    !tracked.some(({ address, id }) => address === VM_ADDRESS && id === guestId)
  ) {
    stop(
      tracked.length === 0
        ? "tracks nothing"
        : `tracks ${tracked.map(({ address, id }) => `${address} (${id})`).join(", ")}`,
    )
  }
}

export { assertVmState, STATE_LABEL, statePath }
