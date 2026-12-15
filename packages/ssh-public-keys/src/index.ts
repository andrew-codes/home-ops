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
 * ssh which identity files it would use for the destination. When the user's ssh
 * configuration adds any beyond the ones in `sshCommonArgs`, it throws instead of
 * connecting: IdentitiesOnly would still offer those keys too. The user's jump host,
 * agent socket and other routing stay exactly as configured.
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
        `The ssh configuration for ${destination} adds ${extra.length} identity file(s) of its own, which would be offered besides the selected key. Remove them from that host's entry (the agent and jump host settings can stay).`,
      )
    }
    // IdentitiesOnly still offers explicitly configured certificates.
    const certificates = lines.filter((line) => /^certificatefile /i.test(line))
    if (certificates.length > 0) {
      throw new Error(
        `The ssh configuration for ${destination} adds ${certificates.length} certificate file(s) of its own, which would be offered besides the selected key. Remove them from that host's entry.`,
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
 * The deploy runs through Ansible's ssh connection, which adds its own options before
 * these: `ssh_args`, a `control_path` and a `private_key_file` set in ansible.cfg or the
 * environment would offer other keys or reuse another session. They cannot be pinned
 * from here, so a deploy that sets any of them is refused. Without `ansible-config`
 * there is no playbook to run, so nothing is checked.
 */
const assertAnsibleHonoursSelection = async (): Promise<void> => {
  const changed = await run(
    "ansible-config",
    ["dump", "--only-changed", "-t", "connection"],
    30_000,
  )
  if (!changed.ok) return
  const names = [
    ...changed.stdout.matchAll(
      /^(ssh_args|ssh_common_args|ssh_extra_args|control_path|private_key_file)\(/gm,
    ),
  ].map((m) => m[1])
  if (names.length > 0) {
    throw new Error(
      `Ansible's ssh connection sets ${[...new Set(names)].join(", ")}, which can offer keys or reuse a session besides the selected key. Remove it from ansible.cfg and the ANSIBLE_ environment, and put routing in the ssh configuration.`,
    )
  }
}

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
 * The probe opens a fresh connection each time and refuses a host whose ssh
 * configuration adds identity files of its own (see `probeSshLogin`); the deploy
 * reuses only its own connection, whose socket lives in the private directory.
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
): Promise<T> => {
  await assertAnsibleHonoursSelection()
  const directory = await mkdtemp(join(tmpdir(), "operator-keys-"))
  // Ansible shares one ssh connection per host and user from a socket under this
  // directory. Pointing it at a directory of its own means only a connection this
  // deploy opened with the selected key can answer for it, never a session left
  // open by an earlier run or another identity.
  // Kept short and under /tmp: a unix socket path is limited to about 104 bytes
  // and macOS's own temp directory is already half of that.
  const controlDirectory = await mkdtemp(
    join(existsSync("/tmp") ? "/tmp" : tmpdir(), "ssh-cp-"),
  )
  const previousControlDirectory = process.env.ANSIBLE_SSH_CONTROL_PATH_DIR
  process.env.ANSIBLE_SSH_CONTROL_PATH_DIR = controlDirectory
  try {
    const identityFiles: string[] = []
    for (const [index, key] of keys.entries()) {
      const keyPath = join(directory, `operator-${index + 1}.pub`)
      await writeFile(keyPath, `${key}\n`, { mode: 0o600 })
      identityFiles.push(keyPath)
    }
    const argsFor = (paths: string[]): string =>
      `-o PreferredAuthentications=${preferredAuthentications} -o IdentitiesOnly=yes ${paths.map((path) => `-o IdentityFile=${path}`).join(" ")}`
    // Only the deploy's options carry the socket path: a probe must not share any
    // connection, and an ssh_config ControlPath must not answer for the deploy.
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
    if (previousControlDirectory === undefined) {
      delete process.env.ANSIBLE_SSH_CONTROL_PATH_DIR
    } else {
      process.env.ANSIBLE_SSH_CONTROL_PATH_DIR = previousControlDirectory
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
