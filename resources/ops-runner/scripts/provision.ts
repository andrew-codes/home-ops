import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import { joinSshPublicKeys, parseSshPublicKeys } from "@ha/ssh-public-keys"
import path from "path"
import { requireConfig } from "./settings"
import {
  apiUsername,
  assertEnabled,
  cores,
  diskGiB,
  diskStorage,
  memoryMiB,
  nodeName,
  runnerEnabled,
  vmId,
  vmName,
} from "./vm"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const terraformDataDir = path.join(__dirname, "..", ".terraform")

/** Creates the runner's VM. Disabled: see vm.ts. */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  assertEnabled()
  const read = (name: keyof Configuration) =>
    requireConfig(configurationApi, name)
  const pveHost = await read("pve-next/host")
  const vars = {
    enabled: runnerEnabled,
    pmApiUrl: `https://${pveHost}:8006/api2/json`,
    pmUsername: apiUsername,
    pmPassword: await read("pve-next/password"),
    targetNode: nodeName,
    vmId,
    vmName,
    sourceTemplateId: await read("proxmox/vm-template-id"),
    ip: `${await read("ops-runner/ip")}/8`,
    gateway: await read("unifi/ip"),
    nameserver: await read("proxmox/nameserver"),
    adminUsername: await read("ops-runner/username"),
    sshKey: joinSshPublicKeys(
      parseSshPublicKeys("ops-runner/public", await read("ops-runner/public")),
    ),
    cores,
    memoryMiB,
    diskGiB,
    diskStorage,
  }
  const result = await terraform.plan(vars, provisionDir, terraformDataDir)
  await terraform.applyPlan(result, vars, provisionDir, terraformDataDir)
}

export default run
