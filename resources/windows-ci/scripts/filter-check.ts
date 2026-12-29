import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { resetDir } from "./paths"
import { routerMacOption } from "./router-mac"
import { loadNode } from "./settings"
import { filterSettings, vmId } from "./vm"

/**
 * Checks on the node that the reviewed filter is loaded for the VM and for `--routerMac`, whether or not the
 * reset service is held. Run it before the probe starts Windows. `--requireHold=true` also fails it
 * unless the service is held. Read-only.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const routerMac = routerMacOption(options)
  const { nodeName, nodeHost } = await loadNode(configurationApi)
  await runPlaybook(
    path.join(resetDir, "filter-check.yml"),
    { playChecks: [nodeHost] },
    {
      pve_node: nodeName,
      vm_id: vmId,
      router_mac: routerMac,
      ...filterSettings,
      require_hold: String(options?.requireHold) === "true",
    },
  )
}

export default run
