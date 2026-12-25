import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { deploymentDir, kubeconfigPath } from "./paths"
import { withSshSession } from "./ssh-session"
import { network } from "./vm"

/**
 * Installs or upgrades the CI cluster on the VM and writes its kubeconfig for env
 * ci. The versions are pinned in src/deployment/vars/main.yml.
 */
const run = async (
  _configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await withSshSession((ssh) =>
    runPlaybook(path.join(deploymentDir, "deploy.yml"), [network.address], {
      node_ip: network.address,
      kubeconfig_path: kubeconfigPath,
      ...ssh,
    }),
  )
}

export default run
