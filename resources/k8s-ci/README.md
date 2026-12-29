# k8s-ci

The CI cluster: one VM on the second Proxmox node, running a single k3s server. It runs CI jobs and
nothing else, so you can rebuild it at any time. `yarn nx run resource-k8s-ci:<target>` manages it.

## The machine

| Part       | Value                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------- |
| VM         | `k8s-ci`, id `30200`, on the node in the `pve-node-2` 1Password item                        |
| Template   | `ubuntu-2404-cloud-ci`, id `30201`, built by `provision`                                    |
| CPU        | 12 vCPUs, CPU weight 50 (half of the Proxmox default)                                       |
| Memory     | 24 GiB, no balloon                                                                          |
| Disk       | 100 GiB on the storage you name                                                             |
| Network    | `vmbr0`, VLAN 50, `192.168.50.10/24`, gateway `192.168.50.1`, public DNS                    |
| Kubernetes | k3s, SQLite, secrets encryption on; no traefik, servicelb, local-storage or Helm controller |
| Metrics    | node_exporter on port 9100                                                                  |
| GitOps     | Flux reads `./clusters/ci` from the public OCI artifact, with no Git credential             |

The fixed values are in [`scripts/vm.ts`](scripts/vm.ts). The k3s and Flux pins are in
[`src/deployment/vars/main.yml`](src/deployment/vars/main.yml). The VLAN and the addresses must
match the network that [`apps/unifi`](../../apps/unifi/README.md) builds.

