import { execFile } from "node:child_process"
import { createPublicKey } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Reads the SSH public key lists held in the Home Ops 1Password fields: one
 * OpenSSH public key per line. configurationApi.get() keeps returning the field
 * as text, so each script that deploys keys parses it here, before it writes to
 * any target.
 */

const keyTypes = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
])

// The messages name the field and line, never the line: a rejected line may be
// private key material that must not reach a log.
class SshPublicKeyError extends Error {
  constructor(
    readonly field: string,
    readonly line: number | undefined,
    reason: string,
  ) {
    super(
      line === undefined
        ? `${field}: ${reason}`
        : `${field}, line ${line}: ${reason}`,
    )
    this.name = "SshPublicKeyError"
  }
}

const curveOf: Record<string, { crv: string; size: number }> = {
  "ecdsa-sha2-nistp256": { crv: "P-256", size: 32 },
  "ecdsa-sha2-nistp384": { crv: "P-384", size: 48 },
  "ecdsa-sha2-nistp521": { crv: "P-521", size: 66 },
  "sk-ecdsa-sha2-nistp256@openssh.com": { crv: "P-256", size: 32 },
}

// Fields after the type string: how many each key type holds.
const fieldCount: Record<string, number> = {
  "ssh-ed25519": 2,
  "ssh-rsa": 3,
  "ecdsa-sha2-nistp256": 3,
  "ecdsa-sha2-nistp384": 3,
  "ecdsa-sha2-nistp521": 3,
  "sk-ssh-ed25519@openssh.com": 3,
  "sk-ecdsa-sha2-nistp256@openssh.com": 4,
}

// An ECDSA point must lie on its curve: Node refuses a JWK that does not, which
// is the same check ssh-keygen makes when it loads the key.
const pointIsOnCurve = (
  type: string,
  curve: string,
  point: Buffer,
): boolean => {
  const { crv, size } = curveOf[type]
  const expected = type.startsWith("sk-") ? "nistp256" : type.split("-")[2]
  if (
    curve !== expected ||
    point.length !== 1 + 2 * size ||
    point[0] !== 0x04
  ) {
    return false
  }
  try {
    createPublicKey({
      key: {
        kty: "EC",
        crv,
        x: point.subarray(1, 1 + size).toString("base64url"),
        y: point.subarray(1 + size).toString("base64url"),
      },
      format: "jwk",
    })
    return true
  } catch {
    return false
  }
}

// The fields must be well-formed for the key type, not only well-framed: a
// truncated ed25519 key or an ECDSA point off its curve is read back by a
// target as present yet can never authenticate.
const fieldsAreKey = (type: string, fields: Buffer[]): boolean => {
  switch (type) {
    case "ssh-ed25519":
      return fields[1].length === 32
    case "sk-ssh-ed25519@openssh.com":
      return fields[1].length === 32 && fields[2].length > 0
    case "ssh-rsa": {
      // mpint: big-endian, non-negative, with one leading zero only when the
      // top bit would otherwise read as a sign.
      const magnitude = (field: Buffer): bigint | undefined =>
        field.length === 0 ||
        field[0] >= 0x80 ||
        (field[0] === 0 && (field.length === 1 || field[1] < 0x80))
          ? undefined
          : BigInt(`0x${field.toString("hex")}`)
      const e = magnitude(fields[1])
      const n = magnitude(fields[2])
      return (
        e !== undefined &&
        n !== undefined &&
        e >= 3n &&
        e % 2n === 1n &&
        n % 2n === 1n &&
        n.toString(2).length >= 1024
      )
    }
    case "sk-ecdsa-sha2-nistp256@openssh.com":
      return (
        fields[3].length > 0 &&
        pointIsOnCurve(type, fields[1].toString("latin1"), fields[2])
      )
    default:
      return pointIsOnCurve(type, fields[1].toString("latin1"), fields[2])
  }
}

/**
 * The blob is a run of length-prefixed fields that starts with the key type.
 * Requiring the type to match, the fields to end exactly where the data does and
 * each field to be usable for its type rejects a damaged line that would
 * otherwise reach a target.
 */
