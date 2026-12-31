import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import {
  ansibleKeyList,
  checkHostKeys,
  parseSshPublicKeys,
  savedHost,
  saveRebuiltHostKey,
} from "@ha/ssh-public-keys"
import { readOptional, requireConfig } from "./config"
import { gpuAudioMappingId, gpuMappingId, nodeName, vmId } from "./vm"
import { stateHoldsVm } from "./state"
import { provisionDir, terraformDataDir, terraformVars } from "./terraform-vars"

/** For a person to press Reboot in Proxmox and Windows to start again. */
const rebootWaitSeconds = 900

/**
 * Creates the windows-dev VM, or with `installMedia: "false"` (the
 * `finish-install` target) detaches the install media after Windows is in.
 * Neither restarts a running VM: a change that needs a restart, the detach
 * included, stays pending until somebody presses Reboot on the VM in Proxmox.
 *
 * Creating: pve-prepare.yml checks the card and the ISOs on pve-next, makes the
 * PCI mappings and builds the autounattend ISO; then Terraform defines the VM,
 * which starts and installs Windows by itself once press-boot-key.yml has
 * answered the ISO's "Press any key to boot from CD or DVD" prompt.
 *
 * Finishing: Terraform takes the ISOs out of the VM's settings and turns the guest
 * agent on first, and only then does the playbook delete the autounattend ISO, so
 * the Windows password does not stay on the host. Last it waits for that Reboot, since only then the
 * guest agent answers, and saves the SSH host key Windows made: `deploy` signs in to no other.
 *
 * The Windows password and product key go to the playbook through runPlaybook's
 * secretVars, in ansible-playbook's environment, never on a command line. They do not reach
 * Terraform at all. The Proxmox API password reaches it as a TF_VAR environment
 * variable, as for resources/k8s.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const installMedia = String(options?.installMedia) !== "false"

  const pveHost = await savedHost(configurationApi, nodeName)
  const pmPassword = await requireConfig(configurationApi, "pve-next/password")
  const windowsUsername = await requireConfig(
    configurationApi,
    "windows-dev/username",
  )
  const windowsPassword = await requireConfig(
    configurationApi,
    "windows-dev/password",
  )
  // Only the install writes the keys (into the autounattend media). Finish-install
  // must still delete that media, which holds the Windows password, when the
  // field is empty or invalid, so the field is not read there.
  const sshKeys = installMedia
    ? ansibleKeyList(
        parseSshPublicKeys(
          "windows-dev/public",
          await requireConfig(configurationApi, "windows-dev/public"),
        ),
      )
    : []
  // Optional: without a key Windows installs unactivated.
  const productKey = await readOptional(
    configurationApi,
    "windows-dev/product-key",
  )

  // The prepare play stops before it writes to the host when the guest exists and the
  // state does not hold it.
  const vmInState = await stateHoldsVm(provisionDir, terraformDataDir)

  const prepare = async (): Promise<void> => {
    await runPlaybook(
      path.join(provisionDir, "pve-prepare.yml"),
      [pveHost],
      {
        install_media: installMedia,
        vm_id: vmId,
        vm_in_state: vmInState,
        pve_node: nodeName,
        gpu_mapping_id: gpuMappingId,
        gpu_audio_mapping_id: gpuAudioMappingId,
        windows_username: windowsUsername,
      },
      undefined,
      {
        windows_password: windowsPassword,
        windows_product_key: productKey,
        authorized_ssh_keys: sshKeys,
      },
    )
  }

  const applyVm = async (): Promise<void> => {
    await terraform.apply(
      terraformVars(pveHost.address, pmPassword, installMedia),
      provisionDir,
      terraformDataDir,
    )
  }

  // The Windows ISO's boot image waits for a key and gives up on an empty disk,
  // so nobody being there leaves the VM at "No bootable option". Answer it.
  const pressBootKey = async (): Promise<void> => {
    await runPlaybook(
      path.join(provisionDir, "press-boot-key.yml"),
      [pveHost],
      {
        pve_node: nodeName,
        vm_id: vmId,
      },
    )
  }

  if (installMedia) {
    await prepare()
    await applyVm()
    await pressBootKey()
    logger.info(
      "windows-dev is created and Windows installs by itself. Watch it in the Proxmox console. When the desktop is up, run `yarn nx run windows-dev:finish-install`, press Reboot on the VM in Proxmox, then run `yarn nx run windows-dev:deploy`.",
    )
    return
  }

  // finish-install applies before its play, so the play's stop is too late for it: without
  // this, Terraform would try to create the VM that already exists.
  if (!vmInState) {
    throw new Error(
      "The Terraform state in the shared state bucket (key windows-dev/terraform.tfstate) does not hold the windows-dev VM, and finish-install only runs on a VM that exists. Nothing was changed. Check that the bucket named by the terraform-state item in 1Password holds that key, and see the recovery steps in packages/terraform/README.md.",
    )
  }
  // Its play checks the key as well, but only after Terraform has changed the VM.
  await checkHostKeys([pveHost])
  await applyVm()
  await prepare()
  logger.info(
    `The autounattend ISO is gone from pve-next. The running VM was not restarted, so any change that needs a restart is still pending. Save open work and press Reboot on the VM in Proxmox to apply it. After an install, do this now: until then Windows can still read the install media, and the guest agent is off. This run waits up to ${rebootWaitSeconds / 60} minutes for it and then saves the guest's SSH host key for \`yarn nx run windows-dev:deploy\`.`,
  )
  await saveRebuiltHostKey("windows-dev", pveHost, rebootWaitSeconds)
}

export default run
