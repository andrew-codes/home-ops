import { isIPv4 } from "node:net"
import { execFile, spawn } from "node:child_process"
import { createHash, createPublicKey } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import net from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir, userInfo } from "node:os"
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

const runTogetherKey = new RegExp(
  `(?:${[...keyTypes].map((type) => type.replace(/[.]/g, "\\.")).join("|")})[ \\t]+AAAA`,
  "g",
)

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
  // Editors that fold line breaks (the 1Password app's field editor did) leave several
  // keys on one line, joined by spaces or by nothing. The first would be authorized and
  // the rest silently dropped, so a line that starts as a key and holds a second key type followed by key data stops
  // the run (an options prefix is still refused as not a key);
  // a line is never split on a guess.
  if (
    keyTypes.has(text.split(/[ \t]/)[0]) &&
    [...text.matchAll(runTogetherKey)].some((found) => found.index > 0)
  ) {
    throw new SshPublicKeyError(
      field,
      number,
      "the line holds more than one key run together; put each key on its own line",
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
 * runPlaybook's secretVars are never templated, so it hands each line over as
 * the plain text inside the wrapper.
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
  /**
   * The deploy play's own Ansible variables: `ansible_ssh_common_args` and the
   * settings that keep every command and transfer on those options. Pass them as
   * extra vars to the play that deploys to the selected host.
   */
  ansibleVars: Record<string, string>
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

const output = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input?: string,
): Promise<string | undefined> =>
  new Promise((resolve, reject) => {
    const child = execFile(command, args, { env }, (error, stdout) =>
      resolve(error ? undefined : String(stdout)),
    )
    // A command that exits before it reads its input breaks the pipe. Its exit status, above, is its answer.
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") {
        reject(error)
      }
    })
    child.stdin?.end(input)
  })

const identityFileOf = (sshCommonArgs: string): string | undefined =>
  /IdentityFile=(\S+)/.exec(sshCommonArgs)?.[1]

const blobOf = (publicKeyLine: string): Buffer =>
  Buffer.from(publicKeyLine.trim().split(/\s+/)[1] ?? "", "base64")

/** The fingerprint ssh prints for a key blob, such as `SHA256:...`. */
const fingerprintOf = (blob: Buffer): string =>
  `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`

/**
 * The public half of an identity file: the file itself when it is a `.pub`, else
 * its `.pub` sibling.
 */
const publicHalfOf = (identityFile: string): string =>
  identityFile.endsWith(".pub") ? identityFile : `${identityFile}.pub`

/**
 * Reads ssh's `-v` log of a finished authentication: the fingerprint of the key
 * the server accepted last (the target's login follows any jump host's), or
 * undefined when ssh did not authenticate with a public key.
 */
const acceptedFingerprint = (log: string): string | undefined => {
  if (!/Authenticated to .* using "publickey"/.test(log)) return undefined
  const accepted = [...log.matchAll(/Server accepts key: .*?(SHA256:\S+)/g)]
  return accepted[accepted.length - 1]?.[1]
}

/**
 * Whether one fresh, non-interactive connection to `destination` (user@host) logs
 * in with the one identity in `sshCommonArgs`. It never shares a connection; a
 * rejected key, no route or a locked agent read as "no". The login counts only
 * when the key the server accepted is the selected one, as ssh's own log shows by
 * fingerprint. It trusts every host key and writes no known_hosts entry, unless
 * host key options lead `sshCommonArgs`, as withSshPublicKeyIdentities puts them
 * for `hostKey` or `hostKeyArgs`: ssh keeps the first value of an option.
 */
const probeSshLogin = async (
  destination: string,
  sshCommonArgs: string,
  {
    connectTimeoutSeconds = 5,
    sshCommand = "ssh",
  }: { connectTimeoutSeconds?: number; sshCommand?: string } = {},
): Promise<boolean> => {
  const selectedFile = identityFileOf(sshCommonArgs)
  if (selectedFile === undefined) {
    throw new Error("The ssh options do not name the identity file to try.")
  }
  const selected = fingerprintOf(
    blobOf(readFileSync(publicHalfOf(selectedFile), "utf8")),
  )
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
      "FingerprintHash=sha256",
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
  return probe.ok && acceptedFingerprint(probe.stderr) === selected
}

