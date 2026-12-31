import { logger } from "@ha/logger"
import { throwIfError } from "@ha/shell-utils"
import { withHostKeyPin } from "@ha/ssh-public-keys"
import type { MachineHost } from "@ha/ssh-public-keys"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import path from "node:path"
import type { Readable } from "node:stream"
import { text } from "node:stream/consumers"
import { setTimeout as sleep } from "node:timers/promises"
import sh from "shelljs"
import { parse } from "yaml"

// Pinned so Ansible does not warn on every run that a later-installed Python
// could change the discovered interpreter. /usr/bin/python3 is the stable
// link on Debian and Ubuntu based hosts. A caller can still override it.
const defaultVars: Record<string, any> = {
  ansible_python_interpreter: "/usr/bin/python3",
}

/**
 * The environment variable that hands the secret variables, as JSON, to
 * ansible-playbook. Only ansible-playbook and the programs it starts hold it, and
 * only while they run, so runPlaybook writes no file with the values, and a run
 * ended by kill -9 or a power cut leaves none of its own. Ansible itself still
 * writes a task's values to its temporary files while the task runs, unless the
 * task is pipelined (ansible_pipelining), and copy and template tasks always do:
 * write a secret file with this package's secret_file module (library/), pipelined,
 * which a playbook finds through a `library` link beside it.
 */
const secretVarsVariable = "HA_ANSIBLE_SECRET_VARS"

// Ansible's rule for a variable name. A secret's name is also written into a
// template, so the rule keeps quotes and braces out of it.
const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Extra vars that read each secret from `secretVarsVariable` when a task uses
 * it. Ansible treats what a lookup returns as data, never as a template, so a
 * value holding `{{` arrives as written.
 */
const secretVarReferences = (
  names: ReadonlyArray<string>,
): Record<string, string> =>
  Object.fromEntries(
    names.map((name) => {
      if (!variableName.test(name)) {
        throw new Error(
          `The secret variable name "${name}" is not a valid Ansible variable name.`,
        )
      }
      return [
        name,
        `{{ (lookup("ansible.builtin.env", "${secretVarsVariable}") | from_json)["${name}"] }}`,
      ]
    }),
  )

const isUnsafeText = (value: unknown): value is { __ansible_unsafe: string } =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === 1 &&
  typeof (value as { __ansible_unsafe?: unknown }).__ansible_unsafe === "string"

/**
 * The secret variables as JSON, with each `{ __ansible_unsafe: text }` (see
 * @ha/ssh-public-keys) as its plain text: Ansible's from_json refuses that form,
 * and the lookup already keeps every value from being read as a template.
 * JSON leaves out a value that is undefined, so an optional secret left
 * undefined stays undefined in the play.
 */
const secretVarsJson = (secretVars: Record<string, any>): string =>
  JSON.stringify(secretVars, (_key, value) =>
    isUnsafeText(value) ? value.__ansible_unsafe : value,
  )

const shellPath = (value: string): string =>
  /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`

const buildPlaybookCommand = (
  playbookPath: string,
  hosts: Array<string>,
  vars?: Record<string, any> | undefined,
  privateKeyPath?: string | undefined,
  secretVarNames?: ReadonlyArray<string> | undefined,
): string =>
  `ansible-playbook --inventory "${hosts.join(
    ",",
  )}," --extra-vars '${JSON.stringify({ ...defaultVars, ...vars, ...secretVarReferences(secretVarNames ?? []) })}' ${privateKeyPath ? `--private-key ${shellPath(privateKeyPath)}` : ""} ${shellPath(playbookPath)};`

// ansible-playbook ends its workers and closes its connections on SIGINT, which takes about two seconds. nx
// gives a task it stops five seconds in all before it kills it, and what the caller does after the play has
// to begin within them.
const interruptGraceMs = 3_000

/** Says whether the group was there to take the signal; 0 only asks. */
const signalGroup = (group: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(-group, signal)
    return true
  } catch {
    return false
  }
}

/** Interrupts the process group and settles once it is gone, by a kill when the interrupt does not end it. */
const endGroup = async (group: number): Promise<void> => {
  if (!signalGroup(group, "SIGINT")) return
  const deadline = Date.now() + interruptGraceMs
  while (signalGroup(group, 0) && Date.now() < deadline) await sleep(100)
  while (signalGroup(group, "SIGKILL")) await sleep(100)
}

/**
 * Runs the command until it ends or `signal` aborts, and settles only once ansible-playbook and every
 * program it started are gone, so what the caller does next never races a play that still runs. The
 * command leads a process group of its own: the terminal's Ctrl-C then reaches it only through
 * `signal`, and one kill reaches the workers too. `exec` makes that group's leader ansible-playbook
 * itself; a shell in between would end at once and leave the play running.
 */
