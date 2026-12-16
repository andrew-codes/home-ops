import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { joinSshPublicKeys, parseSshPublicKeys } from "@ha/ssh-public-keys"
import { requireConfig } from "./config"
import {
  apiUsername,
  assertAdminUsername,
  assertIpv4,
  balloonMiB,
  cores,
  cpuUnits,
  diskGiB,
  diskStorage,
  keyringCredentialFile,
  memoryMiB,
  nodeName,
  snippetStorage,
  startupOrder,
  vmId,
  vmName,
} from "./vm"

/**
 * What `plan` and `provision` need. The admin password is deliberately not
 * here: it is read only by `deploy`, so it can never reach Terraform, its
 * state, the cloud-init snippet or the playbooks that touch the Proxmox host.
 * The keyring password is not here either: `provision` reads it for the host file alone.
 */
type ProvisionSettings = {
  pveHost: string
  pmPassword: string
  ip: string
  gateway: string
  nameserver: string
  templateId: string
  adminUsername: string
  /** One key per line in `firstmate-vm/public`. */
  sshPublicKeys: string[]
}

const loadProvisionSettings = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<ProvisionSettings> => ({
  pveHost: (await requireConfig(configurationApi, "pve-next/host")).trim(),
  pmPassword: await requireConfig(configurationApi, "pve-next/password"),
  ip: assertIpv4(await requireConfig(configurationApi, "firstmate-vm/ip")),
  gateway: (await requireConfig(configurationApi, "unifi/ip")).trim(),
  nameserver: (
    await requireConfig(configurationApi, "proxmox/nameserver")
  ).trim(),
  templateId: (
    await requireConfig(configurationApi, "proxmox/vm-template-id")
  ).trim(),
  adminUsername: assertAdminUsername(
    await requireConfig(configurationApi, "firstmate-vm/username"),
  ),
  sshPublicKeys: parseSshPublicKeys(
    "firstmate-vm/public",
    await requireConfig(configurationApi, "firstmate-vm/public"),
  ),
})

/**
 * Terraform variables. Sizes come from vm.ts so the prepare playbook's budget
 * check and the VM Terraform defines cannot disagree.
 */
const terraformVars = (settings: ProvisionSettings): Record<string, any> => ({
  pmApiUrl: `https://${settings.pveHost}:8006/api2/json`,
  pmUsername: apiUsername,
  pmPassword: settings.pmPassword,
  targetNode: nodeName,
  vmId,
  vmName,
  sourceTemplateId: settings.templateId,
  ip: `${settings.ip}/8`,
  gateway: settings.gateway,
  nameserver: settings.nameserver,
  adminUsername: settings.adminUsername,
  // Proxmox takes the keys as one newline-separated string.
  sshKey: joinSshPublicKeys(settings.sshPublicKeys),
  cores,
  cpuUnits,
  memoryMiB,
  balloonMiB,
  diskGiB,
  diskStorage,
  snippetStorage,
  startupOrder,
  keyringCredentialFile,
})

export { loadProvisionSettings, terraformVars }
export type { ProvisionSettings }
