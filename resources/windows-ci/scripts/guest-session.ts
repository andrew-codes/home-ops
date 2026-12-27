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
  const log = path.join(os.homedir(), ".ssh", "windows-ci-connections")
  // Ansible splits these as a shell would. No single quote: runPlaybook quotes the
  // extra vars with them.
  const limit = `-o ProxyUseFdpass=yes -o "ProxyCommand=python3 \\"${connectionLimit}\\" \\"${log}\\" %h %p"`
  return withSshSession((ssh) =>
    run({
      ...ssh,
      ansible_ssh_extra_args: limit,
      ansible_sftp_extra_args: limit,
      ansible_scp_extra_args: limit,
      connection_limit: connectionLimit,
      connection_log: log,
    }),
  )
}

export { withGuestSession }
