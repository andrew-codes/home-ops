import { logger } from "@ha/logger"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { withSshSession } from "../../k8s-ci/scripts/ssh-session"

const connectionLimit = path.join(__dirname, "connection_limit.py")

/**
 * Runs `run` with the variables that make a guest play share one connection, under the
 * limit in connection_limit.py. The connection is private to this run (withSshSession),
 * so the run made it, under the host key check in k8s-ci's src/ssh.yml. The count of
 * new connections is kept for this computer's user, over all runs.
 */
const withGuestSession = <T>(
  run: (vars: Record<string, string>) => Promise<T>,
): Promise<T> => {
  // A job has a home folder of its own for each run, so it is told where the count is kept.
  const log =
    process.env.HOME_OPS_CONNECTION_LOG ??
    path.join(os.homedir(), ".ssh", "windows-ci-connections")
  return withSshSession(async (ssh) => {
    // In the session's own folder, so another run's notices stay out.
    const notices = path.join(path.dirname(ssh.ssh_control_path), "notices")
    // Ansible splits these as a shell would. No single quote: runPlaybook quotes the
    // extra vars with them.
    const limit = `-o ProxyUseFdpass=yes -o "ProxyCommand=python3 \\"${connectionLimit}\\" \\"${log}\\" %h %p \\"${notices}\\""`
    let shown = 0
    const show = () => {
      if (!fs.existsSync(notices)) return
      const lines = fs.readFileSync(notices, "utf8").split("\n").slice(0, -1)
      lines.slice(shown).forEach((line) => logger.info(line))
      shown = lines.length
    }
    const timer = setInterval(show, 1000)
    try {
      return await run({
        ...ssh,
        ansible_ssh_extra_args: limit,
        ansible_sftp_extra_args: limit,
        ansible_scp_extra_args: limit,
        connection_limit: connectionLimit,
        connection_log: log,
        connection_notices: notices,
      })
    } finally {
      clearInterval(timer)
      show()
    }
  })
}

export { withGuestSession }
