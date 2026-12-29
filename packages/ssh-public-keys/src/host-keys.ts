import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import machines from "../machines.json"

/**
 * The machines a deploy signs in to: for each, the 1Password names of its address and of the public
 * host key it was verified to hold. machines.json is the only place that says where a host key is
 * kept; the command that saves a rebuilt machine's key reads the same file, and the reviewed jobs
 * (scripts/bin/home-ops-jobs.json) name the same two fields.
 *
 * `olderHostKey` is the copy that was saved beside firstmate's own key for the machine, in an SSH
 * Key item. 1Password's command line cannot change such an item, so a new key goes to `hostKey`, in
 * an ordinary one, and the copy counts only while `hostKey` is empty.
 */
type MachineName = keyof typeof machines

/** A machine to sign in to, with the public host key it has to present first. */
type MachineHost = {
  /** Its name in messages, and what the command that saves a new key is given. */
  machine: string
  address: string
  hostKey: string
}

const places: Record<
  MachineName,
  { address: string; hostKey: string; olderHostKey?: string }
> = machines

/** What `op read` says about an item or a field that is not there. */
const absent =
  /isn't an item|does not have a field|isn't a field|could not find (the )?field/

/** The command that saves a rebuilt machine's new host key. */
const saveCommand = (machine: string): string =>
  `scripts/bin/save-host-key ${machine}`

/**
 * Whether the data starts with the type it is written beside and, for ed25519, ends where such a key
 * ends. A key cut short in a copy would otherwise be reported as one the machine did not present.
 */
const isWholeKey = (type: string, data: string): boolean => {
  const blob = Buffer.from(data, "base64")
  return (
    blob.length > 4 + type.length &&
    blob.readUInt32BE(0) === type.length &&
    blob.toString("latin1", 4, 4 + type.length) === type &&
    (type !== "ssh-ed25519" || blob.length === 51)
  )
}

/** One public host key line: its type and base64 blob, any comment dropped. */
const parseHostKey = (text: string): string => {
  const match =
    /^(ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp\d+)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t].*)?$/.exec(
      text.trim(),
    )
  if (!match || !isWholeKey(match[1]!, match[2]!)) {
    throw new Error(
      "The host key is not one public key line (ssh-ed25519 AAAA...).",
    )
  }
  return `${match[1]} ${match[2]}`
}

/** The fingerprint ssh prints for a key blob, such as `SHA256:...`. */
const fingerprintOf = (blob: Buffer): string =>
  `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`

const fingerprintOfHostKey = (hostKey: string): string =>
  fingerprintOf(Buffer.from(parseHostKey(hostKey).split(" ")[1]!, "base64"))

/**
 * What a job of the reviewed list may trust is in the known_hosts file its launcher wrote, plain
 * `address type key` lines: the job may read no other field that holds a host key.
 */
const jobHostKey = (file: string, address: string): string => {
  const keys = readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([name]) => name === address)
    .map((words) => words.slice(1).join(" "))
  if (keys.length !== 1) {
    throw new Error(
      `This job was given ${keys.length} host keys for ${address}, not one. Nothing was sent to it.`,
    )
  }
  return keys[0]!
}

/**
 * The machine with its address and its saved host key, for every script that signs in to it. It
 * throws when no usable key is saved, so a deploy cannot start without one. `address` is for a
 * script that has read and checked the address itself.
 */
