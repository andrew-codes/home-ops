import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { existingHostKeyArgs, jobLogin } from "@ha/ssh-public-keys"
import { execFile } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "path"
import { requireConfig } from "./config"

/** The CA that signs the API certificate of every node of the cluster. */
const CA_PATH = "/etc/pve/pve-root-ca.pem"

/**
 * Makes Terraform, started after this, trust the cluster's CA. A job of the reviewed list runs
 * where nothing trusts it, so the CA is read from a node over SSH, and only from the node whose
 * host key the job was handed: a CA read without that check could be anyone's. Terraform is a
 * Go program: SSL_CERT_FILE replaces its bundle file, and it still reads the system's
 * certificate folder, so the state backend's public certificate stays trusted.
 */
const trustClusterCa = async (
  configurationApi: ConfigurationApi<Configuration>,
  folder: string,
): Promise<void> => {
  const job = jobLogin()
  if (!job) return
  // Every node holds the same CA, so pve-next answers for the node the API address names.
  const host = await requireConfig(configurationApi, "pve-next/host")
  const certificate = await new Promise<string>((resolve, reject) => {
    execFile(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=20",
        ...existingHostKeyArgs(host, job.knownHostsFile),
        `root@${host}`,
        `cat ${CA_PATH}`,
      ],
      // Named so that the job's ssh and agent are the ones used.
      { env: process.env },
      (error, stdout) =>
        error
          ? reject(
              new Error(
                `Could not read the cluster's certificate from ${host}: ${error.message}. Nothing was changed.`,
              ),
            )
          : resolve(stdout),
    )
  })
  mkdirSync(folder, { recursive: true })
  const file = path.join(folder, "pve-root-ca.pem")
  writeFileSync(file, certificate)
  process.env.SSL_CERT_FILE = file
}

export { trustClusterCa }
