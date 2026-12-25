# windows-ci

The Windows CI machine: one Windows 11 Pro VM on the second Proxmox node, for the Windows CI job of
`control4-drivers`. `yarn nx run resource-windows-ci:<target>` manages it. It is separate from
[`resources/windows-dev`](../windows-dev/README.md), which is on Tailscale and can reach the home
network.

This project makes the VM and its clean snapshot. It does not yet give the VM jobs. The service on
the node that rolls the VM back and starts the runner for each job is separate work.

## The machine

| Part    | Value                                                                     |
| ------- | ------------------------------------------------------------------------- |
| VM      | `windows-ci`, id `30400`, on the node in the `pve-node-2` 1Password item  |
| CPU     | 4 vCPUs, CPU weight 50 (half of the Proxmox default)                      |
| Memory  | 8 GiB, no balloon                                                         |
| Disk    | 80 GiB on the storage you name. It must take snapshots                    |
| Network | `vmbr0`, VLAN 50, `192.168.50.20/24`, gateway `192.168.50.1`, public DNS  |
| Power   | Does not start with the node. Left shut down after `deploy` and `refresh` |
| Backup  | Left out of the nightly PBS job                                           |
| Access  | SSH with keys, as `ciadmin`, from the MacBook Pro. No remote desktop      |

The fixed values are in [`scripts/vm.ts`](scripts/vm.ts). The job's user, the runner folder and the
oldest Go are in [`src/deployment/vars/main.yml`](src/deployment/vars/main.yml).

## What is in Windows

- Git for Windows (with Git Bash), Go 1.25 or newer and GitHub's Actions runner, in
  `C:\actions-runner\control4-drivers`. `deploy` checks the runner's SHA-256 before it unpacks it.
- `c4-runner`, a local user in `Users` and no other group. Jobs run as this user. It can change the
  runner folder, but not the folder's owner or permissions.
- Automatic Windows updates are off, so that no update installs or restarts during a job.
  `refresh` installs updates instead.