const savedHost = async (
  configurationApi: { get(name: never): Promise<string> },
  machine: MachineName,
  address?: string,
): Promise<MachineHost> => {
  const names = places[machine]
  const get = configurationApi.get as (name: string) => Promise<string>
  const at = (address ?? (await get(names.address)) ?? "").trim()
  if (!at) {
    throw new Error(
      `The address of ${machine} ("${names.address}" in 1Password) is empty, so nothing was sent to it.`,
    )
  }
  const jobFile = process.env.HOME_OPS_KNOWN_HOSTS
  if (jobFile) {
    return {
      machine,
      address: at,
      hostKey: parseHostKey(jobHostKey(jobFile, at)),
    }
  }
  for (const name of [names.hostKey, names.olderHostKey]) {
    if (!name) continue
    const problem = (why: string) =>
      new Error(
        `The SSH host key saved for ${machine} (${name} in 1Password) cannot be used, so nothing was sent to it: ${why}`,
      )
    let saved: string
    try {
      saved = ((await get(name)) ?? "").trim()
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      // Only a missing one gives way to the next: after a failed read, that could be an older key.
      if (!absent.test(why)) throw problem(why)
      continue
    }
    if (!saved) continue
    try {
      return { machine, address: at, hostKey: parseHostKey(saved) }
    } catch (error) {
      throw problem((error as Error).message)
    }
  }
  throw new Error(
    `No SSH host key is saved for ${machine}, so nothing was sent to it. Save it with: ${saveCommand(machine)}`,
  )
}

/** `savedHost` for several machines, in the same order. */
const savedHosts = (
  configurationApi: { get(name: never): Promise<string> },
  names: ReadonlyArray<MachineName>,
): Promise<MachineHost[]> =>
  Promise.all(names.map((name) => savedHost(configurationApi, name)))

/**
 * A new private folder for files the ssh options name. The options are split at blanks: by
 * Ansible, by probeSshLogin and, for UserKnownHostsFile, by ssh itself, which then checks host
 * keys against the file at the first part of the path. So a temp directory that holds a blank, or
 * is longer than `maxLength`, gives way to /tmp.
 */
const optionFolder = async (
  prefix: string,
  maxLength = Infinity,
): Promise<string> => {
  const usual = tmpdir()
  const parent =
    (/\s/.test(usual) || usual.length > maxLength) && existsSync("/tmp")
      ? "/tmp"
      : usual
  if (/\s/.test(parent)) {
    throw new Error(
      `The temporary folder ${parent} has a blank in its path, which the ssh options cannot carry. Set TMPDIR to one without.`,
    )
  }
  return mkdtemp(join(parent, prefix))
}

/**
 * The ssh options that trust the keys in `file` and nothing else. ssh keeps the first value of an
 * option, so they have to lead every other option and the account's own configuration.
 */
const hostKeyPin = (file: string): string[] => [
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  `UserKnownHostsFile=${file}`,
  "-o",
  "GlobalKnownHostsFile=/dev/null",
  // A configured KnownHostsCommand adds trusted keys on top of the pin file.
  "-o",
  "KnownHostsCommand=none",
  "-o",
  "VerifyHostKeyDNS=no",
  "-o",
  "UpdateHostKeys=no",
  // Written as a removal, so ssh still asks each host first for the type of key saved for it. A
  // configured list of algorithms would switch that off, and a right host could then be refused.
  "-o",
  "HostKeyAlgorithms=-*-cert-*",
]

/**
 * The ssh options that open a new connection. Over one that another run left open, ssh would check
 * no host key.
 */
const ownConnection = ["-o", "ControlMaster=no", "-o", "ControlPath=none"]

const run = (
  command: string,
  args: string[],
  timeout: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout, env: process.env, signal },
      (error, stdout, stderr) =>
        resolve({ ok: error === null, stdout: String(stdout), stderr }),
    )
  })

/** How a sign-in reaches its host: options and an ssh of its own, which a question has to use too. */
type SshRoute = {
  options?: ReadonlyArray<string>
  sshCommand?: string
}

type HostKeyAnswer =
  | { result: "right" }
  /** `presented` is the fingerprint of the key it showed, when it got that far. */
  | { result: "refused"; presented?: string }
  | { result: "none" }

/**
 * Asks the host for its key over one connection that offers no credential, and says whether ssh
 * accepts it under the options in `trust`.
 */
