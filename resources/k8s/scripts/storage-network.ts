import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

/**
 * Gives the running node its address on the storage network (second NIC,
 * 192.168.20.2/29, no gateway). Idempotent, needs no cable, and does not reboot the VM or
 * touch kubeadm. Run `vm-apply` first (the NIC), `storage-network/verify` afterwards.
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
      "storage-network.yml",
    ),
    [node],
    {},
  )
}

export default run