const blobIsKey = (data: string, type: string): boolean => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) {
    return false
  }
  const blob = Buffer.from(data, "base64")
  // Node ignores nonzero padding bits that OpenSSH refuses, so only the one
  // spelling a re-encoding gives back is a key.
  if (blob.toString("base64") !== data) {
    return false
  }
  const fields: Buffer[] = []
  let offset = 0
  while (offset + 4 <= blob.length) {
    const length = blob.readUInt32BE(offset)
    if (offset + 4 + length > blob.length) {
      return false
    }
    fields.push(blob.subarray(offset + 4, offset + 4 + length))
    offset += 4 + length
  }
  return (
    offset === blob.length &&
    fields.length === fieldCount[type] &&
    fields[0].toString("latin1") === type &&
    fieldsAreKey(type, fields)
  )
}

const identity = (key: string): string => key.split(" ").slice(0, 2).join(" ")

const parseLine = (field: string, number: number, text: string): string => {
  // Python's splitlines (Proxmox read-back, Gaming PC) and PowerShell break a
  // line at more characters than LF and CR do: a comment holding one would read
  // as a second entry on the target. Comments are otherwise kept as data, so a
  // template marker is safe only because Ansible receives keys as unsafe text.
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) {
    throw new SshPublicKeyError(
      field,
      number,
      "the line holds a control or line-separator character",
    )
  }
  const match = /^(\S+)[ \t]+(\S+)(?:[ \t]+(.*))?$/.exec(text)
  if (!match || !keyTypes.has(match[1]) || !blobIsKey(match[2], match[1])) {
    throw new SshPublicKeyError(
      field,
      number,
      "not an OpenSSH public key (expected: <type> <base64 key> [comment])",
    )
  }
  const comment = match[3]?.trim()
  return comment
    ? `${match[1]} ${match[2]} ${comment}`
    : `${match[1]} ${match[2]}`
}

/**
 * Splits a field into its public keys. Accepts LF and CRLF, ignores blank
 * lines, trims each line, keeps the order and comments, and keeps only the
 * first line of a key (type and key data) that appears more than once. An
 * empty field, or any line that is not an OpenSSH public key (private key
 * material and authorized_keys options included), throws before anything is
 * written to a target.
 */
const parseSshPublicKeys = (
  field: string,
  value: string | undefined | null,
): string[] => {
  const keys = new Map<string, string>()
  ;(value ?? "").split(/\r\n|\n|\r/).forEach((raw, index) => {
    const text = raw.trim()
    if (text.length === 0) {
      return
    }
    const key = parseLine(field, index + 1, text)
    if (!keys.has(identity(key))) {
      keys.set(identity(key), key)
    }
  })
  if (keys.size === 0) {
    throw new SshPublicKeyError(field, undefined, "holds no public key")
  }
  return [...keys.values()]
}

/** Parses several fields in order and drops a key a later field repeats. */
const parseSshPublicKeyFields = (
  fields: ReadonlyArray<{ field: string; value: string | undefined | null }>,
): string[] => {
  const keys = new Map<string, string>()
  for (const { field, value } of fields) {
    for (const key of parseSshPublicKeys(field, value)) {
      if (!keys.has(identity(key))) {
        keys.set(identity(key), key)
      }
    }
  }
  return [...keys.values()]
}

/**
 * The key list as base64 of its newline-joined UTF-8 text, for a PowerShell
 * script that decodes it. The script text then holds only base64 characters,
 * so no quote or other character of a comment can end the string.
 */
const encodeSshPublicKeysForPowerShell = (
  keys: ReadonlyArray<string>,
): string => Buffer.from(keys.join("\n"), "utf8").toString("base64")

/**
 * The key list as Ansible variable data. Extra vars are templated when read, so
 * a comment such as "{{ x }}" would be evaluated on the controller; the
 * __ansible_unsafe wrapper makes Ansible keep each line as literal text.
 */
