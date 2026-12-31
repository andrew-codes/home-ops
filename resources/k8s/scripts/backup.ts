import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { savedHost } from "@ha/ssh-public-keys"
import fs from "fs/promises"
import path from "path"
import { requireConfig } from "./config"
import { nodeHostname } from "./node"

/**
 * Saves the cluster state a rebuilt k8s-main needs: an etcd snapshot and
 * /etc/kubernetes/pki, fetched to ._secrets/<env>/backup (git-ignored, holds
 * private keys). Run it against the running node before it is stopped.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const env = await requireConfig(configurationApi, "env")
  const node = await savedHost(configurationApi, "k8s-main")

  const backupDir = path.join(__dirname, "..", "._secrets", env, "backup")
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 })

  await runPlaybook(
    path.join(
      __dirname,
      "..",
      "src",
      "deployment",
      "playbooks",
      "backup-state.yml",
    ),
    [node],
    { hostname: nodeHostname, backupDir },
  )
}

export default run
