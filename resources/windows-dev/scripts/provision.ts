import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import { ansibleKeyList, parseSshPublicKeys } from "@ha/ssh-public-keys"
import { readOptional, requireConfig } from "./config"
import {
  apiUsername,
  diskStorage,
  gpuAudioMappingId,
  gpuMappingId,
  nodeName,
  vmId,
} from "./vm"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const terraformDataDir = path.join(__dirname, "..", ".terraform")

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
 * the Windows password does not stay on the host.
 *
 * The Windows password and product key go to the playbook through a private
 * file (runPlaybook's secretVars), never on a command line. They do not reach
 * Terraform at all. The Proxmox API password reaches it as a TF_VAR environment
 * variable, as for resources/k8s.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const installMedia = String(options?.installMedia) !== "false"

  const pveHost = await requireConfig(configurationApi, "pve-next/host")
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

  const prepare = async (): Promise<void> => {
    await runPlaybook(
      path.join(provisionDir, "pve-prepare.yml"),
      [pveHost],
      {
        install_media: installMedia,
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
      {
        pmApiUrl: `https://${pveHost}:8006/api2/json`,
        pmUsername: apiUsername,
        pmPassword,
        targetNode: nodeName,
        vmId,
        diskStorage,
        gpuMappingId,
        gpuAudioMappingId,
        installMedia,
      },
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
      "windows-dev is created and Windows installs by itself. Watch it in the Proxmox console. When the desktop is up, run `nx run windows-dev:finish-install`, press Reboot on the VM in Proxmox, then run `nx run windows-dev:deploy`.",
    )
    return
  }

  await applyVm()
  await prepare()
  logger.info(
    "The autounattend ISO is gone from pve-next. The running VM was not restarted, so a change that needs a restart is still pending. Right after the install that is the detach of the install media, which Windows can read until then, and the guest agent. Save open work and press Reboot on the VM in Proxmox, then run `nx run windows-dev:deploy` if this was the install.",
  )
}

export default run