const ansibleKeyList = (
  keys: ReadonlyArray<string>,
): Array<{ __ansible_unsafe: string }> =>
  keys.map((key) => ({ __ansible_unsafe: key }))

/** For consumers that take one string, such as a Terraform variable. */
const joinSshPublicKeys = (keys: ReadonlyArray<string>): string =>
  keys.join("\n")

type SshIdentity = {
  /** The ssh options that offer exactly the selected key. */
  sshCommonArgs: string
  /** The key a fresh connection logged in with; false when none did. */
  found: boolean
}

const run = (
  command: string,
  args: string[],
  timeout: number,
): Promise<{ ok: boolean; stdout: string }> =>
  new Promise((resolve) => {
    execFile(command, args, { timeout, env: process.env }, (error, stdout) =>
      resolve({ ok: error === null, stdout: String(stdout) }),
    )
  })

/**
 * Whether one fresh, non-interactive connection to `destination` (user@host) logs
 * in with `sshCommonArgs`. Trusts no host key, writes no known_hosts entry and never
 * shares a connection; a rejected key, no route or a locked agent read as "no".
 *
 * A key outside the list must not answer for it, so before connecting the probe asks
 * ssh which identity and certificate files it would use for the destination and
 * throws instead of connecting unless they are exactly the ones in `sshCommonArgs`
 * with IdentitiesOnly on. `withSshPublicKeyIdentities` builds the `-F` configuration
 * that makes this hold while keeping the user's jump host and agent settings.
 */
const probeSshLogin = async (
  destination: string,
  sshCommonArgs: string,
  {
    connectTimeoutSeconds = 5,
    sshCommand = "ssh",
    configFile,
  }: {
    connectTimeoutSeconds?: number
    sshCommand?: string
    configFile?: string
  } = {},
): Promise<boolean> => {
  // A probe shares no connection, so the deploy's own ControlPath is left out.
  const tokens = sshCommonArgs.split(/\s+/).filter(Boolean)
  const args = [
    ...(configFile ? ["-F", configFile] : []),
    ...tokens.filter(
      (token, index) =>
        !/^ControlPath=/i.test(token) &&
        !(token === "-o" && /^ControlPath=/i.test(tokens[index + 1] ?? "")),
    ),
  ]
  const offered = new Set(
    [...sshCommonArgs.matchAll(/IdentityFile=(\S+)/g)].map((m) => m[1]),
  )
  if (offered.size > 0) {
    const resolved = await run(sshCommand, [...args, "-G", destination], 10_000)
    if (!resolved.ok) {
      throw new Error(
        `ssh could not resolve its configuration for ${destination}.`,
      )
    }
    const lines = resolved.stdout.split("\n")
    const resolvedIdentities = lines
      .filter((line) => /^identityfile /i.test(line))
      .map((line) => line.slice("identityfile ".length))
    const extra = resolvedIdentities.filter((path) => !offered.has(path))
    const missing = [...offered].filter(
      (path) => !resolvedIdentities.includes(path),
    )
    // IdentitiesOnly is what stops the agent, a security key or a PKCS#11
    // provider from offering keys beside the identity files.
    const pinned = lines.some((line) => /^identitiesonly yes$/i.test(line))
    if (extra.length > 0) {
      throw new Error(
        `ssh would offer ${extra.length} identity file(s) for ${destination} besides the selected key, so the login cannot be tied to that key.`,
      )
    }
    // IdentitiesOnly still offers explicitly configured certificates.
    const certificates = lines.filter((line) => /^certificatefile /i.test(line))
    if (certificates.length > 0) {
      throw new Error(
        `ssh would offer ${certificates.length} certificate file(s) for ${destination} besides the selected key, so the login cannot be tied to that key.`,
      )
    }
    if (missing.length > 0 || !pinned) {
      throw new Error(
        `ssh does not resolve the selected key alone for ${destination}: it must offer only the selected identity file with IdentitiesOnly on.`,
      )
    }
  }
  const probe = await run(
    sshCommand,
    [
      ...args,
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "-o",
      "BatchMode=yes",
      "-o",
      `ConnectTimeout=${connectTimeoutSeconds}`,
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "LogLevel=ERROR",
      destination,
      "exit",
    ],
    (connectTimeoutSeconds + 10) * 1000,
  )
  return probe.ok
}

