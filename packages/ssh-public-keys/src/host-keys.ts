import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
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
const jobHostKey = (
  file: string,
  machine: MachineName,
  address: string,
): string => {
  const keys = readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([name]) => name === address)
    .map((words) => words.slice(1).join(" "))
  if (keys.length !== 1) {
    throw new Error(
      `This job was given ${keys.length} host keys for ${machine}, not one. Nothing was sent to it.`,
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
      hostKey: parseHostKey(jobHostKey(jobFile, machine, at)),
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

type HostKeyAnswer = (
  | { result: "right" }
  /** `presented` is the fingerprint of the key it showed, when it got that far. */
  | { result: "refused"; presented?: string }
  /** `said` is what ssh gave as the reason, when it gave one. */
  | { result: "none"; said?: string }
) & {
  /** Another host stands on the way there, and ssh signs in to that one first. */
  behindAnother: boolean
}

/** ssh's last line that is not a debug line. */
const lastWords = (text: string): string | undefined =>
  text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !/^(debug\d|OpenSSH_)/.test(line))
    .at(-1)

/**
 * Asks the host for its key over one connection that offers no credential, and says whether ssh
 * accepts it under the options in `trust`. `folder` is a private one of the caller's, and `patience`
 * how many milliseconds the answer may take.
 */
const askHostKey = async (
  destination: string,
  trust: ReadonlyArray<string>,
  folder: string,
  { options = [], sshCommand = "ssh" }: SshRoute = {},
  patience: number,
  signal?: AbortSignal,
): Promise<HostKeyAnswer> => {
  // As long as Ansible waits, so a host Ansible would reach is one this reaches.
  const connectTimeoutSeconds = Math.min(10, Math.ceil(patience / 1000))
  // The ssh that reaches a jump host writes to the same error stream, and that it trusts the jump
  // host says nothing about the machine behind it. It is not given this file, so what is in it is
  // about the destination alone.
  const logFile = join(folder, randomUUID())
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
      "-E",
      logFile,
      destination,
      "exit",
    ],
    Math.min((connectTimeoutSeconds + 10) * 1000, patience),
    signal,
  )
  // Not there when ssh did not start.
  const log = await readFile(logFile, "utf8").catch(() => "")
  await rm(logFile, { force: true })
  const behindAnother = /Executing proxy (dialer )?command/.test(log)
  if (
    /Host key verification failed|no matching host key type found/i.test(log)
  ) {
    const presented = /^debug1: Server host key: \S+ (SHA256:\S+)/m.exec(
      log,
    )?.[1]
    return {
      result: "refused",
      ...(presented && { presented }),
      behindAnother,
    }
  }
  // ssh says that the key matches before it has checked that the machine holds that key. The machine's
  // first answer over the connection the key secures shows that it does. Both have to be whole lines,
  // because ssh also logs the name and version the machine gives itself, which can say anything.
  if (
    /^debug1: Host .*is known and matches the .* host key\.$[^]*^debug1: SSH2_MSG_SERVICE_ACCEPT received$/m.test(
      log,
    )
  ) {
    return { result: "right", behindAnother }
  }
  const said = [stderr, log].map(lastWords).filter(Boolean).join("; ")
  return { result: "none", ...(said && { said }), behindAnother }
}

/** A machine did not present the host key saved for it. */
class HostKeyRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HostKeyRefused"
  }
}

const named = ({ machine, address }: MachineHost, quiet: boolean): string =>
  quiet ? machine : `${machine} (${address})`

const refusedLine = (
  {
    presented = "a key of another type",
    ...host
  }: MachineHost & { presented?: string },
  quiet: boolean,
): string =>
  `  ${named(host, quiet)}: saved ${fingerprintOfHostKey(host.hostKey)}, presented ${presented}`

/** What a stopped step says about the jump hosts it went through, if there are any. */
const jumpLines = (behindAnother: ReadonlySet<string>): string[] =>
  behindAnother.size === 0
    ? []
    : [
        `The way to ${[...behindAnother].join(" and ")} goes through a jump host of your ssh settings, which may have signed you in.`,
      ]

