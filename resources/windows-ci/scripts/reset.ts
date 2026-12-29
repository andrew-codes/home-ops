import { runPlaybook, type PlaybookOptions } from "@ha/ansible"
import type { MachineHost } from "@ha/ssh-public-keys"
import path from "path"
import { resetDir } from "./paths"

/** Stops the node's reset service, after any running job, so nothing else works on the VM. */
const holdReset = async (
  nodeHost: MachineHost,
  options?: PlaybookOptions,
): Promise<void> => {
  await runPlaybook(
    path.join(resetDir, "hold.yml"),
    [nodeHost],
    undefined,
    undefined,
    undefined,
    options,
  )
}

const tellReset = async (
  nodeHost: MachineHost,
  command: "keep" | "resume" | "release",
  options?: PlaybookOptions,
): Promise<void> => {
  await runPlaybook(
    path.join(resetDir, "command.yml"),
    [nodeHost],
    { reset_command: command },
    undefined,
    undefined,
    options,
  )
}

/** Holds the service until `releaseReset`, whatever other runs hold and resume it meanwhile. */
const keepReset = (
  nodeHost: MachineHost,
  options?: PlaybookOptions,
): Promise<void> => tellReset(nodeHost, "keep", options)

/**
 * Ends every hold, also one `keepReset` made. The service starts with a rollback to the
 * newest clean snapshot.
 */
const releaseReset = (
  nodeHost: MachineHost,
  options?: PlaybookOptions,
): Promise<void> => tellReset(nodeHost, "release", options)

/**
 * Runs `work` with the reset service held, and resumes it however the work ends, unless
 * `keepHeld` then answers that no job may follow. A `keepReset` hold outlasts the resume.
 */
const whileResetIsHeld = async <T>(
  nodeHost: MachineHost,
  work: () => Promise<T>,
  keepHeld: () => boolean = () => false,
  options?: PlaybookOptions,
): Promise<T> => {
  await holdReset(nodeHost, options)
  try {
    return await work()
  } finally {
    if (!keepHeld()) await tellReset(nodeHost, "resume", options)
  }
}

export { holdReset, keepReset, releaseReset, whileResetIsHeld }
