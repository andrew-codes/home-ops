import { existingHostKeyArgs, jobLogin } from "@ha/ssh-public-keys"
import { X509Certificate } from "node:crypto"
import { execFile } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "path"

/** Prints the certificate file pveproxy serves: the node's own, when someone gave it one. */
const SERVED_CERTIFICATE =
  "cd /etc/pve/local && if [ -e pveproxy-ssl.pem ]; then cat pveproxy-ssl.pem; else cat pve-ssl.pem; fi"

const readFromNode = (host: string, knownHostsFile: string): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=20",
        ...existingHostKeyArgs(host, knownHostsFile),
        `root@${host}`,
        SERVED_CERTIFICATE,
      ],
      // Named so that the job's ssh and agent are the ones used.
      { env: process.env },
      (error, stdout) =>
        error
          ? reject(
              new Error(
                `Could not read the API's certificate from ${host}: ${error.message}. Nothing was changed.`,
              ),
            )
          : resolve(stdout),
    )
  })

/**
 * The server's certificate in the file a node serves. The file may go on with the authorities
 * that signed it, which are left out: see trustApiCertificate.
 */
const serverCertificate = (served: string, host: string): string => {
  const refuse = (why: string) =>
    new Error(
      `Cannot trust the certificate of the Proxmox API at ${host}: ${why}. Nothing was changed.`,
    )
  let certificate: X509Certificate
  try {
    // Reads the first certificate, which is the one pveproxy presents as its own.
    certificate = new X509Certificate(served)
  } catch {
    throw refuse("the node's file holds no certificate")
  }
  if (certificate.ca) {
    throw refuse(
      "it can sign other certificates, so trusting it would trust every server it signs",
    )
  }
  if (!certificate.checkIP(host)) {
    throw refuse("it does not list that address")
  }
  return certificate.toString()
}

/**
 * Makes Terraform, started after this, trust the certificate the Proxmox API at `host` serves. A
 * job of the reviewed list runs where nothing trusts it, so it is read from the node over SSH,
 * and only from the node whose host key the job was handed: read without that check it could be
 * anyone's. Every other run relies on what its computer already trusts.
 *
 * That one certificate, never an authority: SSL_CERT_FILE reaches every TLS connection Terraform
 * makes, the state bucket's and the provider downloads' too, and whoever holds an authority's key,
 * which for the cluster's CA is every node, could then stand in for those. Terraform is a Go
 * program: SSL_CERT_FILE replaces its bundle file, and it still reads the system's certificate
 * folder, so the public certificates stay trusted.
 */
const trustApiCertificate = async (
  host: string,
  folder: string,
): Promise<void> => {
  const job = jobLogin()
  if (!job) return
  const certificate = serverCertificate(
    await readFromNode(host, job.knownHostsFile),
    host,
  )
  mkdirSync(folder, { recursive: true })
  const file = path.join(folder, "pve-api.pem")
  writeFileSync(file, certificate)
  process.env.SSL_CERT_FILE = file
}

export { trustApiCertificate }