- No Tailscale, remote desktop or crew tools. Windows has no rule of its own that blocks home
  addresses: the [CI network](../../apps/unifi/README.md#ci-network) does that.

The runner is not registered with GitHub, and the VM holds no GitHub token. The password of
`c4-runner` is random and nobody keeps it. Whatever starts a job sets a new one.

## Network

The CI network lets the VM reach the internet and nothing at home. It allows SSH in from the
MacBook Pro only.

The router does not filter traffic inside one network. This VM and [`k8s-ci`](../k8s-ci/README.md)
are on the same network, and neither machine has a firewall rule against the other. This table is
read from the configuration. Nobody tested it on running machines.

| From                       | Can open                                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| A Linux job (a runner pod) | Nothing here. [The pod's egress rules](../../infrastructure/base/arc/runner-egress.nft) refuse every private address. |
| The `k8s-ci` node itself   | SSH (22) on this VM, with keys only. Windows Firewall keeps its defaults for the other ports.                         |
| A Windows job, on `k8s-ci` | SSH (22, keys only), the Kubernetes API (6443) and the kubelet (10250), which both need a credential.                 |
|                            | Node metrics (9100) and runner listener metrics (30080), which need none and are read-only.                           |
|                            | The pod network's VXLAN port (UDP 8472), which checks no sender.                                                      |

The last row is the weak one. The node metrics show the hardware address of each interface. With
that address, a Windows job can possibly send packets into the pod network of `k8s-ci`.

This does not stay so. The service that gives this VM its jobs comes with a filter on the node,
which lets the VM's frames go only to the router. Do not run a job on this VM before that filter
is in place.

## The clean snapshot

The clean snapshot is the state each job starts from. It is named `clean-<UTC time>`. `deploy` and
`refresh` save it only after they:

1. Set up Windows without a failed step.
2. Read that Windows is activated, and that it has nothing wrong for running jobs.
3. Shut Windows down and see the VM stopped.

Then they remove the older clean snapshots. A run that fails saves nothing and keeps the old one.
Other snapshots, made by hand, stay.

## Run order

Run these from the MacBook Pro. Do [Trust the machines](../k8s-ci/README.md#trust-the-machines)
first: this project uses the same node keys and cluster certificate.

1. Join the second node to the cluster, and apply the CI network, as in the
   [`k8s-ci` run order](../k8s-ci/README.md#run-order).
2. The operator runs `OP_VAULT=home-ops yarn nx run pve:deploy`, so that the nightly PBS job leaves VM
   `30400` out. Then read the job back on pve-next:
   `sudo pvesh get /cluster/backup/daily-pbs --output-format json` must list `30400` in `exclude`.
3. Save a spare Windows 11 Pro product key in the 1Password item `windows-ci`, field `product-key`.
   A key that was used before can fail to activate.
4. `OP_VAULT=home-ops yarn nx run resource-windows-ci:provision --diskStorage=<storage>`. On the node,
   `pvesm status` lists the storages. There is no default.
5. `OP_VAULT=home-ops yarn nx run resource-windows-ci:deploy`
6. `OP_VAULT=home-ops yarn nx run resource-windows-ci:verify`

`provision` reads the fields `windows-ci/product-key`, `pve-node-2/hostname`, `pve-node-2/host`,
`pve-next/host`, `pve-next/password`, `proxmox/ssh-key/public` and `dev/ssh-key/public`. The install
needs the Windows 11 and virtio-win ISOs on `nas-iso`, as
[`windows-dev`](../windows-dev/README.md#the-unattended-install) does.

## Targets

| Target      | What it does                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| `provision` | Makes the VM and installs Windows with nobody there                                                  |
| `deploy`    | Sets up a new VM and saves its first clean snapshot                                                  |
| `refresh`   | Rolls back to the clean snapshot, updates Windows, Git, Go and the runner, and replaces the snapshot |
| `verify`    | PASS or FAIL for the VM's settings and snapshot, and for Windows if the VM runs. Changes nothing     |
| `destroy`   | Removes the VM with its snapshots, a leftover answer disc and the VM's SSH host key on your computer |

`deploy`, `refresh` and `verify` install the `ansible.windows` collection when the computer does not have it.
When winget cannot open its sources in Windows, Git and Go come from their own installers.

`provision` refuses before any write when:

- `windows-ci/product-key` is missing from 1Password.
- The node is not in pve-next's cluster.
- The storage is not `zfspool`, `lvmthin`, `rbd` or `btrfs`, so it cannot take VM snapshots.
- VM id `30400` belongs to something else, or the VM exists and the Terraform state does not hold it.
- The VM already has a clean snapshot.
- The node does not have the memory or the disk space.

`destroy` stops if the Terraform state (key `windows-ci/terraform.tfstate`) tracks anything else, or
if its plan reaches any other guest.

## Refresh often

GitHub stops giving jobs to a runner that falls about two months behind. `verify` fails when the
clean snapshot is 45 days old or more. Run `refresh` when no job runs: it rolls the VM back.

## If it goes wrong

| What you see                                                                                          | What to do                                                                                |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `Windows is not activated`                                                                            | Check the key in 1Password and activation in Settings, then run the target again          |
| `provision` waits and Windows never installs: the console shows `Press any key` or no bootable option | The boot prompt was missed. On the node, run `qm stop 30400`, then run `provision` again  |
| `provision` stops partway                                                                             | Run it again. It continues from the state                                                 |
| `deploy` fails                                                                                        | Fix the cause and run it again. No snapshot was saved                                     |
| `refresh` fails                                                                                       | The old snapshot stays and the VM can still run. Run `refresh` again: it rolls back first |
| `already has a clean snapshot`                                                                        | Use `refresh`. To rebuild, run `destroy`, then `provision` and `deploy`                   |
| The product key in 1Password is changed                                                               | `destroy`, then `provision` and `deploy`                                                  |

## Tests

| Target | What it does                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `lint` | Ansible syntax checks, Terraform format, validation and a mocked plan                                                          |
| `test` | The scripts, a whole install on the planned VM, the node plays and the guest plays, each against stand-ins. It needs Terraform |

The guest tests need PowerShell 7 (`pwsh`). Without it they are skipped. No test reaches a Proxmox
node or a Windows machine, so the install, the real Windows commands and activation are not tested.
