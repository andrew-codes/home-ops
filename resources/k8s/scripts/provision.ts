import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import fs from "fs/promises"
import path from "path"
import deploy from "./deploy"
import { requireConfig } from "./config"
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

  const ip = await requireConfig(configurationApi, "k8s/ip")
  const gateway = await requireConfig(configurationApi, "unifi/ip")
  const pveHost = await requireConfig(configurationApi, "proxmox/host/pve")
  const pveNextHost = await requireConfig(configurationApi, "pve-next/host")
  const pmUsername = await requireConfig(configurationApi, "proxmox/username")
  const pmPassword = await requireConfig(configurationApi, "proxmox/password")
  const proxmoxSshKey = await requireConfig(
    configurationApi,
    "proxmox/ssh-key/public",
  )
  const devSshKey = await requireConfig(configurationApi, "dev/ssh-key/public")
  const sshKey = [proxmoxSshKey, devSshKey].join("\n")
  const nameserver = await requireConfig(configurationApi, "proxmox/nameserver")
  const sourceTemplateId = await requireConfig(
    configurationApi,
    "proxmox/vm-template-id",
  )
  const gpuPci = await requireConfig(configurationApi, "proxmox/gpu/pci")
  const gpuAudioPci = await requireConfig(
    configurationApi,
    "proxmox/gpu/audio-pci",
  )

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