const refusal = (
  refused: ReadonlyArray<MachineHost & { presented?: string }>,
  behindAnother: ReadonlySet<string>,
  quiet: boolean,
): HostKeyRefused =>
  new HostKeyRefused(
    [
      "ssh refused a host key, so this step signed in to none of its machines and sent nothing.",
      ...refused.map((host) => refusedLine(host, quiet)),
      ...jumpLines(behindAnother),
      "When you know the machine was rebuilt, save its new key and run this again:",
      ...refused.map(({ machine }) => `  ${saveCommand(machine)}`),
      "Otherwise save nothing: another machine may be answering at that address.",
    ].join("\n"),
  )

/** How long a machine that has to answer is waited for: a guest or a container restarts in less. */
const answerWaitSeconds = 60

/** What is left of the wait has to fit a question, which ssh times in whole seconds. */
const shortestQuestion = 1_000

/** How long the other machines have to show a wrong key too, so that one run names them all. */
const afterRefusal = 2_000

const unanswered = (
  silent: ReadonlyArray<MachineHost & { said?: string }>,
  behindAnother: ReadonlySet<string>,
  quiet: boolean,
): Error =>
  new Error(
    [
      `ssh got no answer within ${answerWaitSeconds} seconds from a machine this step needs, so it signed in to none of its machines and sent nothing.`,
      ...silent.map(
        ({ said = "no answer", ...host }) =>
          `  ${named(host, quiet)}: ${quiet ? "no answer" : said}`,
      ),
      ...jumpLines(behindAnother),
      "Run this again when it answers.",
    ].join("\n"),
  )

/**
 * Throws HostKeyRefused when one of the hosts presents another key than its saved one.
 *
 * With `everyAnswer`, all of them have to show it, or something would be changed before the key of a
 * silent one is seen. A silent one is asked again until the wait is over, and then this throws. It
 * says nothing about a host that goes away later: what was done by then stays done.
 *
 * Without it, a host that gives no answer passes: a play may be waiting for it to restart. Whoever
 * signs in to it next has to carry the same options in `trust`.
 */
const refuseWrongKeys = async (
  hosts: ReadonlyArray<MachineHost>,
  user: string,
  trust: ReadonlyArray<string>,
  folder: string,
  {
    route,
    signal,
    everyAnswer = false,
    quiet = false,
  }: Pick<HostKeyCheck, "route" | "signal" | "everyAnswer" | "quiet"> = {},
): Promise<void> => {
  // Not the time of day, which a computer may correct while this waits.
  const deadline = performance.now() + answerWaitSeconds * 1000
  const refused: (MachineHost & { presented?: string })[] = []
  const silent: (MachineHost & { said?: string })[] = []
  const behindAnother = new Set<string>()
  const settled = new AbortController()
  const stop = AbortSignal.any([settled.signal, ...(signal ? [signal] : [])])

  const ask = async (host: MachineHost): Promise<void> => {
    let said: string | undefined
    for (let asked = 0; !settled.signal.aborted; asked++) {
      // Whole milliseconds, which is all a timeout takes.
      const left = Math.floor(deadline - performance.now())
      if (left < shortestQuestion) {
        silent.push({ ...host, said })
        return
      }
      const answer = await askHostKey(
        `${user}@${host.address}`,
        trust,
        folder,
        route,
        left,
        stop,
      )
      signal?.throwIfAborted()
      if (answer.behindAnother) behindAnother.add(host.machine)
      if (answer.result === "right") return
      if (answer.result === "refused") {
        refused.push({ ...host, presented: answer.presented })
        setTimeout(() => settled.abort(), afterRefusal).unref()
        return
      }
      if (!everyAnswer) return
      said = answer.said ?? said
      if (asked === 0) {
        process.stderr.write(
          `Waiting up to ${answerWaitSeconds} seconds for ${host.machine} to answer ssh\n`,
        )
      }
      await pause(
        Math.max(0, Math.min(2_000, deadline - performance.now())),
        undefined,
        { signal: stop },
      ).catch(() => {})
      // The signal's own reason is thrown, not the AbortError of the pause.
      signal?.throwIfAborted()
    }
  }

  await Promise.all(hosts.map(ask))
  if (refused.length > 0) throw refusal(refused, behindAnother, quiet)
  if (silent.length > 0) throw unanswered(silent, behindAnother, quiet)
}

