import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { savedHost } from "@ha/ssh-public-keys"
import fs from "fs/promises"
import path from "path"
import { requireConfig } from "./config"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
): Promise<void> => {
  const env = await requireConfig(configurationApi, "env")
  const node = await savedHost(configurationApi, "k8s-main")

  const vars = {}
  await runPlaybook(
    path.join(
      __dirname,
      "..",
      "src",
      "deployment",
      "playbooks",
      "reset-k8s.yml",
    ),
    [node],
    vars,
  )

  try {
    await fs.unlink(path.join(__dirname, `../._secrets/${env}/.kube/config`))
    configurationApi.set("k8s/config", "")
  } catch {
    // No kube config on disk: nothing to remove.
  }
}

export default run
