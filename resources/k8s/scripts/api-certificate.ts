import {
  existingHostKeyArgs,
  jobLogin,
  ownConnection,
} from "@ha/ssh-public-keys"
import { X509Certificate } from "node:crypto"
import { execFile } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "path"

/**
 * Prints the certificate the node's API presents now. The files do not tell: pveproxy leaves
 * pveproxy-ssl.pem alone when its key is missing, and loads a new file only when it restarts.
 * Over loopback, so no other machine can answer.
 */
const PRESENTED_CERTIFICATE =
  "timeout 20 openssl s_client -connect 127.0.0.1:8006 </dev/null | openssl x509"

/** The domain the node is in, on the first line, and then the certificate. */
const DOMAIN_AND_CERTIFICATE = `echo "$(hostname -d)"; ${PRESENTED_CERTIFICATE}`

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
        ...ownConnection,
        `root@${host}`,
        DOMAIN_AND_CERTIFICATE,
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

/** The Proxmox node whose API Terraform signs in to. Its address is `pve-next/host`. */
const API_NODE = "pve-next"

/**
 * The first name on the certificate that is not the node's own, as Node writes it. Node quotes a
 * name that holds a comma, so one name cannot pass for two. The node's full name is compared
 * whole: the same short name in another domain is another server.
 */
const otherName = (
  certificate: X509Certificate,
  host: string,
  fullName: string,
): string | undefined => {
  const own = [
    `IP Address:${host}`,
    "IP Address:127.0.0.1",
    "IP Address:0:0:0:0:0:0:0:1",
    "DNS:localhost",
    `DNS:${API_NODE}`,
    `DNS:${fullName}`,
  ].map((name) => name.toLowerCase())
  return certificate.subjectAltName
    ?.split(", ")
    .find((name) => !own.includes(name.toLowerCase()))
}

/** The one certificate in what the node printed, when trusting it trusts that server alone. */
const serverCertificate = (printed: string, host: string): string => {
  const refuse = (why: string) =>
    new Error(
      `Cannot trust the certificate of the Proxmox API at ${host}: ${why}. Nothing was changed.`,
    )
  const [domain, ...presented] = printed.split("\n")
  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(presented.join("\n"))
  } catch {
    throw refuse("the node printed no certificate")
  }
  if (certificate.ca) {
    throw refuse(
      "it can sign other certificates, so trusting it would trust every server it signs",
    )
  }
  if (!certificate.checkIP(host)) {
    throw refuse("it does not list that address")
  }
  const fullName = domain ? `${API_NODE}.${domain}` : API_NODE
  const other = otherName(certificate, host, fullName)
  if (other) {
    throw refuse(
      `it lists ${other}, which is not a name of ${fullName}, so trusting it would trust another server too. Give ${API_NODE} a certificate with its own names alone, or run resource-k8s:vm-plan on a computer that already trusts this one`,
    )
  }
  return certificate.toString()
}

/**
 * Makes Terraform, started after this, trust the certificate the Proxmox API at `host` presents. A
 * job of the reviewed list runs where nothing trusts it, so it is read from the node over SSH,
 * and only from the node whose host key the job was handed: read without that check it could be
 * anyone's. Every other run relies on what its computer already trusts.
 *
 * That one certificate, never an authority, and only with pve-next's own names: SSL_CERT_FILE
 * reaches every TLS connection Terraform makes, the state bucket's and the provider downloads'
 * too. Whoever holds an authority's key, which for the cluster's CA is every node, or the key of a
 * certificate that also names one of those servers, could then stand in for it. Terraform is a Go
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