/** The known_hosts line that trusts this machine's key. It throws unless the machine has one address and one key. */
const knownHostsLine = ({ machine, address, hostKey }: MachineHost): string => {
  // The address is a file name and an argument of ssh, where a leading dash is an option.
  if (!/^[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(address ?? "")) {
    throw new Error(
      `The address of ${machine} is not one address or host name. Nothing was sent.`,
    )
  }
  try {
    // Under every name, because the file is read for this machine alone: ssh looks a key up by the
    // host name, alias or port that the account's settings give the address.
    return `* ${parseHostKey(hostKey ?? "")}\n`
  } catch {
    throw new Error(
      `The host key given for ${machine} is empty or not one public key line. Nothing was sent.`,
    )
  }
}

/** The line of each machine by its address, which no two machines with different keys may share. */
const knownHostsLines = (
  hosts: ReadonlyArray<MachineHost>,
): Map<string, string> => {
  const lines = new Map<string, string>()
  // By a name in small letters: host names and the file names of macOS do not tell the two apart.
  const seen = new Map<string, { machine: string; line: string }>()
  for (const { machine, address, hostKey } of hosts) {
    const line = knownHostsLine({ machine, address, hostKey })
    const other = seen.get(address.toLowerCase())
    if (other && other.line !== line) {
      throw new Error(
        `${other.machine} and ${machine} have the same address and different host keys. Nothing was sent.`,
      )
    }
    seen.set(address.toLowerCase(), { machine, line })
    lines.set(address, line)
  }
  return lines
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
  /** Stops for a host that stays silent even when it is the only one. */
  everyAnswer?: boolean
  /** The error then names machines only: no address, and nothing ssh said, which can hold one. */
  quiet?: boolean
}

/**
 * Checks that each host presents its saved key, and only then runs `use`. The check offers no
 * credential, so when one host is refused, or one of several stays silent, none has been sent
 * anything. A single host that gives no answer is left to `use`, whose own sign-in carries the same
 * options and is refused if the wrong key answers later.
 *
 * Connections left in the control folder are closed and the folder goes when `use` ends. It holds
 * public keys and sockets only.
 */
const withHostKeyPin = async <T>(
  hosts: ReadonlyArray<MachineHost>,
  use: (pin: HostKeyPin) => Promise<T>,
  {
    user = "root",
    route,
    signal,
    skip = false,
    everyAnswer = new Set(hosts.map(({ address }) => address)).size > 1,
    quiet = false,
  }: HostKeyCheck = {},
): Promise<T> => {
  signal?.throwIfAborted()
  const lines = knownHostsLines(hosts)
  // macOS allows a socket path 104 characters. This folder and the name Ansible gives a socket in it
  // take 26, and the suffix ssh adds while it opens one takes 17.
  const folder = await optionFolder("ssh-pin-", 60)
  try {
    const pins = join(folder, "known_hosts")
    await mkdir(pins, { mode: 0o700 })
    for (const [address, line] of lines) {
      await writeFile(join(pins, address), line, { mode: 0o600 })
    }
    // %n is the address ssh was given, so settings that lead it to another machine of the run do
    // not make it take that machine's key.
    const sshArgs = hostKeyPin(join(pins, "%n"))
    if (!skip) {
      await refuseWrongKeys(hosts, user, sshArgs, folder, {
        route,
        signal,
        everyAnswer,
        quiet,
      })
    }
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
    // Again when a question that was stopped just as it started still wrote its log.
    await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  }
}

/**
 * The check alone, for a script that changes something before it signs in to all of these machines:
 * another machine, or what an API holds. Each one has to show its saved key, or this throws.
 */
const checkHostKeys = (hosts: ReadonlyArray<MachineHost>): Promise<void> =>
  withHostKeyPin(hosts, async () => {}, { everyAnswer: true })

export type { HostKeyCheck, HostKeyPin, MachineHost, MachineName, SshRoute }
export {
  checkHostKeys,
  fingerprintOf,
  hostKeyPin,
  HostKeyRefused,
  knownHostsLine,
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
