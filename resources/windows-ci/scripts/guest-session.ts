import path from "path"
import { withSshSession } from "../../k8s-ci/scripts/ssh-session"

const connectionLimit = path.join(__dirname, "connection-limit.sh")

/**
 * Runs `run` with the variables that make a guest play share one connection, under the
 * limit in connection-limit.sh. The connection is private to this run (withSshSession),
 * so the run made it, under the host key check in k8s-ci's src/ssh.yml.
 */
const withGuestSession = <T>(
  run: (vars: Record<string, string>) => Promise<T>,
): Promise<T> =>
  withSshSession(({ ssh_control_path }) => {
    // Ansible splits these as a shell would. No single quote: runPlaybook quotes
    // the extra vars with them.
    const limit = `-o ProxyUseFdpass=yes -o "ProxyCommand=sh \\"${connectionLimit}\\" \\"${path.dirname(ssh_control_path)}\\" %h %p"`
    return run({
      ssh_control_path,
      ansible_ssh_extra_args: limit,
      ansible_sftp_extra_args: limit,
      ansible_scp_extra_args: limit,
    })
  })

export { withGuestSession }
