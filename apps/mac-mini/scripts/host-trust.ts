import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

/**
 * The file that holds the Mac's host key on this computer: one file for each address, so no other
 * host's record is in it.
 */
const knownHostsFileFor = (ip: string): string =>
  path.join(homedir(), ".ssh", `mac-mini-${ip}.known_hosts`)

/**
 * Throws when `file` has a blank in its path. Ansible splits the options at blanks, and ssh splits
 * this path even as one argument, so it would keep and check the key in the file at the first part.
 */
const refuseBlank = (file: string): void => {
  if (/\s/.test(file)) {
    throw new Error(
      `The Mac's known hosts file ${file} has a blank in its path, which ssh's options cannot carry.`,
    )
  }
}

/**
 * The per-address file earlier deploys kept under the app's old name, which the first deploy after
 * the rename copies from so the Mac's key is not learned again.
 */
const legacyKnownHostsFileFor = (ip: string): string =>
  path.join(homedir(), ".ssh", `mac-runner-${ip}.known_hosts`)

/**
 * The host key options of every connection to the Mac: the probe, the shared connection and
 * Ansible's reconnects. They lead each command line, where ssh keeps the first value it reads, so
 * the computer's own ssh configuration cannot loosen them. The key is looked up and kept only in
 * `file`, under the address: no global file, address record, DNS record, command or certificate
 * vouches for a key, and the server adds none of its other keys. HostName and Port bind every
 * connection to the address the deploy names; a jump host or proxy the configuration gives that
 * address still carries it. Only `firstSight` accepts a key the file does not hold yet.
 */
const trustArgs = (
  ip: string,
  port: number,
  file: string,
  firstSight = false,
): string[] => [
  "-o",
  `StrictHostKeyChecking=${firstSight ? "accept-new" : "yes"}`,
  "-o",
  `UserKnownHostsFile=${file}`,
  "-o",
  "GlobalKnownHostsFile=/dev/null",
  "-o",
  `HostName=${ip}`,
  "-o",
  `HostKeyAlias=${ip}`,
  "-o",
  `Port=${port}`,
  "-o",
  "CheckHostIP=no",
  "-o",
  "UpdateHostKeys=no",
  "-o",
  "HashKnownHosts=no",
  "-o",
  "VerifyHostKeyDNS=no",
  "-o",
  "KnownHostsCommand=none",
  "-o",
  "HostKeyAlgorithms=-*-cert-v01@openssh.com",
]

/**
 * Where earlier deploys kept the Mac's key, under its address (or [address]:port off port 22),
 * before each address had its own file.
 */
const earlierKnownHostsFile = (): string =>
  path.join(homedir(), ".ssh", "known_hosts")

/** The file's text, or undefined when it does not exist. Any other failure to read it throws. */
const readIfPresent = async (file: string): Promise<string | undefined> => {
  try {
    return await readFile(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new Error(
      `${file} cannot be read (${(error as Error).message}), so the deploy stops before any connection.`,
    )
  }
}

/**
 * The keys `file` holds for `entry`, as "type key": those it trusts and those it revokes. A key a
 * revocation names is never trusted, whatever other record names it. Certificate authority lines
 * are left out: certificates vouch for nothing here. Hashed records count like plain ones.
 */
const keysFor = async (
  entry: string,
  file: string,
): Promise<{ trusted: string[]; revoked: string[] }> => {
  const found = await new Promise<string>((resolve, reject) =>
    execFile(
      "ssh-keygen",
      ["-F", entry, "-f", file],
      { timeout: 10_000, env: process.env },
      (error, stdout) => {
        // ssh-keygen -F exits 1 when the store holds no record for the entry.
        if (error === null) resolve(String(stdout))
        else if (error.code === 1) resolve("")
        else
          reject(
            new Error(`ssh-keygen could not read ${file}: ${error.message}`),
          )
      },
    ),
  )
  const records = found
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([first]) => first !== "" && !first.startsWith("#"))
    .map((fields) =>
      fields[0].startsWith("@")
        ? { marker: fields[0], key: fields.slice(2, 4) }
        : { marker: "", key: fields.slice(1, 3) },
    )
    .filter(({ key }) => key.length === 2)
    .map(({ marker, key }) => ({ marker, key: key.join(" ") }))
  const revoked = records
    .filter(({ marker }) => marker === "@revoked")
    .map(({ key }) => key)
  const trusted = records
    .filter(({ marker, key }) => marker === "" && !revoked.includes(key))
    .map(({ key }) => key)
  return { trusted, revoked }
}

