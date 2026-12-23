import { execFile } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

/**
 * The file that holds the Mac's host key on this computer: one file for each address, so after a
 * wipe forgetting the Mac is removing that file, and no other host's record is in it.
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
 * Remembers the Mac's host key the first time this computer reaches it, before any login: one
 * connection that accepts a new key and offers no way to sign in, so it ends at authentication with
 * the key the Mac presented written to `file`. A Mac already in `file` is not contacted. Throws when
 * `file` holds no key for the Mac afterwards, so no password goes over a connection whose key is
 * not kept.
 */
const rememberHostKey = async (
  destination: string,
  ip: string,
  port: number,
  file: string,
  sshCommand = "ssh",
): Promise<void> => {
  if (await holdsKey(ip, file)) return
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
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

export { knownHostsFileFor, rememberHostKey, trustArgs }
