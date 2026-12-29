import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"
import { jobHostKeyVars } from "./job-login"

/**
 * Read-only throughput check of one attached iSCSI disk on the running node (see
 * src/deployment/playbooks/iscsi-throughput.yml). It fails when no iSCSI disk is attached
 * or the read is under the minimum.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const ip = await requireConfig(configurationApi, "k8s/ip")

  await runPlaybook(
    path.join(
      __dirname,
      "..",
      "src",
      "deployment",
      "playbooks",
      "iscsi-throughput.yml",
    ),
    [ip],
    jobHostKeyVars(ip),
  )
}

export default run
