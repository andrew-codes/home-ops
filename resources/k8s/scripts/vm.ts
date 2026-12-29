import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { joinSshPublicKeys, parseSshPublicKeyFields } from "@ha/ssh-public-keys"
import path from "path"
import { requireConfig } from "./config"
import { nodeHostname, vmIdFromIp, vmNode, vmTemplateId } from "./node"

const provisionDir = path.join(__dirname, "..", "src", "provision")

/**
 * Everything Terraform needs to describe the k8s-main VM, read from configuration. Shared by
 * `provision`, `vm-plan`, `vm-apply` and `vm-plan/no-change`, so they describe the same VM.
 *
 * The key lists are validated only where they can be installed (`installKeys`, the
 * default). `vm-plan` and `vm-apply` change the NIC alone and Terraform ignores
 * `sshkeys` on the existing VM, so a malformed key must not stop them before their
 * guard runs; they get the fields as written.
 */
const terraformSettings = async (
  configurationApi: ConfigurationApi<Configuration>,
  { installKeys = true }: { installKeys?: boolean } = {},
) => {
  const ip = await requireConfig(configurationApi, "k8s/ip")
  const gateway = await requireConfig(configurationApi, "unifi/ip")
  const pveHost = await requireConfig(configurationApi, "proxmox/host/pve")
  const pmUsername = await requireConfig(configurationApi, "proxmox/username")
  const pmPassword = await requireConfig(configurationApi, "proxmox/password")
  const proxmoxSshKey = await requireConfig(
    configurationApi,
    "proxmox/ssh-key/public",
  )
  const devSshKey = await requireConfig(configurationApi, "dev/ssh-key/public")
  // One public key per line in each field; checked before anything is written.
  const sshPublicKeys = installKeys
    ? parseSshPublicKeyFields([
        { field: "proxmox/ssh-key/public", value: proxmoxSshKey },
        { field: "dev/ssh-key/public", value: devSshKey },
      ])
    : []
  const sshKey = installKeys
    ? joinSshPublicKeys(sshPublicKeys)
    : [proxmoxSshKey, devSshKey].join("\n")
  const nameserver = await requireConfig(configurationApi, "proxmox/nameserver")
  return {
    ip,
    sshPublicKeys,
    sourceTemplateId: vmTemplateId,
    terraformVars: {
      ip: `${ip}/8`,
      gateway,
      pmApiUrl: `https://${pveHost}/api2/json`,
      pmUsername,
      pmPassword,
      hostname: nodeHostname,
      sshKey,
      nameserver,
      vmId: vmIdFromIp(ip),
      targetNode: vmNode,
      sourceTemplateId: vmTemplateId,
    },
  }
}

/** The Terraform settings, and where the provision playbooks sign in. */
const vmSettings = async (
  configurationApi: ConfigurationApi<Configuration>,
  options: { installKeys?: boolean } = {},
) => {
  const settings = await terraformSettings(configurationApi, options)
  const pveNextHost = await requireConfig(configurationApi, "pve-next/host")
  const vmNodeHost = await requireConfig(configurationApi, `${vmNode}/host`)
  return { ...settings, pveNextHost, vmNode, vmNodeHost }
}

/** The ID Terraform's state holds for the VM. */
const vmGuestId = ({
  targetNode,
  vmId,
}: {
  targetNode: string
  vmId: string
}): string => `${targetNode}/qemu/${vmId}`

export { provisionDir, terraformSettings, vmGuestId, vmSettings }
