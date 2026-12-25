import { runPlaybook } from "@ha/ansible"
import path from "path"
import { resetDir } from "./paths"

/** Stops the node's reset service, after any running job, so nothing else works on the VM. */
const holdReset = async (nodeHost: string): Promise<void> => {
  await runPlaybook(path.join(resetDir, "hold.yml"), [nodeHost])
}

/** Lets the service run again, from a rollback to the newest clean snapshot. */
const releaseReset = async (nodeHost: string): Promise<void> => {
  await runPlaybook(path.join(resetDir, "release.yml"), [nodeHost])
}

/**
 * Runs `work` with the reset service held, and releases it however the work ends, unless
 * `keepHeld` then answers that no job may follow.
 */
const whileResetIsHeld = async <T>(
  nodeHost: string,
  work: () => Promise<T>,
  keepHeld: () => boolean = () => false,
): Promise<T> => {
  await holdReset(nodeHost)
  try {
    return await work()
  } finally {
    if (!keepHeld()) await releaseReset(nodeHost)
  }
}

export { holdReset, releaseReset, whileResetIsHeld }