/**
 * The Mac's records in the store earlier deploys used, renamed to the address the per-address file
 * looks keys up under: its revocations, then the keys it trusts that none revokes.
 */
const earlierRecords = async (
  ip: string,
  port: number,
  earlierFile: string,
): Promise<{ lines: string[]; trusted: number }> => {
  if ((await readIfPresent(earlierFile)) === undefined)
    return { lines: [], trusted: 0 }
  const { trusted, revoked } = await keysFor(
    port === 22 ? ip : `[${ip}]:${port}`,
    earlierFile,
  )
  return {
    lines: [
      ...revoked.map((key) => `@revoked ${ip} ${key}`),
      ...trusted.map((key) => `${ip} ${key}`),
    ],
    trusted: trusted.length,
  }
}

const holdsKey = async (ip: string, file: string): Promise<boolean> =>
  (await keysFor(ip, file)).trusted.length > 0

/**
 * Makes sure `file` holds the Mac's key before any login. An existing `file` must already hold a
 * key for the Mac that it does not revoke: one that is empty, unreadable or names only other hosts
 * or revoked keys stops the deploy, so a key once kept is never learned again. Without `file`, the
 * Mac's records in `earlierFile`, which earlier deploys verified, are copied into it with their
 * revocations, so the copy never trusts a key that store refused. Only when no such key is held
 * does one connection that accepts a new key and offers no way to sign in end at authentication
 * with the key the Mac presented written to `file`; ssh refuses a revoked key there as well. Throws
 * when `file` holds no key for the Mac afterwards, so no password goes over a connection whose key
 * is not kept.
 */
const rememberHostKey = async (
  destination: string,
  ip: string,
  port: number,
  file: string,
  earlierFile: string,
  legacyFile: string = legacyKnownHostsFileFor(ip),
  sshCommand = "ssh",
): Promise<void> => {
  refuseBlank(file)
  const forget = `After a wipe of the Mac, remove ${file} and the Mac's record in ${earlierFile} (ssh-keygen -R ${ip} -f ${earlierFile}), then run the deploy again.`
  if ((await readIfPresent(file)) !== undefined) {
    if (await holdsKey(ip, file)) return
    throw new Error(
      `${file} holds no host key for ${ip}, so the deploy stops before any connection rather than learn a key again. ${forget}`,
    )
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const carried = await earlierRecords(ip, port, legacyFile)
  const kept =
    carried.lines.length > 0
      ? carried
      : await earlierRecords(ip, port, earlierFile)
  if (kept.lines.length > 0) {
    await writeFile(file, `${kept.lines.join("\n")}\n`, {
      mode: 0o600,
      flag: "wx",
    })
  }
  if (kept.trusted > 0) {
    if (await holdsKey(ip, file)) return
    throw new Error(
      `${file} holds no host key for ${ip} after taking the Mac's records from ${earlierFile}, so the deploy stops before any connection. ${forget}`,
    )
  }
  await new Promise<void>((resolve) =>
    execFile(
      sshCommand,
      [
        ...trustArgs(ip, port, file, true),
        "-o",
        "BatchMode=yes",
        "-o",
        "ControlPath=none",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "IdentityAgent=none",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "PubkeyAuthentication=no",
        "-o",
        "PasswordAuthentication=no",
        "-o",
        "KbdInteractiveAuthentication=no",
        "-o",
        "GSSAPIAuthentication=no",
        "-o",
        "HostbasedAuthentication=no",
        destination,
        "true",
      ],
      { timeout: 30_000, env: process.env },
      // The connection is refused at authentication by design; what counts is the file below.
      () => resolve(),
    ),
  )
  if (!(await holdsKey(ip, file))) {
    throw new Error(
      `${file} holds no host key for ${ip} after the first connection, so the deploy stops before any login. Check that the Mac answers on SSH and that the file can be written.`,
    )
  }
}

export {
  earlierKnownHostsFile,
  knownHostsFileFor,
  legacyKnownHostsFileFor,
  rememberHostKey,
  trustArgs,
}
