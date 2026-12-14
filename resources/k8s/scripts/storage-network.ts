import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"

/**
 * Gives the running node its address on the storage network (second NIC,
 * 192.168.20.2/29, no gateway). Idempotent, needs no cable, and does not reboot the VM or
 * touch kubeadm. Run `vm-apply` first (the NIC), `storage-network/verify` afterwards.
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
      "storage-network.yml",
    ),
    [ip],
    {},
  )
}

export default run