const agentFailure = Buffer.from([0, 0, 0, 1, 5])
const frameOf = (body: Buffer): Buffer => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length)
  return Buffer.concat([length, body])
}

/** One request and its reply on a fresh connection to the agent at `socket`. */
const askAgent = (socket: string, request: Buffer): Promise<Buffer> =>
  new Promise((resolve) => {
    let received = Buffer.alloc(0)
    const connection = net.connect(socket)
    // A closed socket without a full reply must still answer ssh, which then moves on.
    connection.on("error", () => resolve(agentFailure))
    connection.on("close", () => resolve(agentFailure))
    connection.on("data", (chunk) => {
      received = Buffer.concat([received, chunk])
      if (
        received.length >= 4 &&
        received.length >= 4 + received.readUInt32BE(0)
      ) {
        connection.destroy()
        resolve(received.subarray(0, 4 + received.readUInt32BE(0)))
      }
    })
    connection.write(request)
  })

/** The agent's identities reply cut down to the one key `blob`. */
const onlyKeyOf = (reply: Buffer, blob: Buffer): Buffer => {
  const empty = frameOf(Buffer.from([12, 0, 0, 0, 0]))
  if (reply.length < 9 || reply[4] !== 12) return empty
  let offset = 9
  for (let n = reply.readUInt32BE(5); n > 0; n--) {
    const start = offset
    const keyLength = reply.readUInt32BE(offset)
    const key = reply.subarray(offset + 4, offset + 4 + keyLength)
    offset += 4 + keyLength
    offset += 4 + reply.readUInt32BE(offset)
    if (key.equals(blob)) {
      const entry = reply.subarray(start, offset)
      return frameOf(Buffer.concat([Buffer.from([12, 0, 0, 0, 1]), entry]))
    }
  }
  return empty
}

/**
 * An ssh-agent on a private socket that lists only the key `blob` and forwards
 * its signing to the agent at `upstream` (none: it lists nothing). ssh offers
 * agent keys in the agent's own order, so with this agent the selected key is the
 * only one the agent can put ahead of the identity files.
 */
const startKeyAgent = async (
  socket: string,
  upstream: string | undefined,
  blob: Buffer,
): Promise<{ close: () => Promise<void> }> => {
  const open = new Set<net.Socket>()
  const server = net.createServer((connection) => {
    open.add(connection)
    connection.once("close", () => open.delete(connection))
    let pending: Buffer = Buffer.alloc(0)
    let queue = Promise.resolve()
    connection.on("error", () => connection.destroy())
    connection.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk])
      while (
        pending.length >= 4 &&
        pending.length >= 4 + pending.readUInt32BE(0)
      ) {
        const request = pending.subarray(0, 4 + pending.readUInt32BE(0))
        pending = pending.subarray(request.length)
        queue = queue.then(async () => {
          const type = request[4]
          let reply: Buffer = agentFailure
          try {
            if (upstream !== undefined && type === 11) {
              reply = onlyKeyOf(await askAgent(upstream, request), blob)
            } else if (type === 11) {
              reply = onlyKeyOf(agentFailure, blob)
            } else if (upstream !== undefined && type === 13) {
              const keyLength = request.readUInt32BE(5)
              if (request.subarray(9, 9 + keyLength).equals(blob)) {
                reply = await askAgent(upstream, request)
              }
            }
          } catch {
            // A malformed reply from the user's agent answers as a failure, not a crash.
            reply = agentFailure
          }
          connection.write(reply)
        })
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socket, resolve)
  })
  return {
    // server.close waits for clients; a lingering ssh must not hold the deploy's cleanup.
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        open.forEach((connection) => connection.destroy())
      }),
  }
}

/**
 * What ssh would use for `destination`: the agent socket its configuration names
 * (the environment's when it names none) and the identity files it lists.
 */
