import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import path from "node:path"

/**
 * /tmp, not the temporary folder: ssh puts its socket in the folder, and a long
 * temporary folder path (such as an app's own) pushes it past macOS's socket limit.
 */
const socketBase = "/tmp"

/** The control path variable that src/ssh.yml reads. */
export type SshSessionVars = { ssh_control_path: string }

/**
 * Runs `run` with one SSH connection per Ansible run. The control socket lives in
 * a directory this run alone creates, so no other run can reuse a connection it
 * left open, and the connection is made by this run, under the host key check
 * in src/ssh.yml. The directory is closed and removed when `run` ends, even when
 * it fails.
 */
const withSshSession = async <T>(
  run: (vars: SshSessionVars) => Promise<T>,
): Promise<T> => {
  const dir = mkdtempSync(path.join(socketBase, "ci-"))
  try {
    return await run({ ssh_control_path: path.join(dir, "%C") })
  } finally {
    closeConnections(dir)
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Asks each master in `dir` to exit now, instead of waiting for ControlPersist to
 * lapse. The host name is not used once the socket is named.
 */
const closeConnections = (dir: string): void => {
  const sockets = readdirSync(dir, { withFileTypes: true }).filter((entry) =>
    entry.isSocket(),
  )
  for (const { name } of sockets) {
    spawnSync("ssh", ["-S", path.join(dir, name), "-O", "exit", "ci-control"], {
      stdio: "ignore",
      timeout: 10_000,
    })
  }
}

export { closeConnections, withSshSession }