/**
 * The deploy runs through Ansible's ssh connection. Its own `ssh_args` and
 * `*_extra_args` come on the same command line as the options passed here, and ssh
 * keeps the first value of an option, so any of them can switch off IdentitiesOnly,
 * change the control socket, add an identity or replace the configuration file. A
 * `private_key_file` or another `ssh_executable` does the same. They cannot be
 * overridden from here, so the deploy runs only when those settings hold nothing but
 * options that touch neither login nor sessions (ControlMaster and ControlPersist,
 * keepalives, compression, timeouts, host-key checking and log level). `ssh_common_args`
 * and `control_path` are not checked: the deploy passes both itself (the extra var wins
 * over the setting, and an explicit ControlPath stops Ansible adding its own). When
 * `ansible-config` cannot be read, the restriction cannot be verified and the deploy
 * stops.
 */
const harmlessSshOptions = new Set(
  [
    "ControlMaster",
    "ControlPersist",
    "ServerAliveInterval",
    "ServerAliveCountMax",
    "TCPKeepAlive",
    "Compression",
    "ConnectTimeout",
    "ConnectionAttempts",
    "StrictHostKeyChecking",
    "UserKnownHostsFile",
    "LogLevel",
    "HostKeyAlgorithms",
  ].map((name) => name.toLowerCase()),
)
const harmlessSshFlags = new Set(["-C", "-q", "-v", "-vv", "-vvv", "-4", "-6"])

/** The first option of an ssh argument string that could change who logs in or over which session. */
const unsafeSshArgument = (value: string): string | undefined => {
  const tokens = value.split(/\s+/).filter(Boolean)
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (harmlessSshFlags.has(token)) continue
    const option =
      token === "-o"
        ? tokens[++index]
        : token.startsWith("-o")
          ? token.slice(2)
          : undefined
    if (option === undefined) return token
    const name = option.split(/[=\s]/)[0].toLowerCase()
    if (!harmlessSshOptions.has(name)) return option
  }
  return undefined
}

const assertAnsibleHonoursSelection = async (): Promise<void> => {
  const changed = await run(
    "ansible-config",
    ["dump", "--only-changed", "-t", "connection"],
    30_000,
  )
  if (!changed.ok) {
    throw new Error(
      "Could not read Ansible's connection settings (ansible-config dump failed), so the deploy cannot be limited to the selected key.",
    )
  }
  const conflicts = new Set<string>()
  for (const match of changed.stdout.matchAll(
    /^(\w+)\([^)]*\)\s*=\s*(.*)$/gm,
  )) {
    const name = match[1].toLowerCase()
    if (["private_key_file", "private_key", "ssh_executable"].includes(name)) {
      conflicts.add(name)
    } else if (
      [
        "ssh_args",
        "ssh_extra_args",
        "sftp_extra_args",
        "scp_extra_args",
      ].includes(name) &&
      unsafeSshArgument(match[2]) !== undefined
    ) {
      conflicts.add(name)
    }
  }
  if (conflicts.size > 0) {
    throw new Error(
      `Ansible's ssh connection sets ${[...conflicts].join(", ")}, which can offer keys or reuse a session besides the selected key. Remove it from ansible.cfg and the ANSIBLE_ environment, and put routing in the ssh configuration.`,
    )
  }
}

type Resolved = Map<string, string[]>

const resolveSsh = async (
  sshCommand: string,
  destination: string,
): Promise<Resolved> => {
  const result = await run(sshCommand, ["-G", destination], 10_000)
  if (!result.ok) {
    throw new Error(
      `ssh could not resolve its configuration for ${destination}.`,
    )
  }
  const resolved: Resolved = new Map()
  for (const line of result.stdout.split("\n")) {
    const space = line.indexOf(" ")
    if (space < 1) continue
    const name = line.slice(0, space).toLowerCase()
    resolved.set(name, [...(resolved.get(name) ?? []), line.slice(space + 1)])
  }
  return resolved
}

