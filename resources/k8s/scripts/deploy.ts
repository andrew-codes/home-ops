import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { kubectl } from "@ha/kubectl"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import fs from "fs/promises"
import path from "path"
import { requireConfig } from "./config"
import { nodeHostname } from "./node"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
  options?: Record<string, string>,
): Promise<void> => {
  const env = await requireConfig(configurationApi, "env")
  const node = await savedHost(configurationApi, "k8s-main")
  const networkCIDR = await requireConfig(
    configurationApi,
    "k8s/pod-network-cidr",
  )
  const hostname = nodeHostname

  const secretsPath = path.join(__dirname, "..", "._secrets", env)
  await fs.mkdir(secretsPath, { recursive: true })

  // `--restore` brings the cluster back from the state `nx run resource-k8s:backup`
  // saved (etcd snapshot and PKI), instead of initialising an empty cluster.
  const restoreDir = options?.restore ? path.join(secretsPath, "backup") : ""
  if (restoreDir) {
    await fs.access(path.join(restoreDir, "etcd-snapshot.db"))
    await fs.access(path.join(restoreDir, "pki.tar.gz"))
  }

  await runPlaybook(
    path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
    [node],
    {
      podNetwork: networkCIDR,
      podNetworkSubnet: `${networkCIDR.split("/")[0]}/24`,
      hostname,
      env,
      restoreDir,
    },
  )

  const kubeConfigPath = path.join(secretsPath, ".kube", "config")
  const kubeConfig = await fs.readFile(kubeConfigPath, "utf8")
  await configurationApi.set("k8s/config", kubeConfig.replace(/\n/g, "\\n"))
  const kube = kubectl(env)
  try {
    await kube.exec(`kubectl create sa app;`)
  } catch (e) {
    logger.warn("app service account may already exist.")
    logger.error(e)
  }

  const configMap = JSON.parse(
    await kube.exec(
      `kubectl get cm kube-proxy -o json --namespace kube-system;`,
    ),
  )
  configMap.data["config.conf"] = configMap.data["config.conf"].replace(
    /maxPerCore: null/g,
    "maxPerCore: 0",
  )
  await kube.patch("kube-proxy", "cm", "kube-system", JSON.stringify(configMap))
}

export default run
