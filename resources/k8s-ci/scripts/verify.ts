import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { deploymentDir, kubeconfigPath } from "./paths"
import { withSshSession } from "./ssh-session"
import { network } from "./vm"

/** PASS or FAIL for each part of the CI cluster, and a non-zero exit when any fails. */
const run = async (
  _configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await withSshSession((ssh) =>
    runPlaybook(
      path.join(deploymentDir, "verify.yml"),
      { playChecks: [network.address] },
      {
        node_ip: network.address,
        kubeconfig_path: kubeconfigPath,
        ...ssh,
      },
    ),
  )
}

export default run