const configuredFor = async (
  sshCommand: string,
  destination: string,
  directHostKeyArgs?: ReadonlyArray<string>,
): Promise<{ agent: string | undefined; identityFiles: string[] }> => {
  const { ok, stdout } = await run(
    sshCommand,
    ["-G", ...(directHostKeyArgs ?? []), destination],
    10_000,
  )
  const lines = ok ? stdout.split("\n") : []
  const values = (name: string): string[] =>
    lines
      .filter((line) => line.toLowerCase().startsWith(`${name} `))
      .map((line) => line.slice(name.length + 1).trim())
  if (directHostKeyArgs) {
    if (!ok)
      throw new Error(
        "Could not confirm a direct SSH connection from the SSH configuration.",
      )
    if (
      [...values("proxyjump"), ...values("proxycommand")].some(
        (value) => value.toLowerCase() !== "none",
      )
    ) {
      throw new Error(
        "This operation requires a direct SSH connection; the configured ProxyJump or ProxyCommand is outside its scope.",
      )
    }
  }
  const named = values("identityagent")[0]
  let agent: string | undefined
  if (named === undefined || named === "SSH_AUTH_SOCK") {
    agent = process.env.SSH_AUTH_SOCK
  } else if (named.startsWith("$")) {
    agent = process.env[named.slice(1)]
  } else if (named.toLowerCase() !== "none") {
    agent = named
  }
  // ssh -G prints identity files as written; OpenSSH expands ~ and %d (the account's
  // home, not $HOME) only when it connects.
  const home = userInfo().homedir
  const identityFiles = values("identityfile").map((file) =>
    file.startsWith("~/")
      ? join(home, file.slice(2))
      : file.replace(/%d/g, home),
  )
  return { agent: agent || undefined, identityFiles }
}

const directSshConfiguration = (
  destination: string,
  hostKeyArgs: ReadonlyArray<string>,
  sshCommand = "ssh",
) => configuredFor(sshCommand, destination, hostKeyArgs)

/**
 * Asks the agent ssh uses for one signature by this key before the first sign-in, so that 1Password shows
 * its approval at once: a sign-in that waits on an unseen prompt times out. Does nothing when the agent
 * does not hold the key, as with a key file or in a job with its own agent.
 */
