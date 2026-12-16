import { execFile as execFileCb } from "node:child_process"
import { promisify } from "node:util"
import { env } from "node:process"
import { ConfigurationApi } from "@ha/configuration-api"

const execFile = promisify(execFileCb)

const toOnePasswordReference = (secretName: string, vault: string): string => {
  const parts = secretName.split("/")
  if (parts.length === 1) {
    return `op://${vault}/${secretName}/credential`
  }
  const rawField = parts[parts.length - 1]
  const field = rawField.replace(/\.[^.]+$/, "")
  const item = parts.slice(0, -1).join("-")
  return `op://${vault}/${item}/${field}`
}

const createOnePasswordConfigurationApi = <
  TSecretNames extends ReadonlyArray<string>,
>(
  secretNames: TSecretNames,
): ConfigurationApi<Record<TSecretNames[number], string>> => {
  return {
    get: async (name: TSecretNames[number]) => {
      const vault = env["OP_VAULT"]
      if (!vault) {
        throw new Error("OP_VAULT environment variable is not set.")
      }
      const reference = toOnePasswordReference(name as string, vault)
      const { stdout } = await execFile("op", [
        "read",
        "--no-newline",
        reference,
      ])
      return stdout
    },
    getNames: () => secretNames,
    set: async () => {
      throw new Error("Not implemented")
    },
  }
}

const sealedSecretNames = [
  "grafana-admin/admin-password",
  "grafana-admin/admin",
  "home-assistant-token/token",
  "home-assistant-postgres/username",
  "home-assistant-postgres/password",
  "mqtt-credentials/password",
  "mqtt-credentials/username",
  "mqtt-passwd/passwd",
  "psn-accounts/accounts",
  "regcred/email",
  "regcred/password",
  "regcred/server",
  "regcred/username",
  "tsauthkey",
  "tunnel-credentials/credentials.json",
  "homebox-oidc/client-secret",
  "homebox-oidc/client-id",
  "homebox-oidc/issuer-url",
  "homebox/api-key-pepper",
  "home-assistant/ssh-key-private",
  // The gaming PC's address, for the vmagent scrape job in
  // deployments/production/metrics. apps/gaming-pc reads it directly too.
  "gaming-pc/ip",
  // The Pi-holes' addresses and web password, for the exporter
  // (deployments/base/pihole-monitoring) and the vmagent scrape and probe jobs
  // (deployments/production/metrics/pihole-scrape.yaml). apps/pihole reads them
  // directly too. Both Pi-holes share the one password.
  "pihole/ip",
  "pihole/password",
  "pihole2/ip",
  // The Tailscale exit node's address, for the vmagent scrape and probe jobs in
  // deployments/production/metrics/exitnode-scrape.yaml. apps/tailscale reads it
  // directly too.
  "tailscale/ip",
  "voice-agent/home-assistant-token",
  "voice-agent/anthropic-api-key",
  "voice-agent/langsmith-api-key",
  "alertmanager-receivers/home-assistant-webhook-url",
  "alertmanager-receivers/healthchecks-ping-url",
  "alertmanager-receivers/jira-user",
  "alertmanager-receivers/jira-api-token",
  // The OAuth client of the Tailscale Kubernetes operator
  // (infrastructure/base/tailscale-operator). Sealed into the tailscale namespace,
  // see tools/nx-secrets-generators/src/generators/secrets-seal.ts.
  "tailscale-operator-oauth/client-id",
  "tailscale-operator-oauth/client-secret",
  // The API key of the TrueNAS CSI driver's dedicated k8s-csi user, a field on
  // the truenas item (infrastructure/base/truenas-csi). Sealed into the
  // truenas-csi namespace as the Secret truenas, see
  // tools/nx-secrets-generators/src/generators/secrets-seal.ts.
  "truenas/csi-api-key",
  // The Cloudflare API token cert-manager uses for DNS-01 challenges, scoped to
  // the smith-simms.family zone. Sealed into the cert-manager namespace, see
  // tools/nx-secrets-generators/src/generators/secrets-seal.ts.
  "cloudflare-dns/api-token",
  // The owner token for the couch-colors vote collector's /results endpoint
  // (deployments/production/couch-colors). Sealed into the default namespace.
  "couch-colors-results/token",
  // Offsite backup of the block volumes to Backblaze B2 (infrastructure/base/velero).
  // The velero item holds the bucket, its S3 endpoint and region, and a B2
  // application key scoped to that bucket. The seal generator builds the
  // credentials file `cloud` from key-id and application-key. The repository
  // password encrypts the kopia repository in the bucket: losing it makes the
  // backups unreadable. Sealed into the velero namespace, see
  // tools/nx-secrets-generators/src/generators/secrets-seal.ts.
  "velero/bucket",
  "velero/s3-url",
  "velero/region",
  "velero/key-id",
  "velero/application-key",
  "velero-repo-credentials/repository-password",
  // The Control4 license service (deployments/production/control4-licenses): the
  // current lease signing key and the owner page password. The item also holds a
  // spare lease key, which is never registered here, so it never reaches the
  // cluster.
  "control4-licenses/lease-private-key",
  "control4-licenses/owner-password",
] as const

