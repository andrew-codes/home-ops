import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import fs from "fs/promises"
import path from "path"
import deploy from "./deploy"
import { nodeHostname, vmIdFromIp } from "./node"

const provisionDir = path.join(__dirname, "..", "src", "provision")

/**
 * Terraform state from the time k8s-main was an LXC container would make the
 * apply destroy that container, which is the rollback. Refuse to run against
 * it; `nx run resource-k8s:clean/provision` removes it.
 */
const assertNoLxcState = async (): Promise<void> => {
  const state = await fs
    .readFile(path.join(provisionDir, "terraform.tfstate"), "utf8")
    .catch(() => "")
  if (state.includes('"proxmox_lxc"')) {
    throw new Error(
      "src/provision/terraform.tfstate still tracks an LXC container. Run `nx run resource-k8s:clean/provision` first so Terraform does not destroy it.",
    )
  }
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
  options?: Record<string, string>,
): Promise<void> => {
  await assertNoLxcState()

  const ip = (await configurationApi.get("k8s/ip")).value
  const gateway = (await configurationApi.get("unifi/ip")).value
  const pveHost = (await configurationApi.get("proxmox/host/pve")).value
  const pveNextHost = (await configurationApi.get("pve-next/host")).value
  const pmUsername = (await configurationApi.get("proxmox/username")).value
  const pmPassword = (await configurationApi.get("proxmox/password")).value
  const proxmoxSshKey = (await configurationApi.get("proxmox/ssh-key/public"))
    .value
  const devSshKey = (await configurationApi.get("dev/ssh-key/public")).value
  const sshKey = [proxmoxSshKey, devSshKey].join("\n")
  const nameserver = (await configurationApi.get("proxmox/nameserver")).value
  const sourceTemplateId = (
    await configurationApi.get("proxmox/vm-template-id")
  ).value
  const gpuPci = (await configurationApi.get("proxmox/gpu/pci")).value
  const gpuAudioPci = (await configurationApi.get("proxmox/gpu/audio-pci"))
    .value

  const vmId = vmIdFromIp(ip)

  // Puts the cloud-init user-data snippet and the Ubuntu cloud-image template
  // on pve-next, so the clone below has something to boot from.
  await runPlaybook(path.join(provisionDir, "pve-prepare.yml"), [pveNextHost], {
    hostname: nodeHostname,
    template_id: sourceTemplateId,
    ssh_public_keys: sshKey.split("\n").filter((key) => key.trim().length > 0),
  })

  await terraform.apply(
    {
      ip: `${ip}/8`,
      gateway,
      pmApiUrl: `https://${pveHost}/api2/json`,
      pmUsername: pmUsername,
      pmPassword,
      hostname: nodeHostname,
      sshKey,
      nameserver,
      vmId,
      targetNode: "pve-next",
      sourceTemplateId,
      gpuPci,
      gpuAudioPci,
    },
    provisionDir,
    path.join(__dirname, "..", ".terraform"),
  )

  await runPlaybook(path.join(provisionDir, "provision.yml"), [ip], {})

  await deploy(configurationApi, context, options)
}

export default run
