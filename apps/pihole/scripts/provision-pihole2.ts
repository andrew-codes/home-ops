import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import deploy from "./deploy"

/**
 * The public keys the Pi-holes accept. The same keys go onto Pi-hole 1 (via
 * Terraform) and Pi-hole 2 (via the TrueNAS container play).
 */
const getSshKeys = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<string[]> => {
  const proxmoxSshKey = await configurationApi.get("proxmox/ssh-key/public")
  const devSshKey = await configurationApi.get("dev/ssh-key/public")
  const haSshKey = await configurationApi.get("home-assistant/ssh-key-public")
  return [proxmoxSshKey, devSshKey, haSshKey].map((key) => key.trim())
}

/**
 * Creates Pi-hole 2 as a TrueNAS container. truenas/ip and truenas/username are
 * the same values apps/truenas reads. pihole2/nic is required: it names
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
  const nic = await configurationApi.get("pihole2/nic")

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

/**
 * Provisions only Pi-hole 2 on the TrueNAS host, then deploys both Pi-holes.
 * It reads no Proxmox setting and never runs Terraform, so it works while
 * `pihole:provision` (the Pi-hole 1 Terraform) is not safe to run.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Provisioning Pi-hole 2 on TrueNAS")
  const ip2 = await configurationApi.get("pihole2/ip")
  const gateway = await configurationApi.get("unifi/ip")
  const sshKeys = await getSshKeys(configurationApi)

  await provisionOnTrueNAS(configurationApi, ip2, gateway, sshKeys)

  await deploy(configurationApi)
}

export { getSshKeys, provisionOnTrueNAS }
export default run
