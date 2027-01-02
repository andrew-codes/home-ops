import { execFile as execFileCb } from "node:child_process"
import { promisify } from "node:util"
import { env } from "node:process"
import { ConfigurationApi } from "@ha/configuration-api"

const execFile = promisify(execFileCb)

// The one mapping from a secret name to its place in 1Password. What reads a
// field and what creates it must both use it. A file extension is left out
// because op reads `credentials.json[text]=` as section `credentials`, field
// `json`.
const toOnePasswordItemAndField = (
  secretName: string,
): { item: string; field: string } => {
  const parts = secretName.split("/")
  if (parts.length === 1) {
    return { item: secretName, field: "credential" }
  }
  return {
    item: parts.slice(0, -1).join("-"),
    field: parts[parts.length - 1].replace(/\.[^.]+$/, ""),
  }
}

const toOnePasswordReference = (secretName: string, vault: string): string => {
  const { item, field } = toOnePasswordItemAndField(secretName)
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
  "pve-expected-nodes/PVE_EXPECTED_NODE_2",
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
  // The GitHub App that registers the Actions runner scale set for
  // andrew-codes/control4-drivers (infrastructure/base/arc). The key names are the
  // ones the scale set chart reads from its config Secret. Sealed into the
  // arc-runners namespace, see
  // tools/nx-secrets-generators/src/generators/secrets-seal.ts.
  "arc-github-app/github_app_id",
  "arc-github-app/github_app_installation_id",
  "arc-github-app/github_app_private_key",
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
  // The Google client secret of the calendar sign-in (control4-drivers' contract).
  // Google renews calendar sign-ins with it. Microsoft needs none.
  "control4-licenses/google-client-secret",
  // The Cloudflare API token that can only send email, which mails the account
  // sign-in codes (control4-drivers' contract). Accounts stay off without it.
  "control4-licenses/mail-api-token",
  // The password of the view-only UniFi user `unpoller`, which the UnPoller
  // collector signs in to the gateway with (deployments/base/exporters).
  "unpoller/password",
] as const

