import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { ansibleKeyList } from "@ha/ssh-public-keys"
import * as terraform from "@ha/terraform"
import path from "path"
import { provisionDir, terraformDataDir } from "./paths"
import { loadSettings, terraformVars } from "./settings"
import { withSshSession } from "./ssh-session"
import { assertOwnState } from "./state"
import {
  assertDiskStorage,
  clusterNodeName,
  diskGiB,
  hostReserveMiB,
  memoryMiB,
  network,
  snippetName,
  snippetStorage,
  templateId,
  templateName,
  vmId,
  vmName,
} from "./vm"

/**
 * Creates the CI VM on the new Proxmox node, in this order:
 *
 *  1. pve-prepare.yml on that node: stops before any write unless the node is in
 *     pve-next's cluster (a guest made before the join blocks it), then checks ids,
 *     storage and memory, writes the cloud-init snippet and builds the template.
 *  2. Terraform plan, refused if it deletes or replaces anything: the cluster's
 *     sealing key lives only on that disk. `destroy` is the way to remove the VM.
 *  3. Terraform apply of that saved plan.
 *  4. provision.yml: waits for the guest agent and SSH.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const diskStorage = assertDiskStorage(options?.diskStorage)
  const { holdsVm } = await assertOwnState(provisionDir, terraformDataDir)
  const settings = await loadSettings(configurationApi)

  await withSshSession((ssh) =>
    runPlaybook(
      path.join(provisionDir, "pve-prepare.yml"),
      { playChecks: [settings.nodeHost] },
      {
        ...ssh,
        pve_node: settings.nodeName,
        cluster_node: clusterNodeName,
        vm_id: vmId,
        vm_name: vmName,
        vm_in_state: holdsVm,
        template_id: templateId,
        template_name: templateName,
        disk_storage: diskStorage,
        snippet_storage: snippetStorage,
        snippet_name: snippetName,
        memory_mib: memoryMiB,
        host_reserve_mib: hostReserveMiB,
        disk_gib: diskGiB,
      },
      undefined,
      // Secret variables stay off the command line, so a comment holding a quote cannot break it.
      { ssh_public_keys: ansibleKeyList(settings.sshPublicKeys) },
    ),
  )

  const vars = terraformVars(settings, diskStorage)
  const plan = await terraform.plan(vars, provisionDir, terraformDataDir)
  for (const { address, change } of plan.resource_changes ?? []) {
    logger.info(`Terraform plan: ${address} ${change.actions.join(",")}`)
  }
  const destructive = (plan.resource_changes ?? []).filter(({ change }) =>
    change.actions.includes("delete"),
  )
  if (destructive.length > 0) {
    throw new Error(
      `The plan would delete or replace ${destructive.map(({ address }) => address).join(", ")}. Nothing was applied. To rebuild the VM, run \`yarn nx run resource-k8s-ci:destroy\` first.`,
    )
  }
  await terraform.applyPlan(plan, vars, provisionDir, terraformDataDir)

  await withSshSession((ssh) =>
    runPlaybook(
      path.join(provisionDir, "provision.yml"),
      { playChecks: [settings.nodeHost] },
      {
        vm_id: vmId,
        guest_ip: network.address,
        ...ssh,
      },
    ),
  )

  logger.info(
    "The CI VM answers on SSH. Next: `yarn nx run resource-k8s-ci:deploy`, then `yarn nx run resource-k8s-ci:verify`.",
  )
}

export default run
