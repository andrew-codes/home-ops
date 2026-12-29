import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import { requireConfig } from "../../k8s-ci/scripts/config"
import { note } from "./note"
import { resetDir } from "./paths"
import { routerMacOption } from "./router-mac"
import { loadNode } from "./settings"
import {
  ciNetwork,
  network,
  repository,
  runnerLabel,
  snapshotPrefix,
  vmId,
} from "./vm"

/**
 * Installs the service that gives the VM its jobs, and the node filter. `--routerMac`
 * is the router's MAC address on the CI network, the only one the VM may send to.
 * Run it again after a change to them; it waits for a running job first.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const routerMac = routerMacOption(options)
  const { nodeName, nodeHost } = await loadNode(configurationApi)
  const secrets = {
    github_app_id: await requireConfig(
      configurationApi,
      "arc-github-app/github_app_id",
    ),
    github_app_installation_id: await requireConfig(
      configurationApi,
      "arc-github-app/github_app_installation_id",
    ),
    // A key is lines of text, so its ends are part of it.
    github_app_private_key: await requireConfig(
      configurationApi,
      "arc-github-app/github_app_private_key",
      { verbatim: true },
    ),
  }

  await runPlaybook(
    path.join(resetDir, "deploy.yml"),
    [nodeHost],
    {
      pve_node: nodeName,
      vm_id: vmId,
      snapshot_prefix: snapshotPrefix,
      vm_address: network.address,
      ci_network: ciNetwork,
      gateway: network.gateway,
      vlan_tag: network.vlanTag,
      router_mac: routerMac,
      repository,
      runner_label: runnerLabel,
      observability_host: await requireConfig(configurationApi, "k8s/ip"),
    },
    undefined,
    secrets,
  )
  note("The reset service is installed")
  logger.info(
    "On a first install, run the isolation probe to release the service before sending jobs.",
  )
}

export default run
