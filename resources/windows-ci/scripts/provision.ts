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
 *     pve-next's cluster, its storage takes snapshots and the VM id is free or
 *     belongs to this project. It builds the answer disc if Windows needs it.
 *  2. Terraform creates the VM with the install media, the boot prompt is answered,
 *     and wait-install.yml waits for Windows' first logon to finish.
 *  3. Terraform takes the media out; finish.yml restarts the VM so that applies and
 *     records its SSH host key; pve-prepare.yml deletes the answer disc.
 *
 * A run stopped partway is run again: the state's boot order says whether step 3
 * had begun.
 */
const provision = async (
  configurationApi: ConfigurationApi<Configuration>,
  diskStorage: string,
): Promise<void> => {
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

  const readState = () => readOwnState(provisionDir, terraformDataDir, ownVm)
  const readAppliedVm = async (installMedia: boolean) => {
    try {
      const state = await readState()
      if (!state.holdsVm) {
        throw new Error(
          `The Terraform state does not hold ${vmName} (${vmId}).`,
        )
      }
      return state
    } catch (error) {
      // The shared reader's preflight claim does not apply after a successful apply.
      const reason =
        error instanceof Error
          ? error.message.replace(" Nothing was changed.", "")
          : String(error)
      const media = installMedia ? "with" : "without"
      const next = installMedia ? "starting the installer" : "restarting the VM"
      throw new Error(
        `Terraform applied the VM plan ${media} install media. Provisioning stopped before ${next}: ${reason}`,
        { cause: error },
      )
    }
  }
  const initialState = await readState()
  // Only the apply that takes the media out drops it from the boot order.
  const installed = initialState.attributes?.boot === "order=scsi0"

  const prepare = (
    mediaAction: "stage" | "keep" | "remove",
    vmInState: boolean,
  ) =>
    runPlaybook(
      path.join(provisionDir, "pve-prepare.yml"),
      { playChecks: [settings.nodeHost] },
      {
        media_action: mediaAction,
        pve_node: settings.nodeName,
        cluster_node: clusterNodeName,
        vm_id: vmId,
        vm_name: vmName,
        vm_in_state: vmInState,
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
      mediaAction === "stage"
        ? {
            // Deploy uses SSH keys, not this one-time password. The guest agent
            // is the fallback if the keys fail.
            windows_password: `${randomBytes(24).toString("base64url")}aA1!`,
            windows_product_key: productKey,
            authorized_ssh_keys: ansibleKeyList(sshPublicKeys),
          }
        : undefined,
    )

  const apply = async (installMedia: boolean, allowCreate: boolean) => {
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
    if (
      !allowCreate &&
      plan.resource_changes?.some(({ change }) =>
        change.actions.includes("create"),
      )
    ) {
      throw new Error(
        "The Terraform plan would create a VM during an update. Nothing was applied.",
      )
    }
    await terraform.applyPlan(plan, vars, provisionDir, terraformDataDir)
  }

  const onNode = (playbook: string, vars: Record<string, unknown>) =>
    runPlaybook(
      path.join(provisionDir, playbook),
      { playChecks: [settings.nodeHost] },
      vars,
    )

  await prepare(installed ? "keep" : "stage", initialState.holdsVm)
  if (!installed) {
    await apply(true, !initialState.holdsVm)
    await readAppliedVm(true)
    await onNode("press-boot-key.yml", {
      pve_node: settings.nodeName,
      vm_id: vmId,
    })
    await onNode("wait-install.yml", { vm_id: vmId })
  }
  await apply(false, false)
  const detached = await readAppliedVm(false)
  if (detached.attributes?.boot !== "order=scsi0") {
    throw new Error(
      "Terraform state still lists an installer boot order after removing the media.",
    )
  }
  // Restart before deleting the answer disc: an already running guest can
  // still have its old media even after Terraform updates its configuration.
  await onNode("finish.yml", { vm_id: vmId, guest_ip: network.address })
  await prepare("remove", detached.holdsVm)

  logger.info(
    "Windows is installed, answers on SSH and its answer ISO and staging directory are absent. Next: `yarn nx run resource-windows-ci:deploy`.",
  )
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  try {
    await provision(configurationApi, assertDiskStorage(options?.diskStorage))
  } catch (error) {
    // The answer ISO can still be in use. Do not delete it on a failed install
    // or guess its path if the node or its storage configuration is unavailable.
    const volume = "local:iso/windows-ci-autounattend.iso"
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(
      `${message}\nIf an install left credentials on the target node, check ${volume} (resolve it there with \`pvesm path ${volume}\`) and /var/lib/windows-ci-unattend. Do not remove the ISO while it is attached.`,
      { cause: error },
    )
  }
}

export default run
