import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

/**
 * The file that holds the Mac's host key on this computer: one file for each address, so no other
 * host's record is in it.
 */
const knownHostsFileFor = (ip: string): string => {
  const file = path.join(homedir(), ".ssh", `mac-runner-${ip}.known_hosts`)
  // The options travel in ansible_ssh_common_args, which Ansible splits at blanks.
  if (/\s/.test(file)) {
    throw new Error(
      `The Mac's known hosts file ${file} has a blank in its path, which ssh's options cannot carry.`,
    )
  }
  return file
}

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
 * The Mac's records in the store earlier deploys used, renamed to the address the per-address file
 * looks keys up under. Marker lines (@cert-authority, @revoked) are left out: certificates vouch
 * for nothing here.
 */
const earlierRecords = async (
  ip: string,
  port: number,
  earlierFile: string,
): Promise<string[]> => {
  if ((await readIfPresent(earlierFile)) === undefined) return []
  const entry = port === 22 ? ip : `[${ip}]:${port}`
  const found = await new Promise<string>((resolve, reject) =>
    execFile(
      "ssh-keygen",
      ["-F", entry, "-f", earlierFile],
      { timeout: 10_000, env: process.env },
      (error, stdout) => {
        // ssh-keygen -F exits 1 when the store holds no record for the entry.
        if (error === null) resolve(String(stdout))
        else if (error.code === 1) resolve("")
        else
          reject(
            new Error(
              `ssh-keygen could not read ${earlierFile}: ${error.message}`,
            ),
          )
      },
    ),
  )
  return found
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([host, type, key]) =>
        host !== "" &&
        !host.startsWith("#") &&
        !host.startsWith("@") &&
        type !== undefined &&
        key !== undefined,
    )
    .map(([, type, key]) => `${ip} ${type} ${key}`)
}

const holdsKey = (ip: string, file: string): Promise<boolean> =>
  new Promise((resolve) =>
    execFile(
      "ssh-keygen",
      ["-F", ip, "-f", file],
      { timeout: 10_000, env: process.env },
      (error, stdout) => resolve(error === null && /\S/.test(String(stdout))),
    ),
  )

/**
 * Makes sure `file` holds the Mac's key before any login. An existing `file` must already hold a
 * record for the Mac: one that is empty, unreadable or names only other hosts stops the deploy, so
 * a key once kept is never learned again. Without `file`, the Mac's records in `earlierFile`, which
 * earlier deploys verified, move into it. Only when neither holds the Mac does one connection that
 * accepts a new key and offers no way to sign in end at authentication with the key the Mac
 * presented written to `file`. Throws when `file` holds no key for the Mac afterwards, so no
 * password goes over a connection whose key is not kept.
 */
const rememberHostKey = async (
  destination: string,
  ip: string,
  port: number,
  file: string,
  earlierFile: string,
  sshCommand = "ssh",
): Promise<void> => {
  const forget = `After a wipe of the Mac, remove ${file} and the Mac's record in ${earlierFile} (ssh-keygen -R ${ip} -f ${earlierFile}), then run the deploy again.`
  if ((await readIfPresent(file)) !== undefined) {
    if (await holdsKey(ip, file)) return
    throw new Error(
      `${file} holds no host key for ${ip}, so the deploy stops before any connection rather than learn a key again. ${forget}`,
    )
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const kept = await earlierRecords(ip, port, earlierFile)
  if (kept.length > 0) {
    await writeFile(file, `${kept.join("\n")}\n`, { mode: 0o600, flag: "wx" })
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

export { earlierKnownHostsFile, knownHostsFileFor, rememberHostKey, trustArgs }
