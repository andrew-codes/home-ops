import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import { ansibleKeyList } from "@ha/ssh-public-keys"
import path from "path"
import {
  destructiveAddresses,
  diskSizeNote,
  droppedPlanReason,
  logPlan,
} from "./plan-summary"
import { loadProvisionSettings, terraformVars } from "./settings"
import { requireConfig } from "./config"
import { keyringPasswordBase64 } from "./keyring"
import { withPveHost } from "./pve-host"
import { assertOwnState } from "./state"
import {
  balloonMiB,
  diskGiB,
  diskStorage,
  hostReserveMiB,
  keyringCredentialFile,
  memoryMiB,
  nodeName,
  poolReserveGiB,
  snippetName,
  snippetStorage,
  vmId,
  vmName,
} from "./vm"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const terraformDataDir = path.join(__dirname, "..", ".terraform")

/** Prints the plan, and throws when the apply would delete the VM or drop its changes. */
const assertAppliable = (result: terraform.TerraformPlan): void => {
  logPlan(result)
  const diskNote = diskSizeNote(result, diskGiB)
  if (diskNote) logger.warn(diskNote)
  const destructive = destructiveAddresses(result)
  if (destructive.length > 0) {
    throw new Error(
      `The plan would delete or replace ${destructive.join(", ")}. Nothing was applied. Remove prevent_destroy by hand only if you mean to rebuild.`,
    )
  }
  const dropped = droppedPlanReason(result)
  if (dropped) {
    throw new Error(
      `Nothing was sent to Proxmox, not even the other changes of this run. ${dropped}`,
    )
  }
}

/**
 * Creates the firstmate VM. It logs in to pve-next and locks the size of the VM's disk
 * until the apply has ended (`diskLockFile` in vm.ts says why). Then, in this order:
 *
 *  1. Terraform plan: printed; refused if it deletes anything, changes a
 *     cloud-init value of the VM or moves the EFI disk of a running VM, because
 *     the provider would then leave the VM's settings unchanged while the apply
 *     succeeds. It comes first, so that a refused run has written nothing to the
 *     host either. It defines this one VM, and `assertOwnState` refuses a state
 *     that tracks anything else.
 *  2. pve-prepare.yml on pve-next: refuses to go on when the VM exists and the
 *     shared state does not hold it, and unless the running guests
 *     plus this VM fit in the host's memory, the thin pool has room, the guest
 *     id is free (or already this VM) and the Ubuntu template exists; then
 *     writes the cloud-init snippet and the root-only file that holds the
 *     keyring password. The template is only read, and no other guest is
 *     touched.
 *  3. Terraform apply of that saved plan.
 *  4. provision.yml: waits for the guest agent and for SSH.
 *
 * The admin password is not read here, so it cannot reach Terraform, its state
 * or the snippet. `nx run firstmate-vm:deploy` sets it. The keyring password
 * goes to the prepare playbook alone, as one of runPlaybook's secret variables. A VM that
 * is already running is not restarted: it reads the password after a Reboot in
 * Proxmox. The Proxmox API
 * password reaches Terraform as a TF_VAR variable, as for resources/k8s.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { holdsVm } = await assertOwnState(provisionDir, terraformDataDir)
  const settings = await loadProvisionSettings(configurationApi)
  const keyringPassword = keyringPasswordBase64(
    await requireConfig(configurationApi, "firstmate-vm/keyring-password"),
  )

  const vars = terraformVars(settings)
  await withPveHost(
    configurationApi,
    async ({ host, sshVars, whileDiskLocked }) => {
      await whileDiskLocked(async (assertLocked) => {
        const result = await terraform.plan(
          vars,
          provisionDir,
          terraformDataDir,
        )
        assertAppliable(result)

        await runPlaybook(
          path.join(provisionDir, "pve-prepare.yml"),
          [host],
          {
            ...sshVars,
            pve_node: nodeName,
            vm_id: vmId,
            vm_name: vmName,
            vm_in_state: holdsVm,
            template_id: settings.templateId,
            snippet_storage: snippetStorage,
            snippet_name: snippetName,
            disk_storage: diskStorage,
            memory_mib: memoryMiB,
            keyring_credential_file: keyringCredentialFile,
            balloon_mib: balloonMiB,
            disk_gib: diskGiB,
            host_reserve_mib: hostReserveMiB,
            pool_reserve_gib: poolReserveGiB,
            admin_username: settings.adminUsername,
          },
          undefined,
          // Secret variables stay off the command line, so a comment holding a quote cannot break it.
          {
            ssh_public_keys: ansibleKeyList(settings.sshPublicKeys),
            keyring_password_base64: keyringPassword,
          },
        )

        await assertLocked()
        await terraform.applyPlan(result, vars, provisionDir, terraformDataDir)
      })

      await runPlaybook(path.join(provisionDir, "provision.yml"), [host], {
        ...sshVars,
        vm_id: vmId,
        guest_ip: settings.ip,
        keyring_credential_file: keyringCredentialFile,
      })
    },
  )

  logger.info(
    'firstmate is answering on SSH. Next: `yarn nx run firstmate-vm:deploy`; if this run changed the settings of a running VM, press Reboot on it in Proxmox; then `yarn nx run firstmate-vm:verify`. If verify fails at "the admin user has a password set", that Reboot locked the admin password: run `yarn nx run firstmate-vm:deploy` again.',
  )
}

export default run