// Every name the workspace reads and the scaffold generator creates. The sealed
// names are part of it, so a name the seal generator reads is always created.
const secretNames = [
  "nas/ip",
  "dev/ssh-key/public",
  "env",
  "github/username",
  "github/token",
  "home-assistant/ssh-key-public",
  "k8s/ip",
  "k8s/pod-network-cidr",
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
  // Joins the exit node (apps/tailscale) and windows-dev to the tailnet. What kind of
  // key it must be is in resources/windows-dev/README.md, "Tailscale".
  "tailscale/auth-key",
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
  // handed to the play through ansible-playbook's environment, never to Terraform, the
  // cloud-init snippet or a command line. Once the guest holds its credentials file,
  // deploy runs without it.
  "firstmate-vm/truenas",
  "unifi/ip",
  // The SHA-256 fingerprint of the controller's certificate, copied from the controller's own
  // certificate page. The reservation reads trust a controller only if it serves this one.
  "unifi/tls-fingerprint",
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
  // The verified public host key of the PBS VM (ssh-ed25519 AAAA...), read at its console
  // (apps/pve README, "Joining the cluster"). The cluster commands refuse any other key.
  "pbs/ssh-host-key",
  "andrew-mbp/public-key",
  // The public halves of firstmate's own keys, which scripts/bin/set-up-firstmate-keys saves. The
  // deploys keep them authorized on their machines. Optional: absent until that command runs.
  "mac-mini-firstmate-ssh/public key",
  "pbs-firstmate-ssh/public key",
  "windows-ci-firstmate-ssh/public key",
  // The verified public host keys every deploy compares before it signs in, beside the pbs,
  // pve-next and pve-node-2 ones. packages/ssh-public-keys/machines.json says which is whose.
  "firstmate-vm/ssh-host-key",
  "gaming-pc/ssh-host-key",
  "gaming-pc-firstmate-ssh/host-key",
  "k8s/ssh-host-key",
  "k8s-main-firstmate-ssh/host-key",
  "ops-runner/ssh-host-key",
  "pbs-firstmate-ssh/host-key",
  "pihole/ssh-host-key",
  "pihole-phone-ssh/host-key",
  "pihole2/ssh-host-key",
  "proxmox-firstmate-ssh/host-key-pve-next",
  "proxmox-firstmate-ssh/host-key-pve-node-2",
  "tailscale/ssh-host-key",
  "tailscale-firstmate-ssh/host-key",
  "truenas/ssh-host-key",
  "truenas-firstmate-ssh/host-key",
  "windows-dev/ssh-host-key",
  "windows-dev-firstmate-ssh/host-key",
  "pve-nas-iso/username",
  "pve-nas-iso/password",
  // pve-next, the Proxmox VE 9.3 host that replaces the old one. Its own items,
  // so the old host's values stay apart. Nothing signs in with the old proxmox/* and pve-nas-iso/*
  // entries; guests still get proxmox/ssh-key/public, nameserver and vm-template-id.
  "pve-next/host",
  "pve-next/password",
  // The address apps/pve mails backup failures to. It is kept in 1Password because this repository is public.
  "pve-next/notify-email",
  // The verified public host key of pve-next, read at its console, and of the second node below.
  "pve-next/ssh-host-key",
  "proxmox-ssh-key/public",
  "pve-next-iso/share",
  "pve-next-iso/username",
  "pve-next-iso/password",
  // The second Proxmox VE node, installed by hand with Proxmox VE 9.3.1 (apps/pve,
  // PVE_NODE=pve-node-2). hostname is its host name, host the address the deploy
  // connects to (kept by a router reservation), password its root password.
  "pve-node-2/hostname",
  "pve-node-2/host",
  "pve-node-2/password",
  "pve-node-2/ssh-host-key",
  // The Windows CI VM (resources/windows-ci): a Windows 11 Pro key of its own. Required,
  // because an unactivated Windows gets no clean snapshot.
  "windows-ci/product-key",
  // The windows-dev VM (resources/windows-dev). The address is the DHCP
  // reservation of the VM. The account is the local administrator the
  // unattended install creates. `public` is the operator's SSH public key
  // (never the private field). The product key is optional: absent until
  // created, Windows then installs unactivated.
  "windows-dev/ip",
  "windows-dev/repository-path",
  "windows-dev/username",
  "windows-dev/password",
  "windows-dev/product-key",
  "windows-dev/public",
  // The private key the Infinitary crew signs commits with on windows-dev, restored by
  // deploy. Optional: without it the crew's signing is not set up.
  "windows-dev/crew-signing-key",
  // The firstmate VM (resources/firstmate-vm). The address is the static IPv4 the
  // VM is given by cloud-init. The account is the admin user cloud-init creates
  // (key only) and deploy then sets the password hash on. `public` is the
  // operator's SSH public key, never the private field. The password never
  // reaches Terraform, the cloud-init snippet or a command line.
  "firstmate-vm/ip",
  "firstmate-vm/username",
  "firstmate-vm/password",
  "firstmate-vm/public",
  // The dedicated Mac mini (apps/mac-mini). The address and the admin account are what
  // BACK-26's by-hand step produced. The admin password is not kept here: the app's Secrets
  // hands it to the deploy.
  "mac-mini/ip",
  "mac-mini/username",
  // A separate item avoids editing unrelated credentials when storing the crew key.
  "mac-mini-crew-signing/private-key",
  "mac-mini-crew-signing/public-key",
  // A Tailscale auth key for joining the VM to the tailnet. Optional: only read
  // while the node is not connected yet, never by verify, and never passed to
  // Terraform or a command line (resources/firstmate-vm).
  "firstmate-vm/tailscale-auth-key",
  // The password of the VM's Default keyring, used nowhere else. Only `provision` reads it, to
  // write a root-only file on the Proxmox host that the VM reads at its start. Never passed to
  // Terraform, the cloud-init snippet or a command line (resources/firstmate-vm).
  "firstmate-vm/keyring-password",
  // The public key of the operator's phone, which may only run unlock-keyring on the VM.
  // Optional: absent until the phone's button is made.
  "firstmate-vm/phone-unlock-key",
  // A token of the read-only Grafana service account, for gcx on the VM. Optional: only `deploy`
  // reads it and hands it to the play as a secret variable, and the play keeps it in the VM's
  // Default keyring. Never passed to Terraform or a command line (resources/firstmate-vm).
  "firstmate-vm/grafana-token",
  // The private Backblaze B2 bucket that holds every Terraform state, and a B2 application
  // key limited to it (packages/terraform). The item is terraform-state: bucket, its S3
  // endpoint such as https://s3.us-west-004.backblazeb2.com, key-id and application-key.
  "terraform-state/bucket",
  "terraform-state/s3-url",
  "terraform-state/key-id",
  "terraform-state/application-key",
  "nut/monitor-username",
  "nut/monitor-password",
  "unifi/password",
  "unifi/username",
  // The isolated ops runner (resources/ops-runner), which is disabled until its
  // production enablement. `public` is the operator's SSH public key, and
  // `ssh-sources` the comma-separated addresses that may reach its SSH port.
  "ops-runner/ip",
  "ops-runner/username",
  "ops-runner/public",
  "ops-runner/ssh-sources",
  // The public key each requesting computer made for the runner. An empty field
  // means that computer is not onboarded, and emptying one removes it.
  "ops-runner/andrew-mbp-key",
  "ops-runner/firstmate-key",
  "ops-runner/windows-dev-key",
  "ops-runner/mac-mini-key",
  ...sealedSecretNames,
] as const

const onePasswordConfiguration = createOnePasswordConfigurationApi(secretNames)
const sealedOnePasswordConfiguration =
  createOnePasswordConfigurationApi(sealedSecretNames)

export {
  onePasswordConfiguration,
  sealedOnePasswordConfiguration,
  toOnePasswordItemAndField,
  toOnePasswordReference,
}
export default createOnePasswordConfigurationApi
