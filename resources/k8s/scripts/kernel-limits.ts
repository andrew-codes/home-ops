import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

/**
 * Raises the kernel limits of the running node (the inotify instances per
 * user). Idempotent, and it restarts nothing. Run `kernel-limits/verify`
 * afterwards.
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
      "kernel-limits.yml",
    ),
    [node],
    {},
  )
}

export default run
