import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  joinSshPublicKeys,
  parseSshPublicKeyFields,
  savedHost,
} from "@ha/ssh-public-keys"
import { requireConfig } from "./config"
import {
  apiUsername,
  clusterNodeName,
  cores,
  cpuUnits,
  diskGiB,
  memoryMiB,
  nameservers,
  network,
  snippetName,
  snippetStorage,
  startupOrder,
  templateId,
  vmId,
  vmName,
} from "./vm"

const hostnamePattern = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/

/** The second node: its Proxmox name, and the address and host key Ansible connects to. */
const loadNode = async (configurationApi: ConfigurationApi<Configuration>) => {
  const nodeName = await requireConfig(configurationApi, "pve-node-2/hostname")
  if (
    !hostnamePattern.test(nodeName) ||
    nodeName.toLowerCase() === clusterNodeName
  ) {
    throw new Error(
      `The hostname field of the pve-node-2 item must be the second node's own host name, not ${clusterNodeName}'s.`,
    )
  }
  return {
    nodeName,
    nodeHost: await savedHost(configurationApi, "pve-node-2"),
  }
}

/** The Proxmox API, which Terraform reaches on pve-next. */
const loadApi = async (configurationApi: ConfigurationApi<Configuration>) => ({
  pveHost: await requireConfig(configurationApi, "pve-next/host"),
  pmPassword: await requireConfig(configurationApi, "pve-next/password", {
    verbatim: true,
  }),
})

/** What `provision` and `destroy` need from 1Password. */
const loadSettings = async (
  configurationApi: ConfigurationApi<Configuration>,
) => ({
  ...(await loadNode(configurationApi)),
  ...(await loadApi(configurationApi)),
  sshPublicKeys: parseSshPublicKeyFields([
    {
      field: "proxmox/ssh-key/public",
      value: await requireConfig(configurationApi, "proxmox/ssh-key/public"),
    },
    {
      field: "dev/ssh-key/public",
      value: await requireConfig(configurationApi, "dev/ssh-key/public"),
    },
  ]),
})

type Settings = Awaited<ReturnType<typeof loadSettings>>

/** Terraform variables. The API is pve-next's, which manages every node of the cluster. */
const terraformVars = (
  settings: Settings,
  diskStorage: string,
): Record<string, string | number> => ({
  pmApiUrl: `https://${settings.pveHost}:8006/api2/json`,
  pmUsername: apiUsername,
  pmPassword: settings.pmPassword,
  targetNode: settings.nodeName,
  vmId,
  vmName,
  sourceTemplateId: templateId,
  diskStorage,
  snippetStorage,
  snippetName,
  ip: `${network.address}/${network.prefixLength}`,
  gateway: network.gateway,
  vlanTag: network.vlanTag,
  nameserver: nameservers,
  // Proxmox takes the keys as one newline-separated string.
  sshKey: joinSshPublicKeys(settings.sshPublicKeys),
  cores,
  cpuUnits,
  memoryMiB,
  diskGiB,
  startupOrder,
})

export { loadApi, loadNode, loadSettings, terraformVars }
export type { Settings }
