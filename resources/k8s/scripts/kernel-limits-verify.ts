import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"

/**
 * Read-only check of the running node: the inotify instance limit, live and in
 * the file that restores it at boot, and an estimate of the instances root holds.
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
      "verify-kernel-limits.yml",
    ),
    [ip],
    {},
  )
}

export default run
