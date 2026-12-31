import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import { readFileSync } from "fs"
import path from "path"
import { parse } from "yaml"

import { syncBuckets, whySyncCannotUse } from "./b2-sync-key"
import { storageVars } from "./storage-vars"

const deployDir = path.join(__dirname, "..", "src", "deploy")

const readOptional = async (
  configurationApi: ConfigurationApi<Configuration>,
  name:
    | "truenas/b2-key-id"
    | "truenas/b2-key"
    | "truenas/b2-bucket"
    | "firstmate-vm/truenas-username",
): Promise<string | undefined> => {
  try {
    const value = await configurationApi.get(name)
    return value ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Sends TrueNAS metrics (Graphite exporter) and logs (remote syslog) to the
 * cluster. The TrueNAS address and SSH user are optional: when either is not
 * in 1Password yet, this logs a warning and does nothing. truenas/health-dir
 * is required once those two are set.
 *
 * 1Password also owns the Backblaze B2 cloud credential: truenas/b2-key-id and
 * truenas/b2-key (and optionally truenas/b2-bucket) are applied by the
 * playbook. They are optional; without the key the play uses the credential
 * that already exists on the NAS by name. A key that Backblaze refuses, that a
 * cloud sync cannot use or that could not be checked never reaches the playbook,
 * so it cannot replace the key the NAS syncs with.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Deploying TrueNAS observability configuration")

  let truenasIp: string
  let truenasUsername: string
  try {
    truenasIp = await configurationApi.get("truenas/ip")
    truenasUsername = await configurationApi.get("truenas/username")
  } catch (error) {
    logger.warn(
      "truenas/ip or truenas/username is not set in 1Password; nothing to configure.",
    )
    logger.warn(error)
    return
  }
  // Before a value goes into the environment below: without a usable host key nothing is sent.
  const truenas = await savedHost(configurationApi, "truenas", truenasIp)
  const playbook = path.join(deployDir, "index.yml")
  // The storage guard is the one change made on its own, so a run of its tag
  // alone reads only what the guard uses and signs in to nothing else. The guard
  // keeps its start-up script in truenas/health-dir.
  if (process.env.ANSIBLE_RUN_TAGS === "storage-guard") {
    await runPlaybook(playbook, [truenas], {
      ansible_user: truenasUsername,
      health_dir: await configurationApi.get("truenas/health-dir"),
    })
    return
  }
  const observabilityHost = await configurationApi.get("k8s/ip")
  // The Proxmox host, the only host the isos NFS export is open to
  // (tasks/isos-nfs.yml). Not a secret; the same item apps/pve deploys to.
  const proxmoxHost = await configurationApi.get("pve-next/host")
  // Directory on a pool dataset (under /mnt) that holds the health collector.
  // Required: the cron job's command is capped at 1024 characters, so it
  // cannot carry the script.
  const healthDir = await configurationApi.get("truenas/health-dir")

  const b2KeyId = await readOptional(configurationApi, "truenas/b2-key-id")
  const b2Key = await readOptional(configurationApi, "truenas/b2-key")
  const b2Bucket = await readOptional(configurationApi, "truenas/b2-bucket")
  const extraVars: Record<string, string> = {}
  // The account firstmate mounts the Home Assistant config share with. Not a
  // secret. Without it only truenas_smb_user is given access.
  const firstmateUser = await readOptional(
    configurationApi,
    "firstmate-vm/truenas-username",
  )
  if (firstmateUser) {
    extraVars.truenas_firstmate_user = firstmateUser
  } else {
    logger.warn(
      "firstmate-vm/truenas-username is not set in 1Password; only the SSH user is given access to the Home Assistant config dataset.",
    )
  }
  const b2Problem =
    b2KeyId && b2Key
      ? await whySyncCannotUse(
          { id: b2KeyId, key: b2Key },
          syncBuckets(
            parse(
              readFileSync(
                path.join(deployDir, "vars", "cloudsync.yml"),
                "utf8",
              ),
            ),
            b2Bucket,
          ),
        )
      : undefined
  const b2Warning =
    b2Problem &&
    `The Backblaze key in 1Password (truenas/b2-key-id and truenas/b2-key) is not applied to the NAS: ${b2Problem}. A cloud credential the NAS already has stays as it is.`
  if (b2KeyId && b2Key && !b2Warning) {
    // Environment variables, not extra vars: the playbook command line is
    // visible in the process list and in logs. The playbook reads them with
    // lookup('env', ...) and never prints them.
    process.env.TRUENAS_B2_KEY_ID = b2KeyId
    process.env.TRUENAS_B2_KEY = b2Key
  } else {
    logger.warn(
      b2Warning ??
        "truenas/b2-key-id or truenas/b2-key is not set in 1Password; skipping the cloud credential. The cloud sync tasks use the existing credential by name.",
    )
    delete process.env.TRUENAS_B2_KEY_ID
    delete process.env.TRUENAS_B2_KEY
  }
  if (b2Bucket) {
    // Not a secret.
    extraVars.truenas_cloudsync_bucket = b2Bucket
  }

  // The NUT monitor user and password for the UPS service (tasks/ups.yml). As
  // environment variables, like the B2 key: the command line is visible.
  try {
    process.env.TRUENAS_NUT_USER = await configurationApi.get(
      "nut/monitor-username",
    )
    process.env.TRUENAS_NUT_PASSWORD = await configurationApi.get(
      "nut/monitor-password",
    )
  } catch {
    logger.warn(
      "nut/monitor-username or nut/monitor-password is not set in 1Password; the UPS task will stop if a driver is set.",
    )
    delete process.env.TRUENAS_NUT_USER
    delete process.env.TRUENAS_NUT_PASSWORD
  }

  await runPlaybook(playbook, [truenas], {
    ansible_user: truenasUsername,
    observability_host: observabilityHost,
    health_dir: healthDir,
    truenas_isos_nfs_hosts: [proxmoxHost],
    truenas_iscsi_portal_ip: truenasIp,
    // The portal and target changes may drop live iSCSI sessions, so a normal
    // deploy only reports them (tasks/iscsi-exposure.yml). The captain applies
    // them with TRUENAS_ISCSI_EXPOSURE=apply.
    truenas_iscsi_exposure_apply:
      process.env.TRUENAS_ISCSI_EXPOSURE === "apply",
    // The second 10G port and the path of the iSCSI targets. The play keeps them
    // on the storage address unless TRUENAS_ISCSI_PATH says otherwise, and the
    // paths that use that address wait for STORAGE_LINKS_CABLED=confirmed.
    ...storageVars(process.env),
    ...extraVars,
  }).finally(() => {
    // Again at the end, because the play's output pushes the first one out of sight.
    if (b2Warning) logger.warn(b2Warning)
  })
}

export default run
