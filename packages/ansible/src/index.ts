import { logger } from "@ha/logger"
import { throwIfError } from "@ha/shell-utils"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sh from "shelljs"

// Pinned so Ansible does not warn on every run that a later-installed Python
// could change the discovered interpreter. /usr/bin/python3 is the stable
// link on Debian and Ubuntu based hosts. A caller can still override it.
const defaultVars: Record<string, any> = {
  ansible_python_interpreter: "/usr/bin/python3",
}

// The variables sit inside single quotes for the shell, so a quote in a value (an
// SSH key comment such as "Andrew's laptop") must close, escape and reopen them.
const shellSingleQuoted = (value: string): string =>
  `'${value.replace(/'/g, `'\\''`)}'`

const buildPlaybookCommand = (
  playbookPath: string,
  hosts: Array<string>,
  vars?: Record<string, any> | undefined,
  privateKeyPath?: string | undefined,
  secretVarsPath?: string | undefined,
): string =>
  `ansible-playbook --inventory "${hosts.join(
    ",",
  )}," --extra-vars ${shellSingleQuoted(JSON.stringify({ ...defaultVars, ...vars }))} ${secretVarsPath ? `--extra-vars '@${secretVarsPath}'` : ""} ${privateKeyPath ? `--private-key ${privateKeyPath}` : ""} ${playbookPath};`

/**
 * Writes variables that must never appear on a command line (passwords) to a
 * file only the current user can read, so `ansible-playbook` loads them with
 * `--extra-vars @file`. `ps` and the shell history then show the path, not the
 * values. The file lives in its own directory, which `cleanup` removes.
 */
const writeSecretVarsFile = async (
  secretVars: Record<string, any>,
): Promise<{ path: string; cleanup: () => Promise<void> }> => {
  // mkdtemp creates the directory with mode 0700.
  const directory = await mkdtemp(join(tmpdir(), "ansible-secrets-"))
  const path = join(directory, "secret-vars.json")
  await writeFile(path, JSON.stringify(secretVars), { mode: 0o600 })
  return {
    path,
    cleanup: () => rm(directory, { recursive: true, force: true }),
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
