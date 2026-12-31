import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import {
  checkHostKeys,
  joinSshPublicKeys,
  parseSshPublicKeys,
  requestSigning,
  savedHost,
  saveRebuiltHostKey,
} from "@ha/ssh-public-keys"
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
  _context?: unknown,
  options: { createPihole1?: boolean | string } = {},
): Promise<void> => {
  // Pi-hole 1 on pve-next was restored from a backup, so Terraform does not know it and an
  // ordinary run has nothing to create. Before any read, so a refused run touches nothing.
  if (String(options.createPihole1) !== "true") {
    throw new Error(
      "pihole:provision creates Pi-hole 1, which already exists on pve-next, so it did nothing. For Pi-hole 2, run `yarn nx run pihole:provision-pihole2`. Only to make a lost Pi-hole 1 again, run `yarn nx run pihole:provision --createPihole1=true`.",
    )
  }
  logger.info("Provisioning Pi-hole")
  const ip1 = await configurationApi.get("pihole/ip")
  const ip2 = await configurationApi.get("pihole2/ip")
  const gateway = await configurationApi.get("unifi/ip")
  const pmPassword = await configurationApi.get("pve-next/password")

  const sshKeys = await getSshKeys(configurationApi)

  // Before Terraform, so that a wrong key on either machine stops the run with no container made.
  const pveNext = await savedHost(configurationApi, "pve-next")
  const truenas = await savedHost(configurationApi, "truenas")
  await checkHostKeys([pveNext, truenas])

  // Before Terraform, so a request nobody approves leaves no half-made container.
  for (const key of parseSshPublicKeys(
    "proxmox-ssh-key/public",
    await configurationApi.get("proxmox-ssh-key/public"),
  )) {
    await requestSigning(`root@${pveNext.address}`, key)
  }

  const vmId = ip1.split(".").slice(1).join("")

  const vars = {
    ip: `${ip1}/8`,
    gateway,
    pmApiUrl: `https://${pveNext.address}:8006/api2/json`,
    pmUsername: "root@pam",
    pmPassword,
    sshKey: joinSshPublicKeys(sshKeys),
    hostname: `pihole1-${uuid()}`,
    nameserver: "1.1.1.1",
    vmId,
  }

  const provisionDir = path.join(__dirname, "..", "src", "provision")
  const dataDir = path.join(__dirname, "..", ".terraform")
  const plan = await terraform.plan(vars, provisionDir, dataDir)
  // The option is for a lost Pi-hole 1. Once the state holds it again, any plan would change the
  // running one.
  const changes = (plan.resource_changes ?? [])
    .map(({ address, change }) => `${address} ${change.actions.join("+")}`)
    // "forget" only drops the old Pi-hole 2 from the state (provision.tf's removed block).
    .filter(
      (line) =>
        !line.endsWith(" no-op") &&
        !/^proxmox_lxc\.pihole2(\[0\])? forget$/.test(line),
    )
  if (changes.join() !== "proxmox_lxc.pihole1[0] create") {
    throw new Error(
      `pihole:provision only creates a lost Pi-hole 1, and the Terraform plan does not (${changes.join(", ") || "no changes"}), so nothing was changed. If an earlier run made the container and then stopped, run \`pct start ${vmId}\` on pve-next, then \`scripts/bin/save-host-key pihole --through pve-next\`, then \`yarn nx run pihole:provision-pihole2\`.`,
    )
  }
  await terraform.applyPlan(plan, vars, provisionDir, dataDir)

  await runPlaybook(
    path.join(__dirname, "..", "src", "provision", "startContainer.yml"),
    [pveNext],
    {
      vmId,
    },
  )

  await saveRebuiltHostKey("pihole", pveNext)

  await provisionOnTrueNAS(configurationApi, truenas, ip2, gateway, sshKeys)
  await saveRebuiltHostKey("pihole2", truenas)

  await deploy(configurationApi)
}

export default run
