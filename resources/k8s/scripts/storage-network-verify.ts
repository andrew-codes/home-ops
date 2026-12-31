import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

/**
 * Read-only check that the node is on the storage network: its NIC, address and routes,
 * and the default route unchanged. Reaching the NAS needs the cable at both ends, so those
 * checks run only with STORAGE_LINKS_CABLED=confirmed and are reported as PAUSED otherwise.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const node = await savedHost(configurationApi, "k8s-main")

  await runPlaybook(
    path.join(
      __dirname,
      "..",
      "src",
      "deployment",
      "playbooks",
      "verify-storage-network.yml",
    ),
    [node],
    { storage_links_cabled: process.env.STORAGE_LINKS_CABLED === "confirmed" },
  )
}

export default run
