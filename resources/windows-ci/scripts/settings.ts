import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { loadApi, loadNode } from "../../k8s-ci/scripts/settings"
import {
  apiUsername,
  cores,
  cpuUnits,
  diskGiB,
  memoryMiB,
  network,
  vmId,
  vmName,
} from "./vm"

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
