import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { joinSshPublicKeys, parseSshPublicKeyFields } from "@ha/ssh-public-keys"
import path from "path"
import { requireConfig } from "./config"
import { nodeHostname, vmIdFromIp, vmNode } from "./node"

const provisionDir = path.join(__dirname, "..", "src", "provision")

/**
 * Everything Terraform and the provision playbooks need to describe the k8s-main VM,
 * read from configuration. Shared by `provision`, `vm-plan` and `vm-apply`, so the three
 * describe the same VM.
 *
 * The key lists are validated only where they can be installed (`installKeys`, the
 * default). `vm-plan` and `vm-apply` change the NIC alone and Terraform ignores
 * `sshkeys` on the existing VM, so a malformed key must not stop them before their
 * guard runs; they get the fields as written.
 */
const vmSettings = async (
  configurationApi: ConfigurationApi<Configuration>,
  { installKeys = true }: { installKeys?: boolean } = {},
) => {
  const ip = await requireConfig(configurationApi, "k8s/ip")
  const gateway = await requireConfig(configurationApi, "unifi/ip")
  const pveHost = await requireConfig(configurationApi, "proxmox/host/pve")
  const pveNextHost = await requireConfig(configurationApi, "pve-next/host")
  const vmNodeHost = await requireConfig(configurationApi, `${vmNode}/host`)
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
  const sourceTemplateId = await requireConfig(
    configurationApi,
    "proxmox/vm-template-id",
  )

  return {
    ip,
    pveNextHost,
    vmNode,
    vmNodeHost,
    sshPublicKeys,
    sourceTemplateId,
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
      sourceTemplateId,
    },
  }
}

/** The ID Terraform's state holds for the VM. */
const vmGuestId = ({
  targetNode,
  vmId,
}: {
  targetNode: string
  vmId: string
}): string => `${targetNode}/qemu/${vmId}`

export { provisionDir, vmGuestId, vmSettings }
