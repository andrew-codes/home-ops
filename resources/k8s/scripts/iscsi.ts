import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

/**
 * Applies the iSCSI initiator prerequisites of the TrueNAS CSI driver to the
 * running node (open-iscsi, iscsi_tcp, the fixed initiator name, iscsid, the
 * timeouts that outlast a TrueNAS outage). Idempotent, and it does not reboot
 * the VM. Run `iscsi/verify` afterwards.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const node = await savedHost(configurationApi, "k8s-main")

  await runPlaybook(
    path.join(__dirname, "..", "src", "deployment", "playbooks", "iscsi.yml"),
    [node],
    {},
  )
}

export default run
