import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import { v4 as uuid } from "uuid"
import deploy from "./deploy"

/**
 * Pi-hole 1 is an LXC on pve-next (Terraform). Pi-hole 2 is a container on the
 * TrueNAS host (apps/truenas, src/containers), so losing pve-next does not take
 * both DNS servers down. Pi-hole 2 takes the address of the old Proxmox
 * container (pihole2/ip), so the captain stops that container first; it is left
 * in place as the rollback and never destroyed here.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Provisioning Pi-hole")
  const ip1 = await configurationApi.get("pihole/ip")
  const ip2 = await configurationApi.get("pihole2/ip")
  const gateway = await configurationApi.get("unifi/ip")
  const pveHost = await configurationApi.get("proxmox/host/pve")
  const pmUsername = await configurationApi.get("proxmox/username")
  const pmPassword = await configurationApi.get("proxmox/password")

  const proxmoxSshKey = await configurationApi.get("proxmox/ssh-key/public")
  const devSshKey = await configurationApi.get("dev/ssh-key/public")
  const haSshKey = await configurationApi.get("home-assistant/ssh-key-public")
  const sshKeys = [proxmoxSshKey, devSshKey, haSshKey].map((key) =>
    key.trim(),
  )

  const vmId = ip1.split(".").slice(1).join("")

  const vars = {
    ip: `${ip1}/8`,
    gateway,
    pmApiUrl: `https://${pveHost}/api2/json`,
    pmUsername,
    pmPassword,
    sshKey: sshKeys.join("\n"),
    hostname: `pihole1-${uuid()}`,
    nameserver: "1.1.1.1",
    vmId,
  }

  await terraform.apply(
    vars,
    path.join(__dirname, "..", "src", "provision"),
    path.join(__dirname, "..", ".terraform"),
  )

  const proxmoxIp = await configurationApi.get("proxmox/ip")
  await runPlaybook(
    path.join(__dirname, "..", "src", "provision", "startContainer.yml"),
    [proxmoxIp],
    {
      vmId,
    },
  )

  await provisionOnTrueNAS(configurationApi, ip2, gateway, sshKeys)

  await deploy(configurationApi)
}

/**
 * Creates Pi-hole 2 as a TrueNAS container. truenas/ip and truenas/username are
 * the same values apps/truenas reads. truenas/pihole2-nic is required: it names
 * the NAS bridge or interface on the Pi-holes' layer 2 network, which nothing in
 * the repo can tell, so the play fails without it rather than guess.
 */
const provisionOnTrueNAS = async (
  configurationApi: ConfigurationApi<Configuration>,
  ip2: string,
  gateway: string,
  sshKeys: string[],
): Promise<void> => {
  const truenasIp = await configurationApi.get("truenas/ip")
  const truenasUsername = await configurationApi.get("truenas/username")
  const nic = await configurationApi.get("truenas/pihole2-nic")

  await runPlaybook(
    path.join(
      __dirname,
      "..",
      "..",
      "truenas",
      "src",
      "containers",
      "index.yml",
    ),
    [truenasIp],
    {
      ansible_user: truenasUsername,
      container_name: "pihole2",
      container_ip: ip2,
      container_gateway: gateway,
      container_ssh_keys: sshKeys,
      container_nic_attach: nic,
    },
  )
}

export default run
