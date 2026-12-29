import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import {
  checkHostKeys,
  joinSshPublicKeys,
  parseSshPublicKeyFields,
  parseSshPublicKeys,
  requestSigning,
  savedHost,
  saveRebuiltHostKey,
} from "@ha/ssh-public-keys"
import * as terraform from "@ha/terraform"
import path from "path"
import { v4 as uuid } from "uuid"
import deploy from "./deploy"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Provisioning the Tailscale exit node")
  const ip1 = await configurationApi.get("tailscale/ip")
  const gateway = await configurationApi.get("unifi/ip")
  const pmPassword = await configurationApi.get("pve-next/password")
  const hostname = `tailscale-${uuid()}`
  // Both Pi-holes, so the exit node's tailscaled (which forwards DNS through the
  // OS resolver) fails over when one is down. Proxmox takes the two addresses
  // space-separated in a single nameserver setting. This applies only to a newly
  // created container; provision cannot modify the existing exit node (see
  // apps/tailscale/README.md for the in-place pct commands).
  const pihole1 = await configurationApi.get("pihole/ip")
  const pihole2 = await configurationApi.get("pihole2/ip")
  const nameserver = `${pihole1} ${pihole2}`

  // One public key per line in each field; the container takes them as one
  // newline-separated string.
  const sshKey = joinSshPublicKeys(
    parseSshPublicKeyFields([
      {
        field: "proxmox/ssh-key/public",
        value: await configurationApi.get("proxmox/ssh-key/public"),
      },
      {
        field: "dev/ssh-key/public",
        value: await configurationApi.get("dev/ssh-key/public"),
      },
    ]),
  )

  // Before Terraform, so that a wrong key stops the run with no container made.
  const pveNext = await savedHost(configurationApi, "pve-next")
  await checkHostKeys([pveNext])

  // Before Terraform, so a request nobody approves leaves no half-made container.
  for (const key of parseSshPublicKeys(
    "proxmox-ssh-key/public",
    await configurationApi.get("proxmox-ssh-key/public"),
  )) {
    await requestSigning(`root@${pveNext.address}`, key)
  }

  const vmId = ip1.split(".").slice(1).join("")

  var vars = {
    ip: `${ip1}/8`,
    gateway,
    pmApiUrl: `https://${pveNext.address}:8006/api2/json`,
    pmUsername: "root@pam",
    pmPassword,
    sshKey,
    hostname,
    nameserver,
    vmId,
  }

  await terraform.apply(
    vars,
    path.join(__dirname, "..", "src", "provision"),
    path.join(__dirname, "..", ".terraform"),
  )

  await runPlaybook(
    path.join(__dirname, "..", "src", "provision", "provision.yml"),
    [pveNext],
    {
      vmId,
    },
  )

  await saveRebuiltHostKey("tailscale", proxmox)

  await deploy(configurationApi)
}

export default run
