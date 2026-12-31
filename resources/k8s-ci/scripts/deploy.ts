import { buildPlaybookCommand } from "@ha/ansible"
import { logger } from "@ha/logger"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import path from "path"
import { deploymentDir, kubeconfigPath } from "./paths"
import { closeConnections, withSshSession } from "./ssh-session"
import type { SshSessionVars } from "./ssh-session"
import { network } from "./vm"

/**
 * ansible-playbook's exit status when a host could not be reached (its RUN_UNREACHABLE_HOSTS,
 * measured with ansible-core 2.21). A failed host gives 2, and both together give 6: both
 * are failures here.
 */
const unreachableStatus = 4

/**
 * Tries of the whole play when the machine drops its connection. Each try starts by
 * waiting for an SSH login (src/deployment/deploy.yml), so a short window is absorbed
 * by that wait and only a longer one costs a try.
 */
const deployAttempts = 3

/** What ssh says when the machine presents another host key than the trusted one, or has none of its type. */
const hostKeyRefused =
  /Host key verification failed|no matching host key type found/

/**
 * Runs the play once and resolves with its exit status, or null when a signal ended it.
 * The command is the one runPlaybook builds, but run here so that the status is kept:
 * runPlaybook reports only the error text.
 */
const play = (
  vars: SshSessionVars & { ssh_log: string },
): Promise<number | null> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        buildPlaybookCommand(
          path.join(deploymentDir, "deploy.yml"),
          [network.address],
          {
            node_ip: network.address,
            kubeconfig_path: kubeconfigPath,
            ...vars,
          },
        ),
      ],
      {
        env: {
          ...process.env,
          ANSIBLE_HOST_KEY_CHECKING: "True",
          OBJC_DISABLE_INITIALIZE_FORK_SAFETY: "YES",
        },
        stdio: "inherit",
      },
    )
    child.on("error", reject)
    child.on("close", resolve)
  })

/**
 * Runs the play once and resolves with its exit status. Rejects when the machine was unreachable
 * because ssh refused its host key: no later try makes that key right.
 *
 * ssh says why in a file of this try (src/deployment/deploy.yml), as the connection that failed
 * wrote it. Ansible loses those words when ssh ends while it is still sending a module, and what
 * the machine shows a moment later says nothing about the key that was refused.
 */
const runPlayOnce = async (ssh: SshSessionVars): Promise<number | null> => {
  const sshLog = path.join(path.dirname(ssh.ssh_control_path), "ssh.log")
  rmSync(sshLog, { force: true })
  const status = await play({ ...ssh, ssh_log: sshLog })
  if (status !== unreachableStatus) return status
  const said = existsSync(sshLog) ? readFileSync(sshLog, "utf8") : ""
  // Ansible's own message ends where these words would be.
  process.stderr.write(said)
  if (hostKeyRefused.test(said)) {
    throw new Error(
      `ssh refused the CI machine's host key when it connected to ${network.address} again. The deploy stopped there and was not run again. If the machine was rebuilt, \`yarn nx run resource-k8s-ci:provision\` records its new key. Otherwise another machine may be answering at that address.`,
    )
  }
  return status
}

/**
 * Runs the play again only when a host was unreachable. A host that failed stops the
 * deploy: a step ran and failed, and a retry would run it again on that failure. Every
 * step in src/deployment/deploy.yml is safe to run twice after a lost connection. The
 * lost connection's control master is closed before the next try, so the next try
 * does not reuse a master that has stopped answering.
 */
export const playUntilReachable = async (
  playOnce: () => Promise<number | null>,
  closeLostConnections: () => void,
): Promise<void> => {
  for (let attempt = 1; ; attempt++) {
    const status = await playOnce()
    if (status === 0) return
    if (status !== unreachableStatus) {
      throw new Error(
        `The deploy stopped with status ${status ?? "none"}. Read the output above; it was not run again.`,
      )
    }
    if (attempt === deployAttempts) {
      throw new Error(
        `The CI machine stopped answering in ${deployAttempts} tries. Run the deploy again when it answers.`,
      )
    }
    logger.warn(
      `The CI machine did not answer (try ${attempt} of ${deployAttempts}). Trying the deploy again.`,
    )
    closeLostConnections()
  }
}

/**
 * Installs or upgrades the CI cluster on the VM and writes its kubeconfig for env
 * ci. The versions are pinned in src/deployment/vars/main.yml.
 */
const run = async (
  _configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await withSshSession((ssh) =>
    playUntilReachable(
      () => runPlayOnce(ssh),
      () => closeConnections(path.dirname(ssh.ssh_control_path)),
    ),
  )
}

export default run
