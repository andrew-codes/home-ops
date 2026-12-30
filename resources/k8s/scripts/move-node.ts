import { spawn } from "node:child_process"
import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { checkHostKeys } from "@ha/ssh-public-keys"
import path from "path"
import { provisionDir, vmSettings } from "./vm"

type MoveMode = "plan" | "backup" | "restart" | "move" | "offline"

// The read-only kubeconfig is read by 1Password straight into kubectl, so its value never
// reaches this script's arguments or output (AGENTS.md, "Diagnosing the cluster with kubectl").
// KUBECTL names the kubectl to run, so a test can put a stand-in in its place by its full path.
const kubectlScript =
  "${KUBECTL:-kubectl} --kubeconfig <(op read 'op://home-ops/k8s-firstmate-readonly/kubeconfig') " +
  "wait --for=condition=Ready node/k8s-main --timeout=900s"

/**
 * Waits until the Kubernetes node k8s-main is Ready. It runs from the computer that holds the
 * kubeconfig, after the play has started the VM on pve-node-2. Rejects when kubectl exits
 * non-zero, so the command ends with a failure.
 */
const waitForNodeReady = (
  env: NodeJS.ProcessEnv = process.env,
  shell = "bash",
): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(shell, ["-c", kubectlScript], {
      stdio: "inherit",
      env,
    })
    child.on("error", reject)
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `k8s-main is not Ready on the Kubernetes side (kubectl exited ${code}). The VM runs on pve-node-2; check it with kubectl, and see the rollback in src/provision/move-node.yml.`,
            ),
          ),
    )
  })

/**
 * Runs src/provision/move-node.yml on pve-next in one mode. `plan` changes nothing, `backup`
 * only takes and reads back a backup, `restart` sets the shared CPU type and restarts the VM
 * once, `move` moves the running VM to pve-node-2 online, and `offline` stops it and copies it
 * there, which only its own target asks for. The restart, the move and the offline copy wait
 * for the Kubernetes node. Each mode is its own nx target (see project.json).
 */
const runMove = async (
  configurationApi: ConfigurationApi<Configuration>,
  mode: MoveMode,
): Promise<void> => {
  const { pveNextHost, vmNodeHost, terraformVars } = await vmSettings(
    configurationApi,
    { installKeys: false },
  )
  // The play signs in to the second node from pve-next, where runPlaybook cannot compare its key. The
  // play does it there, with the saved key it is given.
  await checkHostKeys([pveNextHost, vmNodeHost])
  await runPlaybook(path.join(provisionDir, "move-node.yml"), [pveNextHost], {
    move_mode: mode,
    to_node: terraformVars.targetNode,
    to_address: vmNodeHost.address,
    to_host_key: vmNodeHost.hostKey,
  })
  if (mode === "move" || mode === "restart" || mode === "offline") {
    await waitForNodeReady()
  }
}

export { kubectlScript, waitForNodeReady }
export default runMove
