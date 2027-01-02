import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHosts } from "@ha/ssh-public-keys"
import path from "path"
import { readDnsHosts } from "../src/dns-hosts"
import deployObservability from "./deploy-observability"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Deploying Pi-hole")
  const hosts = await savedHosts(configurationApi, ["pihole", "pihole2"])
  const password = await configurationApi.get("pihole/password")
  const dhcpIp = await configurationApi.get("unifi/ip")
  const cidr = await configurationApi.get("tailscale/subnet-routes")
  const dnsHosts = await readDnsHosts(configurationApi)

  const deploymentPath = path.join(__dirname, "..", "src", "deployment")
  await runPlaybook(
    path.join(deploymentPath, "index.yml"),
    hosts,
    {
      dhcpIp,
      cidr,
      // Left out when 1Password has no gateway address, so the play then leaves
      // the records on both Pi-holes as they are.
      ...(dnsHosts && { pihole_dns_hosts: dnsHosts }),
      // Pi-hole 2 is a fresh Debian 13 (trixie) container, and the pinned Pi-hole
      // installer only lists Debian 11 and 12 as supported, so it stops. The play
      // passes PIHOLE_SKIP_OS_CHECK to the installer only for a fresh install on
      // Debian 13; a host that already has Pi-hole never runs the installer. See
      // the comments in src/deployment/index.yml.
      pihole_skip_os_check: true,
      // pihole_reinstall is never set here: reinstalling a live Pi-hole is a
      // manual, one host decision (README, "Reinstall").
    },
    undefined,
    { pihole_password: password },
  )
  await deployObservability(configurationApi)
}

export default run