const secretNames = [
  "nas/ip",
  "dev/ssh-key/public",
  "env",
  "github/username",
  "github/token",
  "home-assistant/ssh-key-public",
  "k8s/ip",
  "k8s/pod-network-cidr",
  "pihole/ip",
  "pihole/password",
  "pihole2/ip",
  // The TrueNAS bridge or interface on the same layer 2 network as pihole2/ip,
  // which the Pi-hole 2 container attaches to (apps/truenas src/containers,
  // apps/pihole scripts/provision.ts). Required there: no default.
  "pihole2/nic",
  "proxmox/host/pve",
  "proxmox/ip",
  "proxmox2/ip",
  "proxmox/nameserver",
  "proxmox/password",
  "proxmox/ssh-key/public",
  "proxmox/username",
  "proxmox/vm-template-id",
  "tailscale/auth-key",
  "tailscale/ip",
  "tailscale/subnet-routes",
  "truenas/ip",
  "truenas/username",
  "truenas/health-dir",
  // Backblaze B2 application key id, application key and bucket for the cloud
  // sync credential apps/truenas creates. Optional: absent until created.
  "truenas/b2-key-id",
  "truenas/b2-key",
  "truenas/b2-bucket",
  // The TrueNAS account firstmate mounts the Home Assistant config share with
  // (resources/firstmate-vm). apps/truenas lets it edit that dataset beside
  // the SSH user. Optional: absent until the account is created.
  "firstmate-vm/truenas-username",
  // That account's SMB password. Optional: only read by `deploy` (resources/firstmate-vm),
  // handed to the play through its private secret file, never to Terraform, the
  // cloud-init snippet or a command line. Once the guest holds its credentials file,
  // deploy runs without it.
  "firstmate-vm/truenas",
  "unifi/ip",
  "gaming-pc/ip",
  // The Tailscale address of the home gateway (the tailnet-only entry point for
  // ha, grafana, zwave, ps, nas, synology and homebox). apps/pihole writes it
  // into Pi-hole's dns.hosts. Absent until the gateway exists.
  "home-gateway/ip",
  "gaming-pc/user",
  "gaming-pc/username",
  "gaming-pc/password",
  "gaming-pc/andrew-password",
  "pbs/ip",
  "pbs/username",
  "pbs/password",
  "pbs/backup-username",
  "pbs/backup-password",
  "pbs/fingerprint",
  "andrew-mbp/public-key",
  "pve-nas-iso/username",
  "pve-nas-iso/password",
  // pve-next, the Proxmox VE 9.3 host that replaces the old one. Its own items,
  // so the old host's proxmox/* and pve-nas-iso/* values stay what apps still read.
  "pve-next/host",
  "pve-next/password",
  "proxmox-ssh-key/public",
  "pve-next-iso/share",
  "pve-next-iso/username",
  "pve-next-iso/password",
  // The windows-dev VM (resources/windows-dev). The address is the DHCP
  // reservation of the VM. The account is the local administrator the
  // unattended install creates. `public` is the operator's SSH public key
  // (never the private field). The product key is optional: absent until
  // created, Windows then installs unactivated.
  "windows-dev/ip",
  "windows-dev/username",
  "windows-dev/password",
  "windows-dev/product-key",
  "windows-dev/public",
  // A Tailscale auth key for joining windows-dev to the tailnet. Optional: only
  // read by deploy and deploy-tailscale, and only needed while the guest is not
  // connected yet (resources/windows-dev).
  "windows-dev/tailscale-auth-key",
  // The firstmate VM (resources/firstmate-vm). The address is the static IPv4 the
  // VM is given by cloud-init. The account is the admin user cloud-init creates
  // (key only) and deploy then sets the password hash on. `public` is the
  // operator's SSH public key, never the private field. The password never
  // reaches Terraform, the cloud-init snippet or a command line.
  "firstmate-vm/ip",
  "firstmate-vm/username",
  "firstmate-vm/password",
  "firstmate-vm/public",
  // A Tailscale auth key for joining the VM to the tailnet. Optional: only read
  // while the node is not connected yet, never by verify, and never passed to
  // Terraform or a command line (resources/firstmate-vm).
  "firstmate-vm/tailscale-auth-key",
  "nut/monitor-username",
  "nut/monitor-password",
  "grafana-admin/admin-password",
  "grafana-admin/admin",
  "home-assistant-token/token",
  "mqtt-credentials/password",
  "mqtt-credentials/username",
  "mqtt-passwd/passwd",
  "psn-accounts/accounts",
  "regcred/email",
  "regcred/password",
  "regcred/server",
  "regcred/username",
  "tsauthkey",
  "tunnel-credentials/credentials.json",
  "unifi/password",
  "unifi/username",
  "homebox-oidc/client-secret",
  "homebox-oidc/client-id",
  "homebox-oidc/issuer-url",
  "home-assistant/ssh-key-private",
  "voice-agent/home-assistant-token",
  "voice-agent/anthropic-api-key",
  "voice-agent/langsmith-api-key",
  "alertmanager-receivers/home-assistant-webhook-url",
  "alertmanager-receivers/healthchecks-ping-url",
  "alertmanager-receivers/jira-user",
  "alertmanager-receivers/jira-api-token",
  "tailscale-operator-oauth/client-id",
  "tailscale-operator-oauth/client-secret",
  "truenas/csi-api-key",
  "cloudflare-dns/api-token",
  // The owner token for the couch-colors vote collector's /results endpoint
  // (deployments/production/couch-colors). Sealed into the default namespace.
  "couch-colors-results/token",
  // Offsite backup of the block volumes to Backblaze B2 (infrastructure/base/velero).
  // The velero item holds the bucket, its S3 endpoint and region, and a B2
  // application key scoped to that bucket. The seal generator builds the
  // credentials file `cloud` from key-id and application-key. The repository
  // password encrypts the kopia repository in the bucket: losing it makes the
  // backups unreadable. Sealed into the velero namespace, see
  // tools/nx-secrets-generators/src/generators/secrets-seal.ts.
  "velero/bucket",
  "velero/s3-url",
  "velero/region",
  "velero/key-id",
  "velero/application-key",
  "velero-repo-credentials/repository-password",
  // The Control4 license service (deployments/production/control4-licenses): the
  // current lease signing key and the owner page password. The item also holds a
  // spare lease key, which is never registered here, so it never reaches the
  // cluster.
  "control4-licenses/lease-private-key",
  "control4-licenses/owner-password",
] as const

const onePasswordConfiguration = createOnePasswordConfigurationApi(secretNames)
const sealedOnePasswordConfiguration =
  createOnePasswordConfigurationApi(sealedSecretNames)

export {
  onePasswordConfiguration,
  sealedOnePasswordConfiguration,
  toOnePasswordReference,
}
export default createOnePasswordConfigurationApi
