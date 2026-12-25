import { runPlaybook } from "@ha/ansible"
import path from "path"
import { resetDir } from "./paths"

/** Stops the node's reset service, after any running job, so nothing else works on the VM. */
const holdReset = async (nodeHost: string): Promise<void> => {
  await runPlaybook(path.join(resetDir, "hold.yml"), [nodeHost])
}

const tellReset = async (
  nodeHost: string,
  command: "keep" | "resume" | "release",
): Promise<void> => {
  await runPlaybook(path.join(resetDir, "command.yml"), [nodeHost], {
    reset_command: command,
  })
}

/** Holds the service until `releaseReset`, whatever other runs hold and resume it meanwhile. */
const keepReset = (nodeHost: string): Promise<void> =>
  tellReset(nodeHost, "keep")

/**
 * Ends every hold, also one `keepReset` made. The service starts with a rollback to the
 * newest clean snapshot.
 */
const releaseReset = (nodeHost: string): Promise<void> =>
  tellReset(nodeHost, "release")

/**
 * Runs `work` with the reset service held, and resumes it however the work ends, unless
 * `keepHeld` then answers that no job may follow. A `keepReset` hold outlasts the resume.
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
    if (!keepHeld()) await tellReset(nodeHost, "resume")
  }
}

export { holdReset, keepReset, releaseReset, whileResetIsHeld }