const askHostKey = async (
  destination: string,
  trust: ReadonlyArray<string>,
  { options = [], sshCommand = "ssh" }: SshRoute = {},
  signal?: AbortSignal,
): Promise<HostKeyAnswer> => {
  // As long as Ansible waits, so a host Ansible would reach is one this reaches.
  const connectTimeoutSeconds = 10
  const { stderr } = await run(
    sshCommand,
    [
      ...trust,
      ...ownConnection,
      ...[
        "PreferredAuthentications=none",
        "PubkeyAuthentication=no",
        "PasswordAuthentication=no",
        "KbdInteractiveAuthentication=no",
        // With an agent named, ssh would still ask it for its keys.
        "IdentityAgent=none",
        "ForwardAgent=no",
        "BatchMode=yes",
        `ConnectTimeout=${connectTimeoutSeconds}`,
        "FingerprintHash=sha256",
      ].flatMap((option) => ["-o", option]),
      ...options,
      "-v",
      destination,
      "exit",
    ],
    (connectTimeoutSeconds + 10) * 1000,
    signal,
  )
  if (
    /Host key verification failed|no matching host key type found/i.test(stderr)
  ) {
    // The last one: a jump host on the way there shows its key first.
    const presented = [
      ...stderr.matchAll(/Server host key: \S+ (SHA256:\S+)/g),
    ].at(-1)?.[1]
    return { result: "refused", ...(presented && { presented }) }
  }
  return /is known and matches the .* host key/.test(stderr)
    ? { result: "right" }
    : { result: "none" }
}

/** A machine did not present the host key saved for it. */
class HostKeyRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HostKeyRefused"
  }
}

const refusedLine = ({
  machine,
  address,
  hostKey,
  presented = "a key of another type",
}: MachineHost & { presented?: string }): string => {
  const saved = fingerprintOfHostKey(hostKey)
  return `  ${machine} (${address}): saved ${saved}, presented ${presented}${
    presented === saved
      ? ". That is the saved key, but the SSH settings of this computer give the address another name, so ssh did not find it"
      : ""
  }`
}

const refusal = (
  refused: ReadonlyArray<MachineHost & { presented?: string }>,
): HostKeyRefused =>
  new HostKeyRefused(
    [
      "ssh refused a host key, so this step signed in to no machine and sent nothing.",
      ...refused.map(refusedLine),
      "When you know the machine was rebuilt, save its new key and run this again:",
      ...refused.map(({ machine }) => `  ${saveCommand(machine)}`),
      "Otherwise save nothing: another machine may be answering at that address.",
    ].join("\n"),
  )

/**
 * Throws HostKeyRefused when one of the hosts presents another key than its saved one. A host that
 * gives no answer passes: whoever signs in to it next has to carry the same options in `trust`.
 */
const refuseWrongKeys = async (
  hosts: ReadonlyArray<MachineHost>,
  user: string,
  trust: ReadonlyArray<string>,
  route?: SshRoute,
  signal?: AbortSignal,
): Promise<void> => {
  const answers = await Promise.all(
    hosts.map(async (host) => ({
      ...host,
      ...(await askHostKey(`${user}@${host.address}`, trust, route, signal)),
    })),
  )
  signal?.throwIfAborted()
  const refused = answers.filter(({ result }) => result === "refused")
  if (refused.length > 0) throw refusal(refused)
}

