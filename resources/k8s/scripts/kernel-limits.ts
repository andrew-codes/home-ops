import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"

/**
 * Raises the kernel limits of the running node (the inotify instances per
 * user). Idempotent, and it restarts nothing. Run `kernel-limits/verify`
 * afterwards.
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
      "kernel-limits.yml",
    ),
    [ip],
    {},
  )
}

export default run
