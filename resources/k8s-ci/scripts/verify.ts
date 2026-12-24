import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { deploymentDir, kubeconfigPath } from "./paths"
import { network } from "./vm"

/** PASS or FAIL for each part of the CI cluster, and a non-zero exit when any fails. */
const run = async (
  _configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await runPlaybook(path.join(deploymentDir, "verify.yml"), [network.address], {
    node_ip: network.address,
    kubeconfig_path: kubeconfigPath,
  })
}

export default run
