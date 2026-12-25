import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { requireConfig } from "../../k8s-ci/scripts/config"
import {
  apiUsername,
  clusterNodeName,
  cores,
  cpuUnits,
  diskGiB,
  memoryMiB,
  network,
  vmId,
  vmName,
} from "./vm"

const hostnamePattern = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/

/** The second node: its Proxmox name and the address Ansible connects to. */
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
    nodeHost: await requireConfig(configurationApi, "pve-node-2/host"),
  }
}

/** The Proxmox API, which Terraform reaches on pve-next. */
const loadApi = async (configurationApi: ConfigurationApi<Configuration>) => ({
  pveHost: await requireConfig(configurationApi, "pve-next/host"),
  pmPassword: await requireConfig(configurationApi, "pve-next/password", {
    verbatim: true,
  }),
})

type Settings = Awaited<ReturnType<typeof loadNode>> &
  Awaited<ReturnType<typeof loadApi>>

const terraformVars = (
  settings: Settings,
  diskStorage: string,
  installMedia: boolean,
): Record<string, string | number | boolean> => ({
  pmApiUrl: `https://${settings.pveHost}:8006/api2/json`,
  pmUsername: apiUsername,
  pmPassword: settings.pmPassword,
  targetNode: settings.nodeName,
  vmId,
  vmName,
  diskStorage,
  cores,
  cpuUnits,
  memoryMiB,
  diskGiB,
  vlanTag: network.vlanTag,
  installMedia,
})

export { loadApi, loadNode, terraformVars }
export type { Settings }