/** Settings that route and secure the connection to a host, not how it logs in. */
const routeSettings = [
  "hostname",
  "user",
  "port",
  "addressfamily",
  "bindaddress",
  "bindinterface",
  "connectionattempts",
  "connecttimeout",
  "hostkeyalias",
  "stricthostkeychecking",
  "userknownhostsfile",
  "globalknownhostsfile",
  "checkhostip",
  "updatehostkeys",
  "verifyhostkeydns",
  "hashknownhosts",
  "serveraliveinterval",
  "serveralivecountmax",
  "tcpkeepalive",
  "compression",
  "forwardagent",
  "identityagent",
  "proxyjump",
  "proxycommand",
  "proxyusefdpass",
  "knownhostscommand",
  "hostkeyalgorithms",
  "kexalgorithms",
  "ciphers",
  "macs",
  "pubkeyacceptedalgorithms",
  "pubkeyauthentication",
  "passwordauthentication",
  "kbdinteractiveauthentication",
  "gssapiauthentication",
  "numberofpasswordprompts",
]
/** What a jump host needs to log in with, which the deploy leaves as configured. */
const jumpLoginSettings = [
  "identityfile",
  "certificatefile",
  "identitiesonly",
  "pkcs11provider",
  "securitykeyprovider",
  "addkeystoagent",
  "preferredauthentications",
]
const listSettings = new Set(["userknownhostsfile", "globalknownhostsfile"])
const restOfLineSettings = new Set([
  "proxycommand",
  "proxyjump",
  "knownhostscommand",
  "hostkeyalgorithms",
  "kexalgorithms",
  "ciphers",
  "macs",
  "pubkeyacceptedalgorithms",
])

const configLine = (name: string, value: string): string => {
  if (listSettings.has(name) || restOfLineSettings.has(name)) {
    return `  ${name} ${value}`
  }
  return /\s/.test(value)
    ? `  ${name} "${value.replace(/"/g, '\\"')}"`
    : `  ${name} ${value}`
}

