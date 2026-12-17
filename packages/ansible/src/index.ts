import { logger } from "@ha/logger"
import { throwIfError } from "@ha/shell-utils"
import { rmSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sh from "shelljs"

// Pinned so Ansible does not warn on every run that a later-installed Python
// could change the discovered interpreter. /usr/bin/python3 is the stable
// link on Debian and Ubuntu based hosts. A caller can still override it.
const defaultVars: Record<string, any> = {
  ansible_python_interpreter: "/usr/bin/python3",
}

const buildPlaybookCommand = (
  playbookPath: string,
  hosts: Array<string>,
  vars?: Record<string, any> | undefined,
  privateKeyPath?: string | undefined,
  secretVarsPath?: string | undefined,
): string =>
  `ansible-playbook --inventory "${hosts.join(
    ",",
  )}," --extra-vars '${JSON.stringify({ ...defaultVars, ...vars })}' ${secretVarsPath ? `--extra-vars '@${secretVarsPath}'` : ""} ${privateKeyPath ? `--private-key ${privateKeyPath}` : ""} ${playbookPath};`

const interruptSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const

/**
 * Runs `action` when a signal ends the process (Ctrl-C, a stopped task, a closed
 * terminal), which skips every `finally`. Returns the function that stops watching.
 */
const onInterrupt = (action: () => void): (() => void) => {
  const handlers = interruptSignals.map((signal) => {
    const handler = () => {
      action()
      stopWatching()
      // Listening replaced Node's default of ending on the signal. With another
      // listener the process already had its own way to end.
      if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal)
      }
    }
    return { signal, handler }
  })
  const stopWatching = () =>
    handlers.forEach(({ signal, handler }) => process.off(signal, handler))
  handlers.forEach(({ signal, handler }) => process.on(signal, handler))
  return stopWatching
}

/**
 * Writes variables that must never appear on a command line (passwords) to a
 * file only the current user can read, so `ansible-playbook` loads them with
 * `--extra-vars @file`. `ps` and the shell history then show the path, not the
 * values. The file lives in its own directory, which `cleanup` removes, and so does
 * a signal that ends the run before `cleanup`.
 */
const writeSecretVarsFile = async (
  secretVars: Record<string, any>,
): Promise<{ path: string; cleanup: () => Promise<void> }> => {
  // mkdtemp creates the directory with mode 0700.
  const directory = await mkdtemp(join(tmpdir(), "ansible-secrets-"))
  const remove = () => rmSync(directory, { recursive: true, force: true })
  const stopWatching = onInterrupt(remove)
  const path = join(directory, "secret-vars.json")
  await writeFile(path, JSON.stringify(secretVars), { mode: 0o600 })
  return {
    path,
    cleanup: async () => {
      remove()
      stopWatching()
    },
  }
}

const runPlaybook = async (
  playbookPath: string,
  hosts: Array<string>,
  vars?: Record<string, any> | undefined,
  privateKeyPath?: string | undefined,
  secretVars?: Record<string, any> | undefined,
): Promise<void> => {
  sh.env["ANSIBLE_HOST_KEY_CHECKING"] = "False"
  sh.env["OBJC_DISABLE_INITIALIZE_FORK_SAFETY"] = "YES"

  logger.info(`Running playbook ${playbookPath} on hosts ${hosts.join(",")}`)
  const secrets =
    secretVars && Object.keys(secretVars).length > 0
      ? await writeSecretVarsFile(secretVars)
      : undefined
  try {
    await throwIfError(
      sh.exec(
        buildPlaybookCommand(
          playbookPath,
          hosts,
          vars,
          privateKeyPath,
          secrets?.path,
        ),
        {
          async: true,
          silent: false,
        },
      ),
    )
  } finally {
    await secrets?.cleanup()
  }
}

export { buildPlaybookCommand, runPlaybook, writeSecretVarsFile }
