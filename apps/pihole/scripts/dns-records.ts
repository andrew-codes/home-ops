import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import { readDnsHosts } from "../src/dns-hosts"

// Sets only `dns.hosts` on both Pi-hole instances in one run. The deploy target
// sets the same records, with everything else it owns.
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const dnsHosts = await readDnsHosts(configurationApi)
  if (!dnsHosts) {
    return
  }

  logger.info(`Setting ${dnsHosts.length} dns.hosts records on both Pi-holes`)

  const ip = await configurationApi.get("pihole/ip")
  const ip2 = await configurationApi.get("pihole2/ip")
  const password = await configurationApi.get("pihole/password")

  await runPlaybook(
    path.join(__dirname, "..", "src", "dns-records", "index.yml"),
    [ip, ip2],
    { dnsHosts },
    undefined,
    { pihole_password: password },
  )
}

export default run
