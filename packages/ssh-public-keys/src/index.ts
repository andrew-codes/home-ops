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

// Length-prefixed fields each key type holds, the type string first.
const blobFields: Record<string, number> = {
  "ssh-ed25519": 2,
  "ssh-rsa": 3,
  "ecdsa-sha2-nistp256": 3,
  "ecdsa-sha2-nistp384": 3,
  "ecdsa-sha2-nistp521": 3,
  "sk-ssh-ed25519@openssh.com": 3,
  "sk-ecdsa-sha2-nistp256@openssh.com": 4,
}

/**
 * The blob is a run of length-prefixed fields that starts with the key type.
 * Requiring the type to match and the fields to end exactly where the data
 * does rejects a truncated or damaged line that would otherwise reach a target.
 */
const blobIsKey = (data: string, type: string): boolean => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) {
    return false
  }
  const blob = Buffer.from(data, "base64")
  const fields: string[] = []
  let offset = 0
  while (offset + 4 <= blob.length) {
    const length = blob.readUInt32BE(offset)
    if (offset + 4 + length > blob.length) {
      return false
    }
    fields.push(
      blob.subarray(offset + 4, offset + 4 + length).toString("latin1"),
    )
    offset += 4 + length
  }
  return (
    offset === blob.length &&
    fields[0] === type &&
    fields.length === blobFields[type]
  )
}

const identity = (key: string): string => key.split(" ").slice(0, 2).join(" ")

const parseLine = (field: string, number: number, text: string): string => {
  const match = /^(\S+)[ \t]+(\S+)(?:[ \t]+(.*))?$/.exec(text)
  if (!match || !keyTypes.has(match[1]) || !blobIsKey(match[2], match[1])) {
    throw new SshPublicKeyError(
      field,
      number,
      "not an OpenSSH public key (expected: <type> <base64 key> [comment])",
    )
  }
  const comment = match[3]?.trim()
  // Ansible and Jinja templates render the key lines, so a comment holding a
  // template marker would be evaluated on the target instead of copied.
  if (comment && /\{[{%#]/.test(comment)) {
    throw new SshPublicKeyError(
      field,
      number,
      "the comment holds a template marker ({{, {% or {#)",
    )
  }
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

/** For consumers that take one string, such as a Terraform variable. */
const joinSshPublicKeys = (keys: ReadonlyArray<string>): string =>
  keys.join("\n")

/**
 * Builds the ssh options that offer exactly the operator keys: IdentitiesOnly
 * plus one public identity file per key makes ssh offer only the matching agent
 * keys, so a deploy never exhausts MaxAuthTries on other keys, and no private
 * key is read or exported. The files live in a private temp directory removed
 * when `use` finishes.
 */
const withSshPublicKeyIdentities = async <T>(
  keys: ReadonlyArray<string>,
  preferredAuthentications: string,
  use: (sshCommonArgs: string) => Promise<T>,
): Promise<T> => {
  const directory = await mkdtemp(join(tmpdir(), "operator-keys-"))
  try {
    const identityOptions: string[] = []
    for (const [index, key] of keys.entries()) {
      const keyPath = join(directory, `operator-${index + 1}.pub`)
      await writeFile(keyPath, `${key}\n`, { mode: 0o600 })
      identityOptions.push(`-o IdentityFile=${keyPath}`)
    }
    return await use(
      `-o PreferredAuthentications=${preferredAuthentications} -o IdentitiesOnly=yes ${identityOptions.join(" ")}`,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export {
  encodeSshPublicKeysForPowerShell,
  withSshPublicKeyIdentities,
  SshPublicKeyError,
  identity as sshPublicKeyIdentity,
  joinSshPublicKeys,
  parseSshPublicKeyFields,
  parseSshPublicKeys,
}
