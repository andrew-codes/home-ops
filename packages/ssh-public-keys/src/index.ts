import { execFile } from "node:child_process"
import { createPublicKey } from "node:crypto"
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

/**
 * Whether one fresh, non-interactive connection to `destination` (user@host) logs
 * in with `sshCommonArgs`. Trusts no host key and writes no known_hosts entry; any
 * failure (no route, rejected key, locked agent) reads as "no".
 */
const probeSshLogin = (
  destination: string,
  sshCommonArgs: string,
  { connectTimeoutSeconds = 5, sshCommand = "ssh" } = {},
): Promise<boolean> =>
  new Promise((resolve) => {
    execFile(
      sshCommand,
      [
        ...sshCommonArgs.split(/\s+/).filter(Boolean),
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
      { timeout: (connectTimeoutSeconds + 10) * 1000 },
      (error) => resolve(error === null),
    )
  })

/** Settings of the user's ssh configuration that decide how to reach a host. */
const routingOptions = new Set([
  "hostname",
  "port",
  "user",
  "addressfamily",
  "identityagent",
  "proxyjump",
  "proxycommand",
])

/**
 * A minimal ssh configuration for `destination`: only where and how to reach it
 * (address, port, user, proxy and the agent socket) as the user's own
 * configuration resolves them. The user's IdentityFile entries and connection
 * sharing are left out, so a probe or deploy authenticates with the selected
 * key alone on a fresh connection. When ssh cannot resolve the destination the
 * configuration is empty and ssh reads the user's own, as before.
 */
const isolatedSshConfig = (
  destination: string,
  sshCommand: string,
): Promise<string> =>
  new Promise((resolve) => {
    execFile(
      sshCommand,
      ["-G", destination],
      { timeout: 10_000 },
      (error, stdout) => {
        if (error) {
          resolve("")
          return
        }
        const lines = String(stdout)
          .split("\n")
          .filter((line) =>
            routingOptions.has(line.split(" ")[0]?.toLowerCase() ?? ""),
          )
        resolve(lines.length === 0 ? "" : `Host *\n  ${lines.join("\n  ")}\n`)
      },
    )
  })

/**
 * Hands `use` the ssh options for the operator keys and a way to pick one.
 *
 * `sshCommonArgs` offers every key (IdentitiesOnly plus one public identity file
 * per key makes ssh offer only the matching agent keys, and no private key is
 * read or exported). A long list can use up the server's MaxAuthTries on keys the
 * host does not know before it reaches the one it does, or its password fallback,
 * so `select(login)` tries the keys one per fresh connection, in list order, and
 * returns the options for the first that `login` accepts. When none is accepted
 * it returns the first key alone, so a host that still takes a password gets one
 * rejected key and then the password. The files live in a private temp directory
 * removed when `use` finishes.
 *
 * With `destination` (user@host) every connection, the deploy's included, also
 * runs on a minimal ssh configuration that keeps the user's routing and agent but
 * not their IdentityFile entries, and never shares a connection, so only the
 * selected identity can authenticate.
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
  {
    destination,
    sshCommand = "ssh",
  }: { destination?: string; sshCommand?: string } = {},
): Promise<T> => {
  const directory = await mkdtemp(join(tmpdir(), "operator-keys-"))
  try {
    const identityFiles: string[] = []
    for (const [index, key] of keys.entries()) {
      const keyPath = join(directory, `operator-${index + 1}.pub`)
      await writeFile(keyPath, `${key}\n`, { mode: 0o600 })
      identityFiles.push(keyPath)
    }
    let isolation = "-o ControlMaster=no -o ControlPath=none"
    const config = destination
      ? await isolatedSshConfig(destination, sshCommand)
      : ""
    if (config) {
      const configPath = join(directory, "ssh_config")
      await writeFile(configPath, config, { mode: 0o600 })
      isolation = `-F ${configPath} ${isolation}`
    }
    const argsFor = (paths: string[]): string =>
      `${isolation} -o PreferredAuthentications=${preferredAuthentications} -o IdentitiesOnly=yes ${paths.map((path) => `-o IdentityFile=${path}`).join(" ")}`
    const select = async (
      login: (sshCommonArgs: string) => Promise<boolean>,
    ): Promise<SshIdentity> => {
      for (const path of identityFiles) {
        if (await login(argsFor([path]))) {
          return { sshCommonArgs: argsFor([path]), found: true }
        }
      }
      return { sshCommonArgs: argsFor(identityFiles.slice(0, 1)), found: false }
    }
    return await use(argsFor(identityFiles), select)
  } finally {
    await rm(directory, { recursive: true, force: true })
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