The [`windows-ci`](../windows-ci/README.md) VM is on the same network. A
[filter on the node](../windows-ci/README.md#the-node-filter) keeps the two apart.

The new node has 128 GB of memory and 16 cores, about 123 GiB of usable memory. The VM takes
24 GiB and 12 vCPUs of that. CPU weight only matters when the node is busy, and then other guests
win.

`provision` counts the running guests of this node only, and keeps 8 GiB for Proxmox. The memory
check of [`resources/firstmate-vm`](../firstmate-vm/README.md) counts every VM in the Proxmox
cluster until that check changes. This VM can make it stop even though it runs on another node.

## Trust the machines

`provision`, `deploy`, `verify` and `destroy` check who they talk to. They act as root and send the
Proxmox root password, so they stop at an unknown SSH host key or certificate. Set this up once on
the MacBook Pro.

**The SSH host key of the second node.** The plays on it trust the key saved in 1Password as
`pve-node-2/ssh-host-key`, and no key from `~/.ssh/known_hosts`. When none is saved, run
`scripts/bin/save-host-key pve-node-2`
([how it works](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes)).

`provision` records the key of the VM itself in `~/.ssh/known_hosts`. It reads the key through the
node's guest agent.

**The SSH host key of pve-next.** You sign in to it yourself for the certificate below, with
`~/.ssh/known_hosts`. Compare its key first:

1. In the node's shell in the Proxmox web UI, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`.
2. On the MacBook Pro, run `ssh-keygen -l -F <host>`, with `<host>` as the `pve-next/host` field
   has it. The ED25519 fingerprint must match.
3. If no ED25519 key is listed, run `ssh -o HostKeyAlgorithms=ssh-ed25519 andrew@<host>` and compare the
   fingerprint before you accept it.

**The Proxmox certificate.** Terraform calls the API of pve-next and checks its certificate against
the macOS keychain. Copy the cluster's CA over the checked SSH login, then trust it for TLS:

```sh
ssh -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 andrew@<pve-next host> \
  sudo cat /etc/pve/pve-root-ca.pem >pve-root-ca.pem
security add-trusted-cert -r trustRoot -p ssl -s <pve-next host> \
  -k ~/Library/Keychains/login.keychain-db pve-root-ca.pem
```

Keep `-s <pve-next host>`, with the value of the `pve-next/host` field. It trusts the CA for that host
only. Every cluster node holds the CA's private key, so do not trust it for other sites.

The `pve-next/host` value must be a name or an address that the certificate lists. On pve-next,
`openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -ext subjectAltName` shows them.

**When a key changes:**

- The second node is reinstalled: run `scripts/bin/save-host-key pve-node-2`.
- pve-next is reinstalled: run `ssh-keygen -R <host>`, then compare and add the new key.
- The VM is rebuilt: `provision` replaces its key.
- You use another computer: repeat the steps above, then run `provision`. It records the VM's key
  and leaves the VM as it is.
- The cluster CA is replaced: delete the old certificate in Keychain Access, then add the new one.

## Run order

Run these from the MacBook Pro. The VM accepts SSH and the Kubernetes API only
from the machines the CI network's policies name (apps/unifi README). Do
[Trust the machines](#trust-the-machines) before step 4.

1. Set up the new node, then join it to the Proxmox cluster ([adding another node](../../apps/pve/README.md#adding-another-node),
   [joining the cluster](../../apps/pve/README.md#joining-the-cluster)).
   `provision` stops before any write if the node is not in the cluster. A VM or a template made
   before the join blocks the join.
2. Before the first `provision`, make sure that the nightly PBS job leaves VM `30200` out. The
   operator runs `OP_VAULT=home-ops yarn nx run pve:deploy`. Then read the job back on pve-next:
   `sudo pvesh get /cluster/backup/daily-pbs --output-format json` must show `30200` in `exclude`.
3. Before the first `provision`, the operator applies the CI network (`unifi:ci-apply`), and
   `unifi:ci-verify` passes. Follow the [CI network run order](../../apps/unifi/README.md#ci-network).
   Without the network, the VM cannot install its guest agent, and `provision` times out after it made
   the VM.
4. `OP_VAULT=home-ops yarn nx run resource-k8s-ci:provision --diskStorage=<storage>`. On the node,
   `pvesm status` lists the storages. There is no default.
5. `OP_VAULT=home-ops yarn nx run resource-k8s-ci:deploy`
6. `OP_VAULT=home-ops yarn nx run resource-k8s-ci:verify`

`provision` reads the fields `pve-node-2/hostname`, `pve-node-2/host`, `pve-node-2/ssh-host-key`,
`pve-next/host`, `pve-next/password`, `proxmox/ssh-key/public` and `dev/ssh-key/public`.

`deploy` writes the kubeconfig to `resources/k8s/._secrets/ci/.kube/config`, which
[`packages/kubectl`](../../packages/kubectl) reads for env `ci`. Git ignores it, and no task prints
it.

`deploy` waits up to six minutes for the machine to answer over SSH before its first step, and stops
with a plain message if it does not. When the machine answers with another host key than the trusted
one, `deploy` stops at once, says the key was refused and sends nothing. After a rebuild, run `provision`,
which records the new key. When the connection drops during the play, `deploy` runs the play
again, up to three tries in all, closing the lost connection first. It does not when the machine that comes
back shows another host key: it stops there and says so. A step that ran and failed is not
run again. Every step of the play is safe to run twice; the k3s step restarts k3s again only when its
start record is missing.

## Upgrades

Change `k3s_version` and `k3s_sha256` (or the Flux pins), then run `deploy` and `verify`. k3s moves
one minor version at a time. `deploy` stops before any change if the pin skips a minor version or
goes back. This
also holds after a failed upgrade, because the new k3s can already have changed the datastore. To go
back, run `destroy`, then `provision` and `deploy`.

## Backups and rebuilds

The nightly PBS job in [`apps/pve`](../../apps/pve/README.md#6-backup-job-tasksbackup-jobyml) leaves
this VM out. The job on the Proxmox host changes at the next `deploy` of pve-next.

`yarn nx run resource-k8s-ci:destroy` removes the VM and its kubeconfig. It stops if the Terraform state
(key `k8s-ci/terraform.tfstate`) tracks anything else, or if its destroy plan reaches any other guest. The template stays for the next `provision`.

The disk is the only copy of the cluster's data. A rebuilt cluster has a new sealing key. After a
rebuild, save its certificate with `yarn nx run resource-sealed-secrets:provision --env=ci`, then
seal every sealed secret of this cluster again.

`provision` refuses a plan that deletes or replaces the VM. To rebuild, run `destroy` first.

## Tests

| Target         | What it does                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------- |
| `lint`         | Ansible syntax checks, Terraform format, validation, a mocked plan and the certificate refusal    |
| `test`         | The scripts, the two node plays against stand-in Proxmox commands, and the two gates case by case |
| `test/cluster` | `deploy` and `verify` over SSH against k3s in a privileged container.                             |

Run `test/cluster` on an amd64 Linux Docker host. Ansible connects directly to the container's IP over SSH.
The test stops before it builds the guest if the Docker server reports arm64, as Docker Desktop does on Apple Silicon.
It needs `ansible-playbook`: without it the target fails, or passes without a run if
[`HOME_OPS_TESTS_WITHOUT_ANSIBLE=1`](../../README.md#tests-that-need-ansible) is set.

No test reaches a Proxmox node.
