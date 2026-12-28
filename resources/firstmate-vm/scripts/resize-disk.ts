import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { withPveHost } from "./pve-host"
import {
  diskGiB,
  diskLockFile,
  diskStorage,
  nodeName,
  poolReserveGiB,
  vmId,
  vmName,
} from "./vm"

/**
 * Grows the system disk of the VM that exists to `diskGiB`: once, after that value changed.
 * It is its own target because provision must never change the disk of a VM that holds work.
 * It reaches the guest through its QEMU agent on the Proxmox host, so it needs no guest login.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> =>
  withPveHost(configurationApi, ({ host, sshVars }) =>
    runPlaybook(
      path.join(__dirname, "..", "src", "provision", "resize-disk.yml"),
      [host],
      {
        ...sshVars,
        pve_node: nodeName,
        vm_id: vmId,
        vm_name: vmName,
        disk_storage: diskStorage,
        disk_gib: diskGiB,
        disk_lock_file: diskLockFile,
        pool_reserve_gib: poolReserveGiB,
      },
    ),
  )

export default run
