import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHosts } from "@ha/ssh-public-keys"
import path from "path"

/**
 * Sends the logs of the Proxmox guests this repo manages to the cluster's
 * VictoriaLogs, without running anything else on them. The guests are the Pi-hole
 * containers, the Tailscale container and the Kubernetes node VM. Any guest the
 * repo does not manage (Home Assistant OS, for one) needs the same rsyslog
 * forwarding by hand; see README.md#proxmox-guests.
 *
 * Run it again after provisioning a new guest, and add it to `guests` and `guestNames` here.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Deploying guest observability configuration")

  const guests = await savedHosts(configurationApi, [
    "pihole",
    "pihole2",
    "tailscale",
    "k8s-main",
  ])
  const [pihole, pihole2, tailscale, node] = guests
  const observabilityHost = node.address
  // Each guest's logs are stamped with this display name instead of its OS
  // hostname, which can be localhost or blank. The OS hostnames are not changed.
  const guestNames: Record<string, string> = {
    [pihole.address]: "pihole-1",
    [pihole2.address]: "pihole-2",
    [tailscale.address]: "tailscale",
    [observabilityHost]: "k8s-node",
  }

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "guest-observability.yml",
  )
  await runPlaybook(playbook, guests, {
    observability_host: observabilityHost,
    observability_guest_names: guestNames,
  })
}

export default run
