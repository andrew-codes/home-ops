import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { joinSshPublicKeys } from "@ha/ssh-public-keys"
import * as terraform from "@ha/terraform"
import path from "path"
import { v4 as uuid } from "uuid"
import deploy from "./deploy"
import { getSshKeys, provisionOnTrueNAS } from "./provision-pihole2"

/**
 * Pi-hole 1 is an LXC on pve-next (Terraform). Pi-hole 2 is a container on the
 * TrueNAS host (apps/truenas, src/containers), so losing pve-next does not take
 * both DNS servers down. Pi-hole 2 takes the address of the old Proxmox
 * container (pihole2/ip), which was destroyed on 2026-12-15. If a rollback has
 * restored that container, it has to be stopped before this runs.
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

  const sshKeys = await getSshKeys(configurationApi)

  const vmId = ip1.split(".").slice(1).join("")

  const vars = {
    ip: `${ip1}/8`,
    gateway,
    pmApiUrl: `https://${pveHost}/api2/json`,
    pmUsername,
    pmPassword,
    sshKey: joinSshPublicKeys(sshKeys),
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

export default run