const runInterruptible = async (
  command: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> => {
  signal.throwIfAborted()
  const child = spawn("/bin/sh", ["-c", `exec ${command}`], {
    detached: true,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  })
  const ended = once(child, "close") as Promise<[number | null, string | null]>
  let interrupted: Promise<void> | undefined
  const onAbort = () => {
    if (child.pid !== undefined) interrupted = endGroup(child.pid)
  }
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    const [code, endedBy] = await ended
    await interrupted
    signal.throwIfAborted()
    if (code !== 0) {
      throw new Error(
        `ansible-playbook ended with ${endedBy ?? `status ${code}`}`,
      )
    }
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

/**
 * Runs the command to its end, whatever happens to this process or to the terminal. When nx is interrupted
 * it stops every program it finds below its task and kills what is left after five seconds, so a process
 * group of its own does not protect a play. Here the shell between ends at once, and the play it leaves
 * behind is below nothing nx looks at. Two things would still end it: ansible-playbook stops when nobody
 * reads its output any more, so a second `cat` takes over from one whose terminal is gone; and a signal
 * can meet the shell before it has let go, which leaves no status and is why the command then runs again.
 */
const runUninterruptible = async (
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<void> => {
  let status = ""
  for (let attempt = 0; attempt < 3 && status === ""; attempt++) {
    const shell = spawn(
      "/bin/sh",
      [
        "-c",
        `{ { { ${command} } 3>&-; echo $? >&3; } 2>&1 | { cat; cat >/dev/null; } 3>&-; } &`,
      ],
      { detached: true, env, stdio: ["ignore", "inherit", "inherit", "pipe"] },
    )
    const [said] = await Promise.all([
      text(shell.stdio[3] as Readable),
      once(shell, "exit"),
    ])
    status = said.trim()
  }
  if (status !== "0") {
    throw new Error(
      `ansible-playbook ended with ${status === "" ? "no status" : `status ${status}`}`,
    )
  }
}

/** What Ansible gives ssh when a caller names nothing of its own. */
const defaultSshArgs = "-C -o ControlMaster=auto -o ControlPersist=60s"

/**
 * The hosts of plays that need no saved key from their caller: the plays that sign in to a CI
 * machine (resources/k8s-ci, resources/windows-ci), whose key the play that makes the machine
 * records on this computer, and plays that run on this computer. runPlaybook starts nothing when a play of the file
 * signs in to a machine and its vars_files do not turn the host key check on.
 */
type PlayChecks = { playChecks: ReadonlyArray<string> }

type PlaybookHosts = ReadonlyArray<MachineHost> | PlayChecks

const checksItself = (hosts: PlaybookHosts): hosts is PlayChecks =>
  "playChecks" in hosts

const readPlays = (file: string): Array<Record<string, unknown>> =>
  parse(readFileSync(file, "utf8"), { logLevel: "silent" })

/**
 * Throws unless every play that signs in to a machine turns host key checking on in a file of its
 * vars_files.
 */
const requireOwnCheck = (playbookPath: string): void => {
  const folder = path.dirname(playbookPath)
  for (const play of readPlays(playbookPath)) {
    if (play.connection === "local") continue
    const files = Array.isArray(play.vars_files) ? play.vars_files : []
    const checked = files.some((file) => {
      const vars = parse(
        readFileSync(path.resolve(folder, String(file)), "utf8"),
        { logLevel: "silent" },
      )
      return vars?.ansible_host_key_checking === true
    })
    if (!checked) {
      throw new Error(
        `A play of ${playbookPath} does not check the host key itself, so it was not started. Hand runPlaybook the machine with its saved host key.`,
      )
    }
  }
}

type PlaybookOptions = {
  /** Stops the play: runPlaybook then rejects with the signal's reason, after the play has ended. */
  signal?: AbortSignal
  /**
   * Shows nothing the play or ssh prints, and keeps the hosts out of the log: for a run whose
   * output must hold no address. A failure then says only the status, or which machine's host key
   * did not pass. Not for a run with `signal` or `uninterruptible`.
   */
  quiet?: boolean
  /**
   * Lets the play run to its end even when this process is interrupted or killed: for one that cleans up. On
   * a single machine it also starts at once, and Ansible's own sign-in is what checks the host key.
   */
  uninterruptible?: boolean
  /** Machines that tasks are delegated to and the inventory does not hold. */
  delegates?: ReadonlyArray<MachineHost>
}

/**
 * Runs a playbook against machines whose SSH host key is known. Every machine is asked for its key
 * first, over a connection that offers no credential, and when one presents another key than the
 * saved one, nothing is started and nothing is sent to any of them (HostKeyRefused). The same goes
 * for a run on several machines when one of them still gives no answer after a minute. The only
 * machine of a run is left to Ansible then, whose own connections carry the same check.
 *
 * `secretVars` (passwords, keys) never appear on the command
 * line, so `ps` and the shell history do not show them, and runPlaybook writes
 * them to no file: they travel in the environment of ansible-playbook alone.
 */
const runPlaybook = async (
  playbookPath: string,
  hosts: PlaybookHosts,
  vars?: Record<string, any> | undefined,
  privateKeyPath?: string | undefined,
  secretVars?: Record<string, any> | undefined,
  { signal, uninterruptible, quiet, delegates = [] }: PlaybookOptions = {},
): Promise<void> => {
  // The pinned form sets this for each connection as well. It also has to beat an ansible.cfg of the
  // account that turns the check off.
  sh.env["ANSIBLE_HOST_KEY_CHECKING"] = "True"
  sh.env["OBJC_DISABLE_INITIALIZE_FORK_SAFETY"] = "YES"

  const secrets = secretVarsJson(secretVars ?? {})
  const secretNames = Object.keys(JSON.parse(secrets))
  // For this command only, never on process.env: shelljs writes the whole
  // environment of any command it runs synchronously to a temporary file.
  const env =
    secretNames.length > 0
      ? { ...process.env, [secretVarsVariable]: secrets }
      : process.env
  const play = async (
    addresses: string[],
    playVars: Record<string, any> | undefined,
  ): Promise<void> => {
    const on = quiet ? "" : ` on hosts ${addresses.join(",")}`
    logger.info(`Running playbook ${playbookPath}${on}`)
    const command = buildPlaybookCommand(
      playbookPath,
      addresses,
      playVars,
      privateKeyPath,
      secretNames,
    )
    if (uninterruptible) {
      await runUninterruptible(command, env)
      return
    }
    if (signal) {
      await runInterruptible(command, env, signal)
      return
    }
    if (quiet) {
      const child = spawn("/bin/sh", ["-c", command], { env, stdio: "ignore" })
      const [code] = (await once(child, "close")) as [number | null]
      if (code !== 0) {
        throw new Error(`ansible-playbook ended with status ${code}`)
      }
      return
    }
    await throwIfError(sh.exec(command, { async: true, silent: false, env }))
  }

  if (checksItself(hosts)) {
    requireOwnCheck(playbookPath)
    await play([...hosts.playChecks], vars)
    return
  }
  const sshArgs: string = vars?.ansible_ssh_args ?? defaultSshArgs
  const machines = [...hosts, ...delegates]
  await withHostKeyPin(
    machines,
    (pin) =>
      play(
        hosts.map(({ address }) => address),
        {
          ...vars,
          ansible_host_key_checking: true,
          // At the front of the first options Ansible gives ssh, which keeps the first value of each.
          ansible_ssh_args: [...pin.sshArgs, sshArgs].join(" "),
          // Without a folder of the run's own, Ansible would go on using a connection that an
          // unchecked run left open to the same address. The second one drops a path an ansible.cfg names.
          ansible_control_path_dir: pin.controlFolder,
          ansible_control_path: "",
        },
      ),
    {
      user: vars?.ansible_user,
      route: {
        options: [sshArgs, vars?.ansible_ssh_common_args ?? ""]
          .join(" ")
          .split(/\s+/)
          .filter(Boolean),
        sshCommand: vars?.ansible_ssh_executable,
      },
      signal,
      quiet,
      // One that cleans up has to be running before nx ends this process, a few seconds after a
      // Ctrl-C, and a machine that is off would hold the question longer than that. That holds for
      // a play on one machine: with several, the first could be changed before another is refused.
      skip: uninterruptible && machines.length === 1,
    },
  )
}

const installedCollectionVersion = (name: string): string | undefined => {
  const result = spawnSync(
    "ansible-galaxy",
    ["collection", "list", name, "--format", "json"],
    { encoding: "utf8" },
  )
  if (result.status !== 0) {
    return undefined
  }
  try {
    const byPath = JSON.parse(result.stdout) as Record<
      string,
      Record<string, { version?: string }>
    >
    const found = Object.values(byPath)
      .map((collections) => collections[name])
      .find(Boolean)
    return found?.version ?? undefined
  } catch {
    // A parse failure only costs the "already present" shortcut. The install
    // below is itself idempotent, so falling through is safe.
    return undefined
  }
}

/**
 * `ansible-galaxy collection install` without `--force`/`--upgrade` is a no-op
 * on an already-installed collection, so an existing install is never
 * silently upgraded even if the check above cannot see it.
 */
const ensureCollection = (name: string): string => {
  const existing = installedCollectionVersion(name)
  if (existing) {
    return `already installed (${existing})`
  }

  logger.info(`Installing the Ansible collection ${name}`)
  const install = spawnSync("ansible-galaxy", ["collection", "install", name], {
    stdio: "inherit",
  })
  if (install.status !== 0) {
    throw new Error(`\`ansible-galaxy collection install ${name}\` failed.`)
  }

  const installed = installedCollectionVersion(name)
  return installed ? `installed (${installed})` : "installed"
}

export type { PlaybookHosts, PlaybookOptions }
export { buildPlaybookCommand, endGroup, ensureCollection, runPlaybook }
