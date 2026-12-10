import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import { v4 as uuid } from "uuid"
import deploy from "./deploy"
import { getSshKeys, provisionOnTrueNAS } from "./provision-pihole2"

/**
 * Pi-hole 1 lives on pve-next, so the Terraform must talk to pve-next. The
 * proxmox/* settings are the old host's, so refuse to run while
 * proxmox/host/pve is not pve-next/host: the apply would authenticate against
 * the old host (a 401, or worse, a change to the old host). Whether the
 * container's vmid already exists on the host cannot be told from the settings;
 * see the README.
 */
const assertProxmoxTargetsPveNext = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const pveHost = (await configurationApi.get("proxmox/host/pve")).trim()
  const pveNextHost = (await configurationApi.get("pve-next/host")).trim()
  if (pveHost !== pveNextHost) {
    throw new Error(
      `Refusing to run the Pi-hole 1 Terraform: proxmox/host/pve (${pveHost}) is not pve-next/host (${pveNextHost}), so it points at the old Proxmox host, where Pi-hole 1 no longer lives. ` +
        "To provision only Pi-hole 2 on TrueNAS, run `nx run pihole:provision-pihole2`. " +
        "See apps/pihole/README.md before running this target: Pi-hole 1 on pve-next was restored from a backup, so its vmid already exists.",
    )
  }
}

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
  await assertProxmoxTargetsPveNext(configurationApi)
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

export default run
