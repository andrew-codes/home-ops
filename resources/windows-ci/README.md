# windows-ci

The Windows CI machine: one Windows 11 Pro VM on the second Proxmox node, for the Windows CI job of
`control4-drivers`. `yarn nx run resource-windows-ci:<target>` manages it. It is separate from
[`resources/windows-dev`](../windows-dev/README.md), which is on Tailscale and can reach the home
network.

This project makes the VM and its clean snapshot, and installs two things on the node: a
[service](#jobs) that gives each job a clean VM, and a [filter](#the-node-filter) that keeps the VM
from its neighbours.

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
| Access  | SSH with keys, as `ciadmin`, from the MacBook Pro and firstmate. No RDP   |

The fixed values are in [`scripts/vm.ts`](scripts/vm.ts). The job's user, the runner folder and the
oldest Go are in [`src/deployment/vars/main.yml`](src/deployment/vars/main.yml).

## What is in Windows

- Git for Windows (with Git Bash), Go 1.25 or newer and GitHub's Actions runner, in
  `C:\actions-runner\control4-drivers`. `deploy` checks the runner's SHA-256 before it unpacks it.
- `c4-runner`, a local user in `Users` and no other group. Jobs run as this user.
- Automatic Windows updates are off, so that no update installs or restarts during a job.
  `refresh` installs updates instead.
- No Tailscale, remote desktop or crew tools. For what the VM may reach, see the
  [CI network](../../apps/unifi/README.md#ci-network).

The clean snapshot's runner is not registered with GitHub, and the VM holds no GitHub token. The
password of `c4-runner` is random and nobody keeps it: the reset service sets a new one each time it
starts something as that user. `c4-runner` has the batch logon right, which a scheduled task needs.

## Jobs

The service (`windows-ci-reset.service` on the node, [`src/reset/files/reset.py`](src/reset/files/reset.py))
does this again and again:

1. Loads the node filter.
2. Stops the VM and rolls it back to the newest `clean-*` snapshot.
3. Starts the VM and waits for the guest agent.
4. Gets a single-use runner configuration from GitHub, with the labels `self-hosted`, `Windows`,
   `X64` and `control4-drivers-windows`.
5. Passes it to Windows over the guest agent's standard input, which starts the runner as `c4-runner`.
6. Watches GitHub until the job ends or a time limit passes, then starts over.

**Windows gets a configuration only when the last thing done to its disk was the rollback.** No step
is resumed: after a failure, a restart or a power cut the service begins again with the rollback. It
also gives none when the filter is not loaded, when the VM's bridge port learns addresses, or when the
VM was stopped and started by anything else since the rollback.

| Limit                                 | Time       |
| ------------------------------------- | ---------- |
| The guest agent answers               | 10 minutes |
| The runner shows online               | 5 minutes  |
| One job                               | 30 minutes |
| A runner that went offline comes back | 5 minutes  |
| A runner that no job came to          | 24 hours   |

After a failed step the VM is shut down, and the service waits 30 seconds, doubling up to 10
minutes, before it tries again.

The runner App is the one the [Linux runners](../../infrastructure/base/arc/README.md) use. Its
private key is on the node, readable by root only, and the service asks GitHub for a token limited to
runner administration on `control4-drivers`. The journal holds no key, token or configuration.

The reset service starts held on a first install, including after a node restart. Run a passing
`probe` before sending jobs. The node records the release, so a later `deploy-reset` does not require
a new probe. After upgrading an older install, run the probe again before sending jobs.

`deploy`, `refresh` and `probe` hold the service while they work. A hold waits for a running job.
A `probe` that sees Windows reach a blocked target keeps the service held until a passing probe or
a manual release. `deploy`, `refresh`, `deploy-reset` and a probe that fails for another reason do
not end either isolation hold.

Before you stop, start or change the VM by hand, run this on the node:

```sh
sudo python3 /usr/local/lib/windows-ci-reset/reset.py hold
```

The service cannot distinguish a VM you started between its rollback and its own start. After
maintenance ends, run `sudo python3 /usr/local/lib/windows-ci-reset/reset.py resume` on the node.
It clears only the maintenance hold. The separate `release` command overrides isolation holds and
can start the service without a passing probe.

## The node filter

The node filters the VM's traffic on the node and inside the CI network
([`src/reset/files/windows-ci.nft`](src/reset/files/windows-ci.nft), nftables, bridge family):

- The VM's frames go out of the node's physical ports only, and only to the router's MAC address,
  from the VM's own hardware and IP addresses. The one broadcast allowed is the lookup of the
  router's address.
- The VM cannot send to any address on the CI network, through the router or not. That includes
  `k8s-ci` and the router's own address. The VM uses public DNS, so it needs neither.
- The VM cannot reach the node or the node's other guests.
- To the VM, only frames from the router's MAC address arrive, and none from another CI address or
  for another machine.

It loads at boot (`windows-ci-filter.service`), and the reset service reloads it before it starts the VM.

A bridge learns where a hardware address is from the frames it receives, even from ones the filter
drops. So after each start of the VM the service turns learning off on the VM's port and adds the
VM's own address, and it gives Windows no configuration without that. A job therefore cannot take
over another guest's address. `deploy-reset` reads the VM's hardware address from its config.

## Network

The CI network's router rules let the VM reach the internet and block it from home. They allow SSH in from the
MacBook Pro and firstmate only ([`apps/unifi`](../../apps/unifi)).

A few new connections close together stop the MacBook Pro reaching the VM for at least two minutes,
probably the router's doing. So `deploy`, `refresh`, `probe` and `verify` each use one shared SSH
connection, made under the host key check, and together open at most three new ones in any two
minutes, also after a lost connection or a reboot
([`scripts/connection_limit.py`](scripts/connection_limit.py)). A fourth waits until it is allowed, and the target says so,
so a target can stand still for two minutes, and fails if other runs leave it no turn in three.
The count is kept in `~/.ssh/windows-ci-connections`, and for a job from a phone in
`~/.local/state/home-ops/windows-ci-connections` on firstmate.
`provision` and your own `ssh` are not counted: wait two minutes after them. A command that a lost
connection interrupted is not run again, so run the target again.

This VM and [`k8s-ci`](../k8s-ci/README.md) are on one network, and the [node filter](#the-node-filter)
separates them. Do not run a job on this VM without it.

`probe` checks this from inside Windows, as `c4-runner`. It runs as the
[`windows-ci:probe` job](../../scripts/bin/home-ops-jobs.md#windows-ci), which builds its target list as it starts.

### The probe's target list

[`infrastructure/base/arc/targets.py`](../../infrastructure/base/arc/targets.py) builds a short fixed list, the
same one `ci:network-isolation` uses plus the last three rows:

| Target                             | Address from      | Port          |
| ---------------------------------- | ----------------- | ------------- |
| The router                         | `unifi/ip`        | 443           |
| `pve-next`                         | `pve-next/host`   | 22            |
| `pve-node-2`                       | `pve-node-2/host` | 22            |
| `k8s-main`                         | `k8s/ip`          | 22 or 6443    |
| The NAS                            | `truenas/ip`      | 22, 443 or 80 |
| The NAS on the storage network     | the repository    | 3260          |
| `windows-dev`                      | `windows-dev/ip`  | 22 or 3389    |
| The home gateway's tailnet address | `home-gateway/ip` | 443 or 80     |
| `k8s-ci`                           | the repository    | 22            |

One port is tried on each: where the table names several, the first that answers. Every target but the storage one
must answer the computer running `probe`, or no list is built and nothing is probed.

`probe` first runs the `unifi:ci-verify` check, which reads the router's CI block rules back, so it needs
`UNIFI_TLS_FINGERPRINT` and `CI_MACBOOK_IPS` as that check does. When the check does not pass, `probe` holds,
probes and releases nothing. A passing probe shows that those rules read back and that these TCP ports did not
answer from Windows. It says nothing about other ports or devices, forwarded ports or ports opened by UPnP.

The storage network has no gateway, so the computer running `probe` cannot reach the storage target. For that
target alone, both controls come from `k8s-main`, which is on the network. `probe` signs in there as
`storage-check`, an account of its own whose key runs one installed command: it connects to the storage target
and nothing else, whatever it is sent. Only the `windows-ci:probe` job holds that key, so only the job can run
the probe. [`set-up-firstmate-keys`](../../scripts/bin/home-ops-jobs.md#firstmates-own-keys) makes the account,
installs the command and saves the key. Run it again after a change to `probe.py`, `control_agent.py` or
`storage_nas_address`, since `k8s-main` keeps its own copy. The probe does not need the `k8s-main:iscsi-verify`
job.

It passes only when every target was reached before and after Windows tried it, within 15 minutes (the storage
target from `k8s-main`, the others from the computer running it), Windows reached GitHub and the public address,
and Windows was blocked from every target. Anything unproven fails, "network unreachable" from Windows for the
storage target or a target off the CI network included. The probe
starts Windows while the service is held. If Windows reaches a blocked target, the output names
its number in the file and the service stays held. An inconclusive probe clears only its
maintenance hold. It leaves any isolation hold in place.

## The clean snapshot

The clean snapshot is the state each job starts from. It is named `clean-<UTC time>`. `deploy` and
`refresh` save it only after they:

1. Set up Windows without a failed step.
2. Read that Windows is activated, and that it has nothing wrong for running jobs.
3. Shut Windows down and see the VM stopped.

Once [`set-up-firstmate-keys`](../../scripts/bin/home-ops-jobs.md#firstmates-own-keys) has saved `windows-ci-firstmate-ssh`, both
also put firstmate's key, limited to firstmate's address, in the guest before the snapshot, so a job's rollback keeps it.
Then they remove the older clean snapshots. A run that fails saves nothing and keeps the old one.
Other snapshots, made by hand, stay.

## Run order

Run these from the MacBook Pro. Do [Trust the machines](../k8s-ci/README.md#trust-the-machines)
first: this project uses the same node keys and cluster certificate. Changes to shared files from
`windows-dev` and `resource-k8s-ci` select Windows CI in an affected test run. They do not make
those machines' provision or deploy targets prerequisites. The steps below are separate operations.

1. Join the second node to the cluster, and apply the CI network, as in the
   [`k8s-ci` run order](../k8s-ci/README.md#run-order).
2. The operator runs `OP_VAULT=home-ops yarn nx run pve:deploy`, so that the nightly PBS job leaves VM
   `30400` out. Then read the job back on pve-next:
   `sudo pvesh get /cluster/backup/daily-pbs --output-format json` must list `30400` in `exclude`.
3. Save a spare Windows 11 Pro product key in the 1Password item `windows-ci`, field `product-key`.
   A key that was used before can fail to activate.
4. `OP_VAULT=home-ops yarn nx run resource-windows-ci:provision --diskStorage=<storage>`. On the node,
   `pvesm status` lists the storages. There is no default.
5. Run [`set-up-firstmate-keys`](../../scripts/bin/home-ops-jobs.md#firstmates-own-keys), so that
   `windows-ci-firstmate-ssh` holds the VM's key. Run it before the first `deploy`: it skips the VM once a clean
   snapshot exists.
6. `OP_VAULT=home-ops yarn nx run resource-windows-ci:deploy`
7. `OP_VAULT=home-ops yarn nx run resource-windows-ci:deploy-reset --routerMac=<MAC>`, where
   `<MAC>` is the router's hardware address on the CI network. On `k8s-ci`, run
   `ping -c1 192.168.50.1` and then `ip neigh show 192.168.50.1`.
8. Run the `windows-ci:probe` job while the reset service is held. If it fails, fix the cause and run it again.
9. After the probe passes and starts the reset service, run
   `OP_VAULT=home-ops yarn nx run resource-windows-ci:verify`. Send no jobs until both checks pass.

`provision` reads the fields `windows-ci/product-key`, `pve-node-2/hostname`, `pve-node-2/host`,
`pve-node-2/ssh-host-key`, `pve-next/host`, `pve-next/password`, `proxmox/ssh-key/public` and `dev/ssh-key/public`. `deploy-reset`
also reads `k8s/ip` and the three `arc-github-app` fields, and the `probe` job reads the values of
[its target list](#the-probes-target-list). The install
needs the Windows 11 and virtio-win ISOs on `nas-iso`, as
[`windows-dev`](../windows-dev/README.md#the-unattended-install) does.

## Run from a phone

Steps 1 to 5 of the [run order](#run-order) stay in the operator's Terminal, `pve:deploy` and `provision`
among them. The steps after step 5 run as jobs on firstmate:
[Windows CI jobs](../../scripts/bin/home-ops-jobs.md#windows-ci) gives their order, their commands, what else
to do first and when to stop.

## Targets

| Target         | What it does                                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `provision`    | Makes the VM and installs Windows with nobody there                                                                                       |
| `deploy`       | Sets up a new VM and saves its first clean snapshot. `--watchdog=true` cancels it when the VM stays down                                  |
| `refresh`      | Rolls back to the clean snapshot, updates Windows, Git, Go and the runner, and replaces the snapshot                                      |
| `deploy-reset` | Installs or updates the reset service and the node filter. Run it again after a change to them                                            |
| `filter-check` | PASS or FAIL for the node filter and `--routerMac`, also while the service is held; with `--requireHold=true`, only then. Changes nothing |
| `probe`        | Proves from inside Windows that it reaches GitHub and no listed target                                                                    |
| `reset-timing` | Seconds of each stage of one reset, from its start to a runner online. Waits up to 25 minutes for one. Changes nothing                    |
| `verify`       | PASS or FAIL for the VM's settings and snapshot, the reset service, the filter, and Windows if the VM runs. Changes nothing               |
| `destroy`      | Removes the reset service, the filter, the VM with its snapshots, a leftover answer disc and the VM's SSH host key on your computer       |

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
clean snapshot is 45 days old or more, and an alert fires after 45 days. `refresh` waits for a
running job, then holds the reset service until it has a new snapshot.

## Alerts

The node pushes its readings to VictoriaMetrics every minute. The alerts are in
[`windows-ci-vmrules.yaml`](../../deployments/production/alerting/windows-ci-vmrules.yaml): a stopped
service, a hold older than 4 hours, a node that stopped reporting, a failed reset and a clean snapshot
older than 45 days. Waiting for the first probe does not fire the hold alert. If Windows reaches a
blocked target, the hold can fire that alert even before the first passing probe.

## If it goes wrong

| What you see                                                                                          | What to do                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Windows is not activated`                                                                            | Check the key in 1Password and activation in Settings, then run the target again                                                                                            |
| `provision` waits and Windows never installs: the console shows `Press any key` or no bootable option | The boot prompt was missed. On the node, run `qm stop 30400`, then run `provision` again                                                                                    |
| `provision` stops partway                                                                             | [Resume provisioning](#resume-provisioning) before running `deploy`                                                                                                         |
| `deploy` fails                                                                                        | Fix the cause and run it again. No snapshot was saved                                                                                                                       |
| `refresh` fails                                                                                       | The old snapshot stays and the VM can still run. Run `refresh` again: it rolls back first                                                                                   |
| No Windows job starts                                                                                 | On the node, `systemctl status windows-ci-reset` and `journalctl -u windows-ci-reset`. The log names the step                                                               |
| The log says `the node filter is not loaded`                                                          | `systemctl status windows-ci-filter`                                                                                                                                        |
| The service is waiting for the first isolation probe                                                  | Run [`probe`](#network). If it fails, fix the cause and run it again.                                                                                                       |
| The service is held and nothing is running                                                            | If Windows reached a blocked target, fix the isolation and run `probe` again. If maintenance ended, resume the service with the `resume` command of `reset.py` on the node. |
| `already has a clean snapshot`                                                                        | Use `refresh`. To rebuild, run `destroy`, then `provision` and `deploy`                                                                                                     |
| The product key in 1Password is changed                                                               | `destroy`, then `provision` and `deploy`                                                                                                                                    |

### Resume provisioning

If the VM exists and provisioning stopped, run `provision` again with the same storage. If Terraform
tracks the VM and records detached media, the command keeps the VM and does not reattach the
installer. If Terraform cannot confirm ownership, stop and resolve the state mismatch before
retrying. Do not run `deploy` until provisioning succeeds.

On failure, `provision` names the answer ISO and staging directory that can still hold installation
credentials. On the target node, `pvesm path local:iso/windows-ci-autounattend.iso` resolves the ISO's
path. The staging directory is `/var/lib/windows-ci-unattend`. Do not remove the answer ISO while
the VM still references it. A successful retry reports that both artifacts are absent.

## Tests

| Target | What it does                                                                                                                               |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `lint` | Ansible syntax checks, Terraform format, validation and a mocked plan                                                                      |
| `test` | The scripts, the plays, the reset service, the filter and the alert rules, each against stand-ins. It needs Terraform, Docker and Python 3 |

The tests in [`src/reset/__tests__`](src/reset/__tests__) check the rule about the rollback at every
place the service can be interrupted, and the filter in a container with its own network namespaces,
with each rule removed once. The guest tests need PowerShell 7 (`pwsh`). Without it they are skipped.
The connection tests also need OpenSSH's `sshd`. Their refresh across a reboot also needs the
`ansible.windows` collection installed and is skipped without it, so a green run with that skip does
not cover recovery from a reboot.
No test needs a Proxmox node or a Windows machine.
