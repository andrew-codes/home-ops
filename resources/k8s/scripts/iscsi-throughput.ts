import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

/**
 * Read-only throughput check of one attached iSCSI disk on the running node (see
 * src/deployment/playbooks/iscsi-throughput.yml). It fails when no iSCSI disk is attached
 * or the read is under the minimum.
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
      "iscsi-throughput.yml",
    ),
    [node],
    {},
  )
}

export default run
