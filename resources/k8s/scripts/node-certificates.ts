import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { existingHostKeyArgs, jobLogin } from "@ha/ssh-public-keys"
import { execFile } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "path"
import { requireConfig } from "./config"

/** The certificate each node's API serves, unless someone gave it another (pveproxy-ssl.pem). */
const NODE_CERTIFICATES = "/etc/pve/nodes/*/pve-ssl.pem"

/**
 * Makes Terraform, started after this, trust the certificates of the cluster's nodes. A job of
 * the reviewed list runs where nothing trusts them, so they are read from a node over SSH, and
 * only from the node whose host key the job was handed: read without that check they could be
 * anyone's.
 *
 * The nodes' own certificates, never the cluster's CA: SSL_CERT_FILE reaches every TLS
 * connection Terraform makes, the state bucket's and the provider downloads' too, and whoever
 * holds the CA's key, every node, could then stand in for those. A node's certificate cannot
 * sign another, and names only that node. Terraform is a Go program: SSL_CERT_FILE replaces its
 * bundle file, and it still reads the system's certificate folder, so the public certificates
 * stay trusted.
 */
const trustNodeCertificates = async (
  configurationApi: ConfigurationApi<Configuration>,
  folder: string,
): Promise<void> => {
  const job = jobLogin()
  if (!job) return
  // Every node reads every node's certificate, so pve-next answers for the node the API names.
  const host = await requireConfig(configurationApi, "pve-next/host")
  const certificates = await new Promise<string>((resolve, reject) => {
    execFile(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=20",
        ...existingHostKeyArgs(host, job.knownHostsFile),
        `root@${host}`,
        `cat ${NODE_CERTIFICATES}`,
      ],
      // Named so that the job's ssh and agent are the ones used.
      { env: process.env },
      (error, stdout) =>
        error
          ? reject(
              new Error(
                `Could not read the nodes' certificates from ${host}: ${error.message}. Nothing was changed.`,
              ),
            )
          : resolve(stdout),
    )
  })
  mkdirSync(folder, { recursive: true })
  const file = path.join(folder, "pve-nodes.pem")
  writeFileSync(file, certificates)
  process.env.SSL_CERT_FILE = file
}

export { trustNodeCertificates }