const requestSigning = async (
  destination: string,
  publicKey: string,
): Promise<void> => {
  const { agent } = await configuredFor("ssh", destination)
  if (!agent) {
    return
  }
  const env = { ...process.env, SSH_AUTH_SOCK: agent }
  const held = await output("ssh-add", ["-L"], env)
  if (!held?.includes(publicKey.split(" ")[1]!)) {
    return
  }
  const folder = await mkdtemp(join(tmpdir(), "ssh-sign-"))
  try {
    const file = join(folder, "key.pub")
    await writeFile(file, `${publicKey}\n`, { mode: 0o600 })
    const signature = await output(
      "ssh-keygen",
      ["-Y", "sign", "-f", file, "-n", "home-ops"],
      env,
      "home-ops sign-in\n",
    )
    if (signature === undefined) {
      throw new Error(
        "The signing request was not approved, so nothing signs in. Approve it in 1Password and run it again.",
      )
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

type Connection = { close: () => Promise<void> }

/**
 * Opens the one ssh connection the deploy's commands and file transfers share: a
 * control master that logs in with the isolated options in `identityArgs` (the
 * selected key alone), so every later session multiplexed over `controlPath` is
 * that login. Throws unless the server accepted the key with `fingerprint`.
 */
const openConnection = async (
  sshCommand: string,
  destination: string,
  identityArgs: string[],
  controlPath: string,
  fingerprint: string,
): Promise<Connection> => {
  const child = spawn(
    sshCommand,
    [
      "-M",
      "-N",
      "-v",
      "-o",
      "FingerprintHash=sha256",
      ...identityArgs,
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
  if (acceptedFingerprint(log) !== fingerprint) {
    await close()
    throw new Error(
      `The server accepted a different key than the selected one for ${destination}, so the deploy would not be tied to it.`,
    )
  }
  return { close }
}

/**
 * What a job of the reviewed list (scripts/bin/home-ops-jobs.json) is given to log in to its one
 * machine: the known_hosts file the launcher wrote from 1Password, and the public half of the only
 * key in the job's agent. Undefined in every other run, which keeps to the account's own files.
 */
const jobLogin = (): { knownHostsFile: string; keys: string[] } | undefined => {
  const knownHostsFile = process.env.HOME_OPS_KNOWN_HOSTS
  const identity = process.env.HOME_OPS_IDENTITY
  if (!knownHostsFile && !identity) return undefined
  // With one of them alone, the other check would fall back to the account's own file.
  if (!knownHostsFile || !identity) {
    throw new Error(
      "A job's login needs both HOME_OPS_KNOWN_HOSTS and HOME_OPS_IDENTITY.",
    )
  }
  return {
    knownHostsFile,
    keys: parseSshPublicKeys(
      "HOME_OPS_IDENTITY",
      readFileSync(identity, "utf8"),
    ),
  }
}

/** Check only the saved server key for this address. Even a successful login must not update it. */
const existingHostKeyArgs = (
  host: string,
  file = join(homedir(), ".ssh", "known_hosts"),
  port = 22,
): string[] => {
  if (!net.isIP(host))
    throw new Error("The verified SSH destination must be an IP address.")
  return [
    "-o",
    `HostName=${host}`,
    "-o",
    `HostKeyAlias=${host}`,
    "-o",
    `Port=${port}`,
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${file}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "KnownHostsCommand=none",
    "-o",
    "VerifyHostKeyDNS=no",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "CheckHostIP=no",
    "-o",
    "HashKnownHosts=no",
    "-o",
    "HostKeyAlgorithms=-*-cert-v01@openssh.com",
  ]
}

const hostOf = (destination: string): string =>
  destination.slice(destination.lastIndexOf("@") + 1)

/** One public host key line: its type and base64 blob, any comment dropped. */
const parseHostKey = (text: string): string => {
  const match =
    /^(ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp\d+)\s+([A-Za-z0-9+/]+={0,2})(?:\s.*)?$/.exec(
      text.trim(),
    )
  if (!match) {
    throw new Error(
      "The host key is not one public key line (ssh-ed25519 AAAA...).",
    )
  }
  return `${match[1]} ${match[2]}`
}

type Isolation = {
  destination: string
  sshCommand?: string
  /**
   * The verified public host key (`ssh-ed25519 AAAA...`) of the destination. With it every
   * connection of the deploy, the probe, the shared master and Ansible's own, refuses any
   * other key, and a node whose key changed is refused until the new key is verified.
   */
  hostKey?: string
  /**
   * Instead of `hostKey`, the ssh `-o` options that decide host key trust, for a deploy
   * that keeps its own store of host keys. They take the place of the pin's options:
   * they lead every option list, the probe's, the shared master's and Ansible's own.
   */
  hostKeyArgs?: ReadonlyArray<string>
  direct?: boolean
}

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
 * Hands `use` a way to pick the operator key to deploy with.
 *
 * A long list can use up the server's MaxAuthTries on keys the host does not know
 * before it reaches the one it does, so `select(login)` tries the keys one per
 * fresh connection, in list order (`login` runs the probe with that key's options).
 * Each key's options put it first for the target: IdentitiesOnly, a private agent
 * socket that lists just that key and forwards its signing to the user's agent
 * (so the user's other agent keys are not offered), certificate algorithms off,
 * and, when the user's configuration names that key's private file, that file by
 * its name. The user's routing stays in effect unless `direct` requires no proxy.
 * `hostKey` and `hostKeyArgs` override the default host verification options.
 * A configured key file can still be tried after the selected key; that login never counts, because the
 * probe and the first connection check the accepted key's fingerprint. A later
 * reconnect is not checked, but it tries the selected key first. For the first
 * key that logs in, the deploy also opens one control-master connection and
 * multiplexes its commands and
 * transfers over it. When no key logs in, the deploy gets password options if
 * `preferredAuthentications` allows a password (the Proxmox first run) and
 * otherwise the first key's options, which fail on their own.
 *
 * The key files, the agent socket, the connection and their directories end
 * when `use` finishes.
 */
const withSshPublicKeyIdentities = async <T>(
  keys: ReadonlyArray<string>,
  preferredAuthentications: string,
  use: (
    select: (
      login: (sshCommonArgs: string) => Promise<boolean>,
    ) => Promise<SshIdentity>,
  ) => Promise<T>,
  {
    destination,
    sshCommand = "ssh",
    hostKey,
    hostKeyArgs,
    direct = false,
  }: Isolation,
): Promise<T> => {
  if (hostKey !== undefined && hostKeyArgs !== undefined) {
    throw new Error("Give the host key or the host key options, not both.")
  }
  // sshCommonArgs travel as one string that Ansible and the probe split at blanks.
  if (hostKeyArgs?.some((arg) => /\s/.test(arg))) {
    throw new Error(
      "A host key option holds a blank, which the ssh options cannot carry.",
    )
  }
  const directory = await optionFolder("operator-keys-")
  // A unix socket path is limited to 104 characters on macOS, and this folder, the
  // socket's name and the suffix ssh adds to it take 33. macOS's own temp directory
  // leaves room for them; under a longer one the sockets go to /tmp.
  const controlDirectory = await optionFolder("ssh-cp-", 70)
  const controlPath = join(controlDirectory, "m")
  const agentSocket = join(controlDirectory, "a")
  let connection: Connection | undefined
  let agent: { close: () => Promise<void> } | undefined
  const stop = async () => {
    await connection?.close()
    await agent?.close()
    connection = undefined
    agent = undefined
    await rm(agentSocket, { force: true })
  }
  try {
    const identityFiles: string[] = []
    for (const [index, key] of keys.entries()) {
      const keyPath = join(directory, `operator-${index + 1}.pub`)
      await writeFile(keyPath, `${key}\n`, { mode: 0o600 })
      identityFiles.push(keyPath)
    }
    // ssh keeps the first value of an option, so these lead every option list below and
    // outrank the "no" that the probe, the master and Ansible add after them.
    let pinArgs: string[] = [...(hostKeyArgs ?? [])]
    if (hostKey !== undefined) {
      const key = parseHostKey(hostKey)
      const knownHosts = join(directory, "known_hosts")
      await writeFile(knownHosts, `${hostOf(destination)} ${key}\n`, {
        mode: 0o600,
      })
      pinArgs = [
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts}`,
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        // A configured KnownHostsCommand adds trusted keys on top of the pin file.
        "-o",
        "KnownHostsCommand=none",
        "-o",
        "VerifyHostKeyDNS=no",
      ]
    }
    const verifyHostKey = pinArgs.length > 0
    // `ssh -G` runs what the account's configuration says to run, and with no key nothing it names is used.
    const configured = direct
      ? await directSshConfiguration(destination, pinArgs, sshCommand)
      : keys.length === 0
        ? { agent: undefined, identityFiles: [] }
        : await configuredFor(sshCommand, destination)
    // Keep the route direct if the configuration changes after this read.
    if (direct) pinArgs.push("-o", "ProxyJump=none", "-o", "ProxyCommand=none")
    const pinned = pinArgs.join(" ")
    const passwordMethods = preferredAuthentications
      .split(",")
      .filter((method) => method !== "publickey")
    const varsFor = (sshCommonArgs: string): Record<string, string> => ({
      ...(verifyHostKey ? { ansible_host_key_checking: "true" } : {}),
      ansible_ssh_common_args: sshCommonArgs,
      ansible_ssh_executable: sshCommand,
      ansible_ssh_args: "-C -o ControlMaster=auto -o ControlPersist=60s",
      ansible_ssh_extra_args: "",
      ansible_sftp_extra_args: "",
      ansible_scp_extra_args: "",
      // Ansible turns an empty value into the working directory, so name a path no key is in.
      ansible_ssh_private_key_file: "/dev/null",
    })
    /** The ssh options that offer this key and no other identity. */
    const identityArgsFor = (index: number): string[] => {
      const blob = blobOf(keys[index])
      // A configured private file for this very key keeps working under its name.
      const own = configured.identityFiles.find((file) => {
        try {
          return (
            !/\s/.test(file) &&
            blobOf(readFileSync(publicHalfOf(file), "utf8")).equals(blob)
          )
        } catch {
          return false
        }
      })
      return [
        ...pinArgs,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        `IdentityAgent=${agentSocket}`,
        "-o",
        "PubkeyAcceptedAlgorithms=-*-cert-v01@openssh.com",
        "-o",
        `IdentityFile=${own ?? identityFiles[index]}`,
        "-o",
        "PreferredAuthentications=publickey",
      ]
    }
    const select = async (
      login: (sshCommonArgs: string) => Promise<boolean>,
    ): Promise<SshIdentity> => {
      await stop()
      for (const [index, key] of keys.entries()) {
        const blob = blobOf(key)
        agent = await startKeyAgent(agentSocket, configured.agent, blob)
        const identityArgs = identityArgsFor(index)
        const args = identityArgs.join(" ")
        if (await login(args)) {
          connection = await openConnection(
            sshCommand,
            destination,
            identityArgs,
            controlPath,
            fingerprintOf(blob),
          )
          const sshCommonArgs = `${args} -o ControlPath=${controlPath}`
          return {
            sshCommonArgs,
            ansibleVars: varsFor(sshCommonArgs),
            found: true,
          }
        }
        await stop()
      }
      if (passwordMethods.length > 0) {
        const sshCommonArgs =
          `${pinned} -o PubkeyAuthentication=no -o PreferredAuthentications=${passwordMethods.join(",")} -o ControlPath=${controlPath}`.trim()
        return {
          sshCommonArgs,
          ansibleVars: varsFor(sshCommonArgs),
          found: false,
        }
      }
      agent = await startKeyAgent(
        agentSocket,
        configured.agent,
        blobOf(keys[0]),
      )
      const sshCommonArgs = `${identityArgsFor(0).join(" ")} -o ControlPath=${controlPath}`
      return {
        sshCommonArgs,
        ansibleVars: varsFor(sshCommonArgs),
        found: false,
      }
    }
    return await use(select)
  } finally {
    await stop()
    await rm(directory, { recursive: true, force: true })
    await rm(controlDirectory, { recursive: true, force: true })
  }
}

/**
 * A password login to `destination` (user@host) that sends the password only to the machine holding
 * `hostKey`. `use` gets Ansible's ssh options for runPlaybook's vars; the password itself goes in its
 * secretVars as ansible_password. The connections share a socket in a private directory, so no
 * connection another run opened without the key is reused. Ansible hands the password to ssh through
 * sshpass and a pipe: its default since ansible-core 2.19 puts it in a /dev/shm segment, which a run
 * ended by kill -9 leaves there until the computer restarts.
 */
const withPinnedPasswordLogin = async <T>(
  destination: string,
  hostKey: string,
  use: (ansibleVars: Record<string, string>) => Promise<T>,
): Promise<T> =>
  withSshPublicKeyIdentities(
    [],
    "password",
    async (select) => {
      const { ansibleVars } = await select(async () => false)
      return use({ ...ansibleVars, ansible_ssh_password_mechanism: "sshpass" })
    },
    { destination, hostKey },
  )

/**
 * The authorized_keys line that lets firstmate's own key for one machine sign in, from firstmate's
 * address alone, exactly as scripts/bin/set-up-firstmate-keys writes it. Undefined while that
 * command has not saved the key. Any other failed read throws, so that a deploy which writes the
 * whole key list, or takes a snapshot, never drops the key.
 */
const firstmateKeyLine = async (
  get: (name: string) => Promise<string>,
  machine: string,
): Promise<string | undefined> => {
  const name = `${machine}-firstmate-ssh/public key`
  let key: string
  try {
    key = await get(name)
  } catch (error) {
    if (/isn't an item/.test(String(error))) return undefined
    throw error
  }
  const keys = parseSshPublicKeys(name, key)
  const [type, data] = keys[0]!.split(" ")
  if (keys.length !== 1 || type !== "ssh-ed25519") {
    throw new SshPublicKeyError(name, undefined, "holds no one ed25519 key")
  }
  const source = (await get("firstmate-vm/ip")).trim()
  if (!isIPv4(source)) {
    throw new SshPublicKeyError(
      "firstmate-vm/ip",
      undefined,
      "must be an IPv4 address",
    )
  }
  return `restrict,from="${source}" ${type} ${data} home-ops-firstmate:${machine}`
}

export {
  firstmateKeyLine,
  configuredFor,
  directSshConfiguration,
  existingHostKeyArgs,
  jobLogin,
  withPinnedPasswordLogin,
  parseHostKey,
  probeSshLogin,
  requestSigning,
  ansibleKeyList,
  encodeSshPublicKeysForPowerShell,
  withSshPublicKeyIdentities,
  SshPublicKeyError,
  joinSshPublicKeys,
  parseSshPublicKeyFields,
  parseSshPublicKeys,
}
