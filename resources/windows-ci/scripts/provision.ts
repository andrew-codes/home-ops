import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { ansibleKeyList, parseSshPublicKeyFields } from "@ha/ssh-public-keys"
import * as terraform from "@ha/terraform"
import { randomBytes } from "node:crypto"
import path from "path"
import { requireConfig } from "../../k8s-ci/scripts/config"
import { readOwnState } from "../../k8s-ci/scripts/state"
import { provisionDir, terraformDataDir } from "./paths"
import { loadApi, loadNode, terraformVars } from "./settings"
import {
  adminUsername,
  assertDiskStorage,
  clusterNodeName,
  diskGiB,
  hostReserveMiB,
  memoryMiB,
  nameservers,
  network,
  ownVm,
  snapshotPrefix,
  vmId,
  vmName,
} from "./vm"

/**
 * Creates the CI VM and installs Windows on it with nobody there:
 *
 *  1. pve-prepare.yml on the node: stops before any write unless the node is in
 *     pve-next's cluster, its storage takes snapshots and the VM id is free, then
 *     builds the answer disc.
 *  2. Terraform creates the VM with the install media, the boot prompt is answered,
 *     and wait-install.yml waits for Windows' first logon to finish.
 *  3. Terraform takes the media out; finish.yml restarts the VM so that applies and
 *     records its SSH host key; pve-prepare.yml deletes the answer disc.
 *
 * A run stopped partway is run again: the state's boot order says whether step 3
 * had begun.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const diskStorage = assertDiskStorage(options?.diskStorage)
  // Read before anything: with no key Windows would install unactivated, and deploy
  // saves no snapshot of an unactivated Windows.
  const productKey = await requireConfig(
    configurationApi,
    "windows-ci/product-key",
  )
  const settings = {
    ...(await loadNode(configurationApi)),
    ...(await loadApi(configurationApi)),
  }
  const sshPublicKeys = parseSshPublicKeyFields([
    {
      field: "proxmox/ssh-key/public",
      value: await requireConfig(configurationApi, "proxmox/ssh-key/public"),
    },
    {
      field: "dev/ssh-key/public",
      value: await requireConfig(configurationApi, "dev/ssh-key/public"),
    },
  ])

  const { holdsVm, attributes } = await readOwnState(
    provisionDir,
    terraformDataDir,
    ownVm,
  )
  // The apply that takes the media out also drops it from the boot order.
  const installed = attributes?.boot === "order=scsi0"

  const prepare = (installMedia: boolean) =>
    runPlaybook(
      path.join(provisionDir, "pve-prepare.yml"),
      [settings.nodeHost],
      {
        install_media: installMedia,
        pve_node: settings.nodeName,
        cluster_node: clusterNodeName,
        vm_id: vmId,
        vm_name: vmName,
        vm_in_state: holdsVm,
        snapshot_prefix: snapshotPrefix,
        disk_storage: diskStorage,
        disk_gib: diskGiB,
        memory_mib: memoryMiB,
        host_reserve_mib: hostReserveMiB,
        windows_username: adminUsername,
        guest_address: network.address,
        guest_prefix_length: network.prefixLength,
        guest_gateway: network.gateway,
        guest_nameservers: nameservers,
      },
      undefined,
      {
        // Never used to log in and kept nowhere: deploy uses SSH keys, and the
        // node's guest agent is the way in if those fail.
        windows_password: `${randomBytes(24).toString("base64url")}aA1!`,
        windows_product_key: productKey,
        authorized_ssh_keys: ansibleKeyList(sshPublicKeys),
      },
    )

  const apply = async (installMedia: boolean) => {
    const vars = terraformVars(settings, diskStorage, installMedia)
    const plan = await terraform.plan(vars, provisionDir, terraformDataDir)
    for (const { address, change } of plan.resource_changes ?? []) {
      logger.info(`Terraform plan: ${address} ${change.actions.join(",")}`)
    }
    const destructive = (plan.resource_changes ?? []).filter(({ change }) =>
      change.actions.includes("delete"),
    )
    if (destructive.length > 0) {
      throw new Error(
        `The plan would delete or replace ${destructive.map(({ address }) => address).join(", ")}. Nothing was applied. To rebuild the VM, run \`yarn nx run resource-windows-ci:destroy\` first.`,
      )
    }
    await terraform.applyPlan(plan, vars, provisionDir, terraformDataDir)
  }

  const onNode = (playbook: string, vars: Record<string, unknown>) =>
    runPlaybook(path.join(provisionDir, playbook), [settings.nodeHost], vars)

  await prepare(!installed)
  if (!installed) {
    await apply(true)
    await onNode("press-boot-key.yml", {
      pve_node: settings.nodeName,
      vm_id: vmId,
    })
    await onNode("wait-install.yml", { vm_id: vmId })
  }
  await apply(false)
  await onNode("finish.yml", { vm_id: vmId, guest_ip: network.address })
  if (!installed) await prepare(false)

  logger.info(
    "Windows is installed and answers on SSH. Next: `yarn nx run resource-windows-ci:deploy`.",
  )
}

export default run
