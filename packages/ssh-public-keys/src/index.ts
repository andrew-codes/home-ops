import { execFile, spawn } from "node:child_process"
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
  /** The ssh options for the deploy, bound to the connection `select` opened. */
  sshCommonArgs: string
  /** Whether a listed key logged in on a fresh connection. */
  found: boolean
}

const run = (
  command: string,
  args: string[],
  timeout: number,
): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout, env: process.env },
      (error, stdout, stderr) =>
        resolve({ ok: error === null, stdout: String(stdout), stderr }),
    )
  })

const identityFileOf = (sshCommonArgs: string): string | undefined =>
  /IdentityFile=(\S+)/.exec(sshCommonArgs)?.[1]

/**
 * Reads ssh's `-v` log of a finished authentication: the identity file the server
 * accepted last (the target's login follows any jump host's), or undefined when ssh
 * did not authenticate with a public key.
 */
const acceptedIdentity = (log: string): string | undefined => {
  if (!/Authenticated to .* using "publickey"/.test(log)) return undefined
  const accepted = [...log.matchAll(/Server accepts key: (\S+)/g)]
  return accepted[accepted.length - 1]?.[1]
}

/**
 * Whether one fresh, non-interactive connection to `destination` (user@host) logs
 * in with the one public identity file in `sshCommonArgs`. Trusts no host key,
 * writes no known_hosts entry and never shares a connection; a rejected key, no
 * route or a locked agent read as "no".
 *
 * The user's own ssh configuration still applies, so it may offer more identities
 * for the destination. They are only ever tried after the selected one; the login
 * counts only when the server accepted the selected identity, as ssh's own log
 * shows, so a key outside the list never answers for it.
 */
const probeSshLogin = async (
  destination: string,
  sshCommonArgs: string,
  {
    connectTimeoutSeconds = 5,
    sshCommand = "ssh",
  }: { connectTimeoutSeconds?: number; sshCommand?: string } = {},
): Promise<boolean> => {
  const selected = identityFileOf(sshCommonArgs)
  if (selected === undefined) {
    throw new Error("The ssh options do not name the identity file to try.")
  }
  // A probe shares no connection, so the deploy's own ControlPath is left out.
  const tokens = sshCommonArgs.split(/\s+/).filter(Boolean)
  const args = tokens.filter(
    (token, index) =>
      !/^ControlPath=/i.test(token) &&
      !(token === "-o" && /^ControlPath=/i.test(tokens[index + 1] ?? "")),
  )
  const probe = await run(
    sshCommand,
    [
      ...args,
      "-v",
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
      destination,
      "exit",
    ],
    (connectTimeoutSeconds + 10) * 1000,
  )
  return probe.ok && acceptedIdentity(probe.stderr) === selected
}

type Connection = { close: () => Promise<void> }

/**
 * Opens the one ssh connection the deploy's commands and file transfers share: a
 * control master that logs in with `identityFile` only, so every later session
 * multiplexed over `controlPath` is that login. Throws unless the server accepted
 * that identity.
 */