const hostOf = (destination: string): string =>
  destination
    .replace(/^ssh:\/\//, "")
    .replace(/^[^@]*@/, "")
    .replace(/:\d+$/, "")

const jumpDestinations = (proxyJump: string | undefined): string[] =>
  !proxyJump || proxyJump === "none"
    ? []
    : proxyJump
        .split(",")
        .map((hop) => hop.trim())
        .filter(Boolean)
        .map((hop) =>
          hop.includes(":") && !hop.startsWith("[") ? `ssh://${hop}` : hop,
        )

/**
 * One ssh configuration for the deploy that keeps the user's route (jump hosts,
 * agent socket, host-key and keepalive settings, as `ssh -G` resolves them) but not
 * the user's identities for the target: the target's block holds no IdentityFile,
 * CertificateFile or other login setting, so only the identity options passed on the
 * command line are offered. Jump hosts keep their own login settings. The file is read
 * by the jump hosts' ssh as well, so each hop gets its own block.
 */
const buildIsolatedConfig = async (
  sshCommand: string,
  destination: string,
): Promise<string> => {
  const blocks: string[] = []
  const seen = new Set<string>()
  const addHost = async (spec: string, isTarget: boolean): Promise<void> => {
    const host = hostOf(spec)
    if (seen.has(host)) return
    seen.add(host)
    const resolved = await resolveSsh(sshCommand, spec)
    const names = isTarget
      ? routeSettings
      : [...routeSettings, ...jumpLoginSettings]
    const lines = [`Host ${host}`]
    for (const name of names) {
      for (const value of resolved.get(name) ?? []) {
        // "none" for these means the setting is absent; for the others it is a value
        // (IdentityFile none turns the default identities off).
        if (value === "none" && ["proxyjump", "proxycommand"].includes(name)) {
          continue
        }
        lines.push(configLine(name, value))
      }
    }
    blocks.push(lines.join("\n"))
    for (const hop of jumpDestinations(resolved.get("proxyjump")?.[0])) {
      await addHost(hop, false)
    }
  }
  await addHost(destination, true)
  return `${blocks.join("\n")}\n`
}

type Isolation = { destination: string; sshCommand?: string }

/**
 * Hands `use` the ssh options for the operator keys and a way to pick one.
 *
 * The options carry a private ssh configuration (`-F`) built from `ssh -G` for
 * `destination`: the route and agent as the user configured them, none of the user's
 * own identities for the target, and exactly the public identity files of the keys
 * (IdentitiesOnly makes ssh offer only the matching agent keys; no private key is
 * read or exported). A long list can use up the server's MaxAuthTries on keys the
 * host does not know before it reaches the one it does, or its password fallback,
 * so `select(login)` tries the keys one per fresh connection, in list order, and
 * returns the options for the first that `login` accepts. When none is accepted
 * it returns the first key alone, so a host that still takes a password gets one
 * rejected key and then the password. The files live in a private temp directory
 * removed when `use` finishes.
 *
 * Probes open a fresh connection each time; the deploy's options add a
 * ControlPath inside the private directory, so only a connection this deploy
 * opened with the selected key can answer for it.
 */
const withSshPublicKeyIdentities = async <T>(
  keys: ReadonlyArray<string>,
  preferredAuthentications: string,
  use: (
    sshCommonArgs: string,
    select: (
      login: (sshCommonArgs: string) => Promise<boolean>,
    ) => Promise<SshIdentity>,
  ) => Promise<T>,
  { destination, sshCommand = "ssh" }: Isolation,
): Promise<T> => {
  await assertAnsibleHonoursSelection()
  const configText = await buildIsolatedConfig(sshCommand, destination)
  const directory = await mkdtemp(join(tmpdir(), "operator-keys-"))
  // Kept short and under /tmp: a unix socket path is limited to about 104 bytes
  // and macOS's own temp directory is already half of that.
  const controlDirectory = await mkdtemp(
    join(existsSync("/tmp") ? "/tmp" : tmpdir(), "ssh-cp-"),
  )
  try {
    const configPath = join(directory, "ssh_config")
    await writeFile(configPath, configText, { mode: 0o600 })
    const identityFiles: string[] = []
    for (const [index, key] of keys.entries()) {
      const keyPath = join(directory, `operator-${index + 1}.pub`)
      await writeFile(keyPath, `${key}\n`, { mode: 0o600 })
      identityFiles.push(keyPath)
    }
    const argsFor = (paths: string[]): string =>
      `-F ${configPath} -o PreferredAuthentications=${preferredAuthentications} -o IdentitiesOnly=yes ${paths.map((path) => `-o IdentityFile=${path}`).join(" ")}`
    // Only the deploy's options carry the socket path: a probe must not share any
    // connection.
    const forDeploy = (paths: string[]): string =>
      `${argsFor(paths)} -o ControlPath=${controlDirectory}/%C`
    const select = async (
      login: (sshCommonArgs: string) => Promise<boolean>,
    ): Promise<SshIdentity> => {
      for (const path of identityFiles) {
        if (await login(argsFor([path]))) {
          return { sshCommonArgs: forDeploy([path]), found: true }
        }
      }
      return {
        sshCommonArgs: forDeploy(identityFiles.slice(0, 1)),
        found: false,
      }
    }
    return await use(forDeploy(identityFiles), select)
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(controlDirectory, { recursive: true, force: true })
  }
}

export {
  probeSshLogin,
  ansibleKeyList,
  encodeSshPublicKeysForPowerShell,
  withSshPublicKeyIdentities,
  SshPublicKeyError,
  joinSshPublicKeys,
  parseSshPublicKeyFields,
  parseSshPublicKeys,
}
