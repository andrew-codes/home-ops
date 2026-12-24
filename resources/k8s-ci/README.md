# k8s-ci

The CI cluster: one VM on the second Proxmox node, running a single k3s server. It runs CI jobs and
nothing else, so you can rebuild it at any time. `nx run resource-k8s-ci:<target>` manages it.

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

The new node has 128 GB of memory and 16 cores, about 123 GiB of usable memory. The VM takes
24 GiB and 12 vCPUs of that. CPU weight only matters when the node is busy, and then other guests
win.

`provision` counts the running guests of this node only, and keeps 8 GiB for Proxmox. The memory
check of [`resources/firstmate-vm`](../firstmate-vm/README.md) counts every VM in the Proxmox
cluster until that check changes. This VM can make it stop even though it runs on another node.

## Run order

Run these from the MacBook Pro. The VM accepts SSH and the Kubernetes API from it only.

1. Set up the new node, then join it to the Proxmox cluster ([adding another node](../../apps/pve/README.md#adding-another-node),
   [forming the cluster](../../apps/pve/README.md#forming-the-cluster)).
   `provision` stops before any write if the node is not in the cluster. A VM or a template made
   before the join blocks the join.
2. `OP_VAULT=home-ops nx run resource-k8s-ci:provision --diskStorage=<storage>`. On the node,
   `pvesm status` lists the storages. There is no default.
3. `OP_VAULT=home-ops nx run resource-k8s-ci:deploy`
4. `OP_VAULT=home-ops nx run resource-k8s-ci:verify`

`provision` reads the fields `pve-node-2/hostname`, `pve-node-2/host`, `pve-next/host`,
`pve-next/password`, `proxmox/ssh-key/public` and `dev/ssh-key/public`.

`deploy` writes the kubeconfig to `resources/k8s/._secrets/ci/.kube/config`, which
[`packages/kubectl`](../../packages/kubectl) reads for env `ci`. Git ignores it, and no task prints
it.

## Upgrades

Change `k3s_version` and `k3s_sha256` (or the Flux pins), then run `deploy` and `verify`. k3s moves
one minor version at a time. `deploy` stops before any change if the pin skips a minor version or
goes back. This
also holds after a failed upgrade, because the new k3s can already have changed the datastore. To go
back, run `destroy`, then `provision` and `deploy`.

## Backups and rebuilds

The nightly PBS job in [`apps/pve`](../../apps/pve/README.md#6-backup-job-tasksbackup-jobyml) leaves
this VM out. The job on the Proxmox host changes at the next `deploy` of pve-next.

`nx run resource-k8s-ci:destroy` removes the VM and its kubeconfig. It stops if the Terraform state
(key `k8s-ci/terraform.tfstate`) tracks anything else. The template stays for the next `provision`.

The disk is the only copy of the cluster's data. After a rebuild, seal every sealed secret of this
cluster again, because the sealing key is new.

`provision` refuses a plan that deletes or replaces the VM. To rebuild, run `destroy` first.

## Tests

| Target         | What it does                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| `lint`         | Ansible syntax checks, `terraform fmt`, `terraform validate` and a plan with a mocked provider           |
| `test`         | The scripts, the node preparation play against stand-in Proxmox commands, and the two gates case by case |
| `test/cluster` | `deploy` and `verify` against k3s in a privileged container, with a throwaway kubeconfig. Needs Docker.  |

No test reaches a Proxmox node.