/** The known_hosts lines of these machines. It throws unless each has one address and one key. */
const knownHostsOf = (hosts: ReadonlyArray<MachineHost>): string => {
  const keys = new Map<string, MachineHost>()
  return hosts
    .map((host) => {
      // A pattern would trust the key for other machines too, and a leading dash is an ssh option.
      if (!/^[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(host.address ?? "")) {
        throw new Error(
          `The address of ${host.machine} is not one address or host name. Nothing was sent.`,
        )
      }
      let key: string
      try {
        key = parseHostKey(host.hostKey ?? "")
      } catch {
        throw new Error(
          `The host key given for ${host.machine} is empty or not one public key line. Nothing was sent.`,
        )
      }
      const name = host.address.toLowerCase()
      const other = keys.get(name)
      if (other && parseHostKey(other.hostKey) !== key) {
        throw new Error(
          `${other.machine} and ${host.machine} have the same address and different host keys. Nothing was sent.`,
        )
      }
      keys.set(name, host)
      // The second name is how ssh looks a host up whose configured port is not 22.
      return `${name},[${name}]:* ${key}\n`
    })
    .join("")
}

type HostKeyPin = {
  /**
   * ssh options that must lead every other option of a sign-in to one of the hosts. ssh checks a
   * host key only when it opens a connection, so the caller also has to keep the sign-in off the
   * shared ones the account's configuration names, as Ansible does with `controlFolder`.
   */
  sshArgs: string[]
  /** `sshArgs` for a command that runs ssh itself: it opens a connection of its own. */
  ownConnectionArgs: string[]
  /** A private folder with a short path, for the sockets of connections this run shares. */
  controlFolder: string
}

type HostKeyCheck = {
  /** The account the question names, so that a host's log shows no unknown one. */
  user?: string
  route?: SshRoute
  /** Stops the question, and with it the whole call. */
  signal?: AbortSignal
  /** Leaves the question out, for a `use` that has to start at once. Its own sign-in is still pinned. */
  skip?: boolean
}

/**
 * Checks that each host presents its saved key, and only then runs `use`. The check offers no
 * credential, so when one host is refused, none has been sent anything. A host that gives no answer
 * is left to `use`, whose own sign-in carries the same options and is refused if the wrong key
 * answers later: a play may be waiting for that host to restart.
 *
 * Connections left in the control folder are closed and the folder goes when `use` ends. It holds
 * public keys and sockets only.
 */
const withHostKeyPin = async <T>(
  hosts: ReadonlyArray<MachineHost>,
  use: (pin: HostKeyPin) => Promise<T>,
  { user = "root", route, signal, skip = false }: HostKeyCheck = {},
): Promise<T> => {
  signal?.throwIfAborted()
  const knownHosts = knownHostsOf(hosts)
  // macOS allows a socket path 104 characters. This folder and the name Ansible gives a socket in it
  // take 26, and the suffix ssh adds while it opens one takes 17.
  const folder = await optionFolder("ssh-pin-", 60)
  try {
    const file = join(folder, "known_hosts")
    await writeFile(file, knownHosts, { mode: 0o600 })
    const sshArgs = hostKeyPin(file)
    if (!skip) await refuseWrongKeys(hosts, user, sshArgs, route, signal)
    return await use({
      sshArgs,
      ownConnectionArgs: [...sshArgs, ...ownConnection],
      controlFolder: folder,
    })
  } finally {
    await Promise.all(
      readdirSync(folder)
        .filter((name) => name !== "known_hosts")
        .map((name) =>
          run(
            "ssh",
            ["-F", "none", "-S", join(folder, name), "-O", "exit", "shared"],
            5_000,
          ),
        ),
    )
    await rm(folder, { recursive: true, force: true })
  }
}

/**
 * The check alone, for a script that runs several plays or commands on different machines: without
 * it the first machine would be changed before the wrong key of a later one is seen.
 */
const checkHostKeys = (hosts: ReadonlyArray<MachineHost>): Promise<void> =>
  withHostKeyPin(hosts, async () => {})

export type {
  HostKeyAnswer,
  HostKeyCheck,
  HostKeyPin,
  MachineHost,
  MachineName,
  SshRoute,
}
export {
  askHostKey,
  checkHostKeys,
  fingerprintOf,
  hostKeyPin,
  HostKeyRefused,
  knownHostsOf,
  machines,
  optionFolder,
  ownConnection,
  parseHostKey,
  refuseWrongKeys,
  run,
  savedHost,
  savedHosts,
  withHostKeyPin,
}
