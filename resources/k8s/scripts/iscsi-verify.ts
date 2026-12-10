import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"

/**
 * Read-only check of the iSCSI initiator on the running node: iscsiadm and
 * iscsid present and running, iscsi_tcp loaded, the initiator name, and
 * TrueNAS (truenas/ip) reachable on TCP 3260 and 443 from the node.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const ip = await requireConfig(configurationApi, "k8s/ip")
  const truenasIp = await requireConfig(configurationApi, "truenas/ip")

  await runPlaybook(
    path.join(
      __dirname,
      "..",
      "src",
      "deployment",
      "playbooks",
      "verify-iscsi.yml",
    ),
    [ip],
    { truenasIp },
  )
}

export default run
