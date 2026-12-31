import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  joinSshPublicKeys,
  parseSshPublicKeyFields,
  savedHost,
} from "@ha/ssh-public-keys"
import path from "path"
import { requireConfig } from "./config"
import { nodeHostname, vmIdFromIp, vmTemplateId } from "./node"

const provisionDir = path.join(__dirname, "..", "src", "provision")

const sourceNode = "pve-next"
const nodeNamePattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i

/**
 * The second node's name in Proxmox. `provision` runs where the VM runs on this node, and it
 * resets kubeadm, so a field that names pve-next would let it through before the move.
 */
const secondNodeName = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<string> => {
  const name = await requireConfig(configurationApi, "pve-node-2/hostname")
  if (!nodeNamePattern.test(name) || name.toLowerCase() === sourceNode) {
    throw new Error(
      `The hostname field of the pve-node-2 item must be the second node's own host name, not ${sourceNode}'s.`,
    )
  }
  return name
}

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
  const pveNextHost = await requireConfig(configurationApi, "pve-next/host")
  const pmPassword = await requireConfig(configurationApi, "pve-next/password")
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
    pveNextHost,
    sshPublicKeys,
    sourceTemplateId: vmTemplateId,
    terraformVars: {
      ip: `${ip}/8`,
      gateway,
      // Any node's API plans for the whole cluster. pve-next's is the one whose certificate the
      // computers that run this trust (README.md, "The Proxmox certificate").
      pmApiUrl: `https://${pveNextHost}:8006/api2/json`,
      pmUsername: "root@pam",
      pmPassword,
      hostname: nodeHostname,
      sshKey,
      nameserver,
      vmId: vmIdFromIp(ip),
      // The node the VM is meant to run on, once `move-node` has moved it there
      // (src/provision/move-node.yml), by its name in Proxmox, which is not the title of its
      // 1Password item. Until the move the VM is on pve-next, and this target plans an in-place
      // update that the provider sends as a live migration of the running VM, so `provision`
      // refuses unless the VM is on this node.
      targetNode: await secondNodeName(configurationApi),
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
  return {
    ...settings,
    pveNextHost: await savedHost(
      configurationApi,
      "pve-next",
      settings.pveNextHost,
    ),
    vmNodeHost: await savedHost(configurationApi, "pve-node-2"),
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

export { provisionDir, terraformSettings, vmGuestId, vmSettings }