const openConnection = async (
  sshCommand: string,
  destination: string,
  identityFile: string,
  controlPath: string,
): Promise<Connection> => {
  const child = spawn(
    sshCommand,
    [
      "-M",
      "-N",
      "-v",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      `IdentityFile=${identityFile}`,
      "-o",
      "PreferredAuthentications=publickey",
      "-o",
      `ControlPath=${controlPath}`,
      "-o",
      "ControlPersist=no",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      // The deploy runs with Ansible's host key checking off; the connection it
      // shares must not be stricter than the one it replaces.
      "-o",
      "StrictHostKeyChecking=no",
      destination,
    ],
    { stdio: ["ignore", "ignore", "pipe"], env: process.env },
  )
  let log = ""
  child.stderr.on("data", (chunk) => {
    log += String(chunk)
  })
  const exited = new Promise<void>((resolve) => child.once("close", resolve))
  const close = async () => {
    child.kill()
    await exited
  }
  const deadline = Date.now() + 30_000
  while (!existsSync(controlPath) || !/Authenticated to /.test(log)) {
    if (child.exitCode !== null || Date.now() > deadline) {
      await close()
      throw new Error(
        `Could not open the deploy's ssh connection to ${destination} with the selected key.`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (acceptedIdentity(log) !== identityFile) {
    await close()
    throw new Error(
      `The server accepted a different key than the selected one for ${destination}, so the deploy would not be tied to it.`,
    )
  }
  return { close }
}

/**
 * Ansible settings that would send a command or transfer over another connection or
 * log in some other way. They are set for the deploy's own run, so they win over
 * `ansible.cfg` and the user's environment; inventory or host variables still rank
 * above them and must not set them.
 */
const deployAnsibleSettings = (sshCommand: string): Record<string, string> => ({
  ANSIBLE_TRANSPORT: "ssh",
  ANSIBLE_SSH_EXECUTABLE: sshCommand,
  ANSIBLE_SSH_ARGS: "-C -o ControlMaster=auto -o ControlPersist=60s",
  ANSIBLE_SSH_EXTRA_ARGS: "",
  ANSIBLE_SFTP_EXTRA_ARGS: "",
  ANSIBLE_SCP_EXTRA_ARGS: "",
  // Ansible turns an empty value into the working directory, so name a path no key is in.
  ANSIBLE_PRIVATE_KEY_FILE: "/dev/null",
})

type Isolation = { destination: string; sshCommand?: string }

/**
 * Hands `use` a way to pick the operator key to deploy with.
 *
 * Authentication is the deploy's own. A long list can use up the server's
 * MaxAuthTries on keys the host does not know before it reaches the one it does, so
 * `select(login)` tries the keys one per fresh connection, in list order (`login`
 * runs the probe with that key's identity file). For the first key that logs in it
 * opens one connection with that key alone and returns options that multiplex the
 * deploy's commands and file transfers over it, so nothing else can log in for the
 * deploy; OpenSSH's own configuration still decides the route, jump hosts, agent
 * and host verification. When no key logs in, the deploy gets password options if
 * `preferredAuthentications` allows a password (the Proxmox first run) and
 * otherwise the first key alone, which fails on its own.
 *
 * The key files go in a private temp directory; the connection, the directory and
 * the Ansible settings above end when `use` finishes.
 */
const withSshPublicKeyIdentities = async <T>(
  keys: ReadonlyArray<string>,
  preferredAuthentications: string,
  use: (
    select: (
      login: (sshCommonArgs: string) => Promise<boolean>,
    ) => Promise<SshIdentity>,
  ) => Promise<T>,
  { destination, sshCommand = "ssh" }: Isolation,
): Promise<T> => {
  const directory = await mkdtemp(join(tmpdir(), "operator-keys-"))
  // Kept short and under /tmp: a unix socket path is limited to about 104 bytes
  // and macOS's own temp directory is already half of that.
  const controlDirectory = await mkdtemp(
    join(existsSync("/tmp") ? "/tmp" : tmpdir(), "ssh-cp-"),
  )
  const controlPath = join(controlDirectory, "m")
  const previous = new Map<string, string | undefined>()
  let connection: Connection | undefined
  try {
    const identityFiles: string[] = []
    for (const [index, key] of keys.entries()) {
      const keyPath = join(directory, `operator-${index + 1}.pub`)
      await writeFile(keyPath, `${key}\n`, { mode: 0o600 })
      identityFiles.push(keyPath)
    }
    const pinned = (path: string, methods: string): string =>
      `-o IdentitiesOnly=yes -o IdentityFile=${path} -o PreferredAuthentications=${methods}`
    const passwordMethods = preferredAuthentications
      .split(",")
      .filter((method) => method !== "publickey")
    for (const [name, value] of Object.entries(
      deployAnsibleSettings(sshCommand),
    )) {
      previous.set(name, process.env[name])
      process.env[name] = value
    }
    const select = async (
      login: (sshCommonArgs: string) => Promise<boolean>,
    ): Promise<SshIdentity> => {
      await connection?.close()
      connection = undefined
      for (const path of identityFiles) {
        if (await login(pinned(path, "publickey"))) {
          connection = await openConnection(
            sshCommand,
            destination,
            path,
            controlPath,
          )
          return {
            sshCommonArgs: `${pinned(path, "publickey")} -o ControlPath=${controlPath}`,
            found: true,
          }
        }
      }
      return {
        sshCommonArgs:
          passwordMethods.length > 0
            ? `-o PubkeyAuthentication=no -o PreferredAuthentications=${passwordMethods.join(",")} -o ControlPath=${controlPath}`
            : `${pinned(identityFiles[0], "publickey")} -o ControlPath=${controlPath}`,
        found: false,
      }
    }
    return await use(select)
  } finally {
    await connection?.close()
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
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
