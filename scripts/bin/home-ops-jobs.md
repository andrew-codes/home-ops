# Home Ops jobs from a phone

[`with-home-ops-secrets`](with-home-ops-secrets) runs one job of the reviewed list,
[`home-ops-jobs.json`](home-ops-jobs.json), with the Home Ops service account token. The run is
approved once in Infinitary Secrets, from a phone, so no 1Password prompt waits on Andrew's
MacBook Pro. It does not fall back to the 1Password app.

A crew runs these jobs on firstmate (the Linux guest [`resources/firstmate-vm`](../../resources/firstmate-vm/README.md)
builds), and no crew command runs on Andrew's MacBook Pro. A crew's request comes from a task on firstmate,
names the job and needs Andrew's `Allow for this task`.

## What runs on firstmate

On Linux the launcher runs only an entry that is marked `"firstmate": true` and whose route is the one in the
launcher's own table, `FIRSTMATE_ROUTES`: its target or command, its arguments and input, whether it changes
anything, and the names of the variables it sets. Any other entry stops with `NOT_ON_FIRSTMATE`, before the
launcher looks for a tool or asks 1Password for anything. The isolated test
`scripts/tests/home-ops-jobs.test.sh` checks both refusals with a stand-in `op` that records every call: none is made.

An entry with `"changes": true` runs inside a systemd user unit of a fixed name, `home-ops-changing-job.service`.
The unit keeps two rules, also when the launcher or any other process that watches the job is killed or hangs:

- **One changing job at a time.** systemd starts no second unit of that name until every program of the first
  has ended. A second changing job stops with `BUSY`. A job that only reads is not held back.
- **None runs into the 11:00 PM [nightly Infinitary update](../../resources/firstmate-vm/README.md).** A changing
  job starts only when its time limit, plus 10 seconds for its unit to end, is over before 11:00 PM in New York.
  Otherwise it stops with `UPDATE_WINDOW`, also from 11:00 PM to midnight. The latest start of a 30-minute job is
  just before 10:30 PM. At the limit, counted from the start of the unit, systemd kills every program of the job at
  once. The 10 seconds are for systemd to see them gone. No program of the job works in them.

The rules hold on firstmate alone. They do not see a deploy Andrew runs on his MacBook Pro, and ending a job ends
its connection, not a program it already started on the other machine. `systemctl --user status
home-ops-changing-job.service` on firstmate shows the changing job that runs now.

No entry that can change one of these is marked, and Andrew runs those himself in Terminal on the MacBook Pro:

- `pve-next` and settings both Proxmox nodes share
- firstmate's own machine
- the router and switches
- TrueNAS deploys and upgrades
- firstmate's backups, including deleting or restoring backups

`pbs:deploy` is in the last group. It sets the backup server's prune, garbage collection and verify
schedules, and that server holds firstmate's backups: the `daily-pbs` job on pve-next sends its nightly guest backups there.

## Firstmate's own keys

firstmate signs in to each machine it maintains with an SSH key of its own, never a person's. Andrew runs
[`set-up-firstmate-keys`](set-up-firstmate-keys) once, in Terminal on the MacBook Pro, from a fresh clone:

```sh
d=$(mktemp -d) && git clone -q --depth 1 https://github.com/andrew-codes/home-ops "$d" && \
  "$d/scripts/bin/set-up-firstmate-keys"
```

It needs `op` signed in to the 1Password app, Node with Yarn for the router rule, and the SSH keys that
reach the machines today. While Infinitary runs on the MacBook Pro, it says so first and waits for Return,
so that Infinitary can be quit before the long part. In order, it:

1. saves each key, with the machine's host key, in an item `<machine>-firstmate-ssh` in `home-ops`. Both
   Proxmox nodes share `proxmox-firstmate-ssh`. The item of the storage check on `k8s-main` holds no host key,
   since that machine's is saved once. It also saves `mac-mini-crew-signing` (the key the Mac
   mini already has), `pbs/ssh-host-key`, `andrew-mbp/public-key` and `firstmate-vm/ssh-host-key`, firstmate's
   own host key. It reads a Proxmox guest's host key through the guest agent or the node, not from the
   guest's address. 1Password's CLI cannot edit an SSH Key item, so an item is saved only once the machine's
   host key can be read. Where the machine's own item already holds a host key, as after
   [a rebuild](#after-a-machines-host-key-changes) and always for Pi-hole 2, that one counts. A run that finds a
   field missing from an item, or a machine with another host key than the saved one, names it, says what to do
   and leaves the items as they are. The command never replaces a saved `firstmate-vm/ssh-host-key`: after a
   rebuild of firstmate, run [`save-host-key firstmate-vm --through pve-next`](save-host-key) first;
2. installs each key as `restrict,from="<firstmate-vm/ip>"`, so it works from firstmate alone, with no
   terminal and no forwarding. The key in `k8s-main-storage-firstmate-ssh` also carries a `command=`: it is
   for a `storage-check` account on `k8s-main` that the command makes, and runs one installed
   [storage check](../../resources/windows-ci/README.md#network) alone. It reaches the Proxmox guests through their node. Old logins stay. A
   machine that refuses the line is left without a key, with what it had. The two Proxmox nodes share root's
   key file, so a refusal on either leaves both as they were, and neither gets a key while one is off or
   unverified: run the command again once both answer. The command names any account it could not
   confirm it put back;
3. lets firstmate into the CI network beside the MacBook Pro (`unifi:ci-apply`), once `ci-verify` shows
   that the router admits the MacBook Pro's address it was given;
4. removes the crew's commit signing key from the MacBook Pro, its files and its block in
   `~/.gitconfig.local`. It leaves them while Infinitary runs there, or a process still works in a folder
   that signs with that key, so quit Infinitary on the MacBook Pro first.

Pi-hole 2 is a container on the NAS. The command reads its host key from the container's own files over the
TrueNAS sign-in, and saves it as `pihole2/ssh-host-key` only when Pi-hole 2's address presents that same key,
which also replaces the key saved before a rebuild. When the two differ, it changes nothing for Pi-hole 2. It installs a key there
only in a run that made this comparison and holds its result in the vault.

The Windows guest agent sometimes loses an answer. The command sends the same script again, up to 5 times,
and then fails that machine.

It signs a request before it first uses each 1Password SSH key, so the approval prompt shows at once. It runs
no `ProxyCommand`, which could sign in unannounced: name a jump host with `ProxyJump`. Where this computer
has no single saved host key for a machine, the command says how to record the one read at its console. A
machine that is off is skipped and named, and a rerun does only what is left. A key it cannot read and a
router rule that does not admit the given address are failures, shown with what the machine or the check
said, so a run that ends with `DONE` had none. The firstmate VM gets no key.

The router rule admits the address this computer reaches the router from. When the rules hold another of the
MacBook Pro's addresses, such as its wired one while it is on Wi-Fi, put `CI_MACBOOK_IPS=<that address>` in
front of the command.

While Windows CI has a clean snapshot, the command skips it: a job's rollback would drop a key written now,
and the snapshot cannot be read without rolling back. Run `yarn nx run resource-windows-ci:refresh` to put
the key into the next snapshot.

The Mac mini deploy and the Windows CI `deploy` and `refresh` keep their machine's line. A machine that is
rebuilt gets it back from a rerun of the command, except Windows CI while it has a clean snapshot, as above.
To replace a key on purpose, delete its item and rerun: this gives firstmate a new login key there, and it
cannot sign in to that machine until a run has installed the new one, so do it only when the rerun can reach
the machine. To take a machine away, follow the revocation steps below, not this one.

### After a machine's host key changes

A rebuild gives a machine a new SSH host key. Deploys and the reviewed jobs then refuse the machine until
its new key is saved. [`machines.json`](../../packages/ssh-public-keys/machines.json) says where each
machine's key is kept. Andrew saves the new one, in Terminal on the MacBook Pro:

```sh
scripts/bin/save-host-key <machine>
```

It prints the old and the new fingerprint, and changes nothing when the saved key is already right. Deploys and
the reviewed jobs both take the new key from then on. How it learns the new key depends on the machine:

| Machine                                                               | Where the new key is read                                                                                               |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `k8s-main`, `windows-dev`, `firstmate-vm`, `tailscale`, `pihole`      | Through the Proxmox node that holds the guest. `provision` runs the command itself, for `windows-dev` `finish-install`. |
| `pihole2`                                                             | From the container's files on the NAS. `provision` runs the command itself.                                             |
| `pve-next`, `pve-node-2`, `pbs`, `truenas`, `gaming-pc`, `ops-runner` | From the machine's address. The command asks for a `yes` once both keys are compared on its own screen.                 |

The CI cluster and Windows CI record their key in their own `provision`, and the Mac mini keeps its own record
([apps/mac-mini](../../apps/mac-mini/README.md)).

The host that the command asks for a guest's or Pi-hole 2's key has to present its own saved key first. The
command never takes that one from this computer's `known_hosts`: it stops and says which key to save first.
`provision` adds `--through <host>` with the host it checked and changed, and then no other host is asked,
because another node can hold another guest under the same number. Without it the command looks on `pve-next` and
`pve-node-2`, so add it yourself when you know which node holds the guest.

The key is saved in the machine's own item, such as `pbs/ssh-host-key`. Some machines also have an older copy in
the SSH Key item of firstmate's login key, such as `pbs-firstmate-ssh/host-key`, which 1Password's CLI cannot
edit. Deploys and jobs read that copy only while the machine's own field is missing or empty, so it can stay as it
is, and a rebuild never asks for a new login key. A field that holds something other than one whole host key is
refused, never passed over for the older copy, and `save-host-key` writes the machine's key over it.

A deploy that works on several machines at once waits up to 60 seconds for each of them to show its key, and changes
none of them until all have. A command that changes something before it signs in, such as `provision` of a guest
through its Proxmox host, waits for that host the same way. A deploy of one machine that gives no answer goes on,
because its own play may wait for a restart; ssh still accepts only the saved key there. What a deploy cannot do is
take back work it finished before a machine lost its connection halfway.

Each machine has a read job, `<machine>:ssh-check`, that signs in with its key, only to the saved host
key, runs `hostname` and prints the fingerprint of that host key, which is no secret: `pve-next`,
`pve-node-2`, `k8s-ci`, `windows-ci`, `windows-dev`, `mac-mini`, `k8s-main`, `tailscale`, `truenas`,
`pihole2`, `gaming-pc` and `pbs`. The storage check's key has none: it runs no `hostname`.

## Which machines have a firstmate key, and replacing them

Twelve keys cover thirteen targets. The two Proxmox nodes share one key, so each of them has its own read
job but one saved key. The other keys belong to the CI cluster, Windows CI, windows-dev, the Mac mini, k8s-main,
k8s-main's `storage-check` account, the Tailscale exit node, TrueNAS, Pi-hole 2, the gaming PC and PBS. Pi-hole 1
keeps its own key. firstmate itself
has none. The machine table at the top of `set-up-firstmate-keys` lists the accounts each target gets.

To take a machine's key away, every step below is needed, and a step left out leaves a way back in:

1. Remove the machine from the setup command's list and from the deploys that keep its line. Until that code change is
   made, a routine run installs the key again, so the machine is not revoked.
2. Delete the machine's saved key item in `home-ops`. Both Proxmox nodes share one item, which goes only once both are taken away.
   While it exists, the setup command and the Mac mini deploy can install the key from it.
3. Remove its login line from each store that holds it:
   - each account the installer lists for the machine, in that account's login file on the machine. The two Proxmox
     nodes share root's key file, so both are changed together;
   - Pi-hole 2: the root login file on Pi-hole 2 itself. Its container files on TrueNAS hold its host key, not a login key;
   - TrueNAS: its account's keys, through the TrueNAS middleware, which owns `authorized_keys` and overwrites a direct edit;
   - Windows CI: its clean snapshot keeps the line, and `refresh` starts by rolling back to the newest snapshot, so a
     removal made only on the running guest is undone. Remove the line from the state that is captured, then confirm it is
     absent from the replacement snapshot. These steps alone do not finish Windows CI. The Home Ops Private space page Operator steps: windows-ci VM
     sets its stop condition; read it before counting Windows CI as revoked.
4. Count the machine as revoked only when steps 1 to 3 are done and confirmed. A failed read job is not evidence of
   revocation: the ordinary read job takes its host and identity from the saved item, which step 2 deletes, so it can
   fail before it reaches SSH.

To replace every key after a suspected leak:

1. The captain revokes the suspected exposed 1Password service account token and makes a new one with the scope the
   launcher already requires (its vault check, `VAULT_SCOPE`), then replaces the kept token with it. Never put the token
   or its account in a commit or a report.
2. For each machine, delete its saved key item (both Proxmox nodes share one item, so delete it once, in the same pass
   as both nodes), then run the setup command from a fresh clone, as above, with Infinitary quit on the MacBook Pro. Setup
   makes a new key for each deleted item and replaces the marked line on each machine it reaches.
3. Run `yarn nx run resource-windows-ci:refresh`, so Windows CI's clean snapshot holds the new key.
4. Run each machine's read job. A job that fails or is skipped is unverified: name the machine and leave it. Do not read a
   failed login as proof that its old key still works or that it is gone. The storage check's key has no read job,
   so it stays unverified until a `windows-ci:probe` run takes its storage controls.

Each machine has a read job, `<machine>:ssh-check`, that signs in with its key, only to the saved host key, and runs
`hostname`. The job list above has all of them.

## The k8s-main move's reads

These jobs check the [move of k8s-main to pve-node-2](../../resources/k8s/README.md#moving-the-vm-to-pve-node-2)
before and after it. None restarts, moves or backs up the VM, and none changes the network or a disk. Those steps of
the move stay with Andrew.

| Job                         | What it answers                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `unifi:storage-verify`      | Whether the storage network's switch ports are as declared                                                                |
| `k8s-main:move-plan`        | The rehearsal: `move-node.yml`'s plan mode, with its checks, outage estimate and route. It reads no backup; the move does |
| `k8s-main:vm-no-change`     | Whether `vm-plan` changes nothing. It fails on any change at all, also the NIC that `vm-plan` passes                      |
| `k8s-main:moved`            | Whether the VM runs on `pve-node-2` with the CPU type `x86-64-v3` and a link on each bridge it uses                       |
| `k8s-main:node-ready`       | Whether Kubernetes has the node `k8s-main` as Ready                                                                       |
| `k8s-main:iscsi-throughput` | `iscsi/throughput` on the node                                                                                            |
| `k8s-main:iscsi-verify`     | `iscsi/verify` on the node, over the storage path, with `--input confirmed`                                               |
| `pve-node-2:drive`          | Each drive of `pve-node-2`: model, serial, hours, health, wear, NVMe error log, and the guests with a disk on it          |
| `pve-node-2:board`          | The board of `pve-node-2`: model, the slots its firmware lists, and each PCIe port with its link and what is behind it    |
| `firstmate:memory-guard`    | Whether firstmate still fits in `pve-next`'s memory, by the check `firstmate-vm:provision` makes                          |

The jobs on the Proxmox nodes run [`home-ops-pve-read.py`](home-ops-pve-read.py). It signs in as `root` on each node
with firstmate's key, only to the saved host key, and sends only the commands on its list of reads. `move-plan` and
`memory-guard` run their Ansible play on firstmate itself, with each command answered by the node, because Ansible
writes temporary files on a host it runs a task on. The play's own `ssh` from `pve-next` to `pve-node-2` becomes a
sign-in from firstmate to `pve-node-2`, since `pve-next` has no key of the job's. So
`nx run resource-k8s:move-node/plan` as it is stays off the list. The rehearsal therefore does not show that `pve-next`
can sign in to `pve-node-2`. Every mode of the play signs in that way before its first change, and stops when it cannot.
The rehearsal does not show the connections that `qm migrate` makes either. Only the move and the offline copy make
those. They hold them to the saved host key, and the offline copy tries the first ones before it stops the VM. It cannot
try the one that carries the disk, so a wrong machine there is refused with the VM already stopped.

`pve-node-2` is the title of a 1Password item. The node has another name in Proxmox, the `hostname` field of that item.
Proxmox lists the node's guests under that name only. The jobs on the Proxmox nodes ask each node for its own name
first, and fail when a node does not say it. The Terraform target and the play take the name from the `hostname` field.
The play also takes the address from the `host` field, and stops when the cluster has another address for that name.

`pve-node-2:drive` fails when it finds no guest of the node, because nothing then shows which guests share the drive.

It prints `[address]` in place of all text that can be read as an IP address, because the name of a guest's disk can hold
its server's. Some names can be read as an IPv6 address too, and nothing in the line tells which it is. The job hides
those as well, so `/srv/std::cache` becomes `/srv/st[address]he`. The drive, the guest, the disk's slot (`scsi0`) and the
rest of the path stay. A longer row of numbers, such as `disk-300.1.2.3`, is no address and stays too.

For an NVMe drive it also reads the drive's error log:

- It prints how many entries the log has. For each status it prints how many entries have it, the lowest and the highest
  error number, and how many errors came from admin commands and how many from I/O commands (reads, writes and trims).
- It prints nothing else of an entry, because an entry also holds a block address and bytes of the drive's maker.
- The log holds no times. The highest number is the newest error, so a later run shows whether errors were added.
- The log holds the newest errors only, at most 256. The count since new can therefore be higher than the entries.
- When the drive gives only a part of its log, the job prints the counts of that part and fails.
- The status type tells the kind of error: `0x0` generic, `0x1` specific to one command, `0x2` media or data integrity,
  `0x3` the path to the drive, `0x7` the maker's own. Type `0x0` with code `0x02` is a command with a field that the drive
  does not accept.

`pve-node-2:board` helps to find a free M.2 or PCIe slot before you open the computer. It prints three lists:

- The slots that the firmware of the board lists. The job looks for each address of a slot on the PCI bus. The word `empty`
  means that the firmware calls the slot available, and that its port shows no device, no link and no card.
  `empty by the table alone` means that the job could not look at the port, so only the firmware says it. A slot that the
  firmware calls available gets neither word when a device, a link or a card shows there.
- Each PCI bridge and port, with its link now, its link at most, and the devices directly behind it. `no link` means that
  nothing answers there, and `link not read` that the node did not say. The firmware can mark the port of a soldered chip,
  such as a network chip, as a slot too.
- The other devices of the processor and the chipset.

The firmware's list can leave out M.2 slots or describe another board, and a board can hide a port that nothing uses. Use
the maker's manual for the board model to find which port each slot has and which slots share lanes. The job also prints the
processor's model, because some slots get their lanes from the processor.

The job fails when a part of the answer is missing, and a `FAIL` line names each part: the maker, model or revision of the
board, the processor, the name or use of a slot, a link or a card of a port, or the port of the NVMe drive. The rest of
what it prints still holds. A placeholder that the maker left, such as `To Be Filled By O.E.M.` or `Rev X.0x`, counts as
missing and shows as `not given`. The firmware of most boards gives no revision, so expect that line. The revision is then
only on the board itself.

The job reads the PCI bus twice, once for the devices and once for the ports. When the two reads name different bridges, it
fails and says nothing of any slot. Run it again.

A maker can put a serial number or a hardware address into any text of the firmware, and one can look like a model. The
job prints a text only when the whole of it is a name in `scripts/bin/home-ops-board-names.txt`, which says where the names
are from. It prints `withheld` in place of any other text, also of a real name that is not in the file, and then it fails.
In that case, look for the model on the board's box or its invoice. The job asks for no serial number. It reads the details
of every PCI bridge, also of one on a card, and prints only their links and slots.

Only this job can ask for these reads. A play that asks for one is refused.

What these jobs leave on a machine is the record of the sign-in. The `iscsi` checks run Ansible on `k8s-main`, which
keeps temporary files there while a task runs. `vm-no-change` reads the Terraform state and the Proxmox API, and takes
no state lock, because the backend configures none. It signs in to the API of `pve-next` with the Proxmox password, so
before it plans it asks the node which certificate that API presents, over the job's SSH login to the saved host key.
Terraform then refuses, for the configured address, any certificate the system does not vouch for, before it sends the password. The job does not
trust the cluster's CA, which would then also vouch for the state bucket. A certificate of the node's own
(`pveproxy-ssl.pem`) works when it lists the address in `pve-next/host`, lists no name but `pve-next`'s own, and cannot
sign others; the job names the reason when it refuses one. `vm-plan`, `vm-apply` and `provision` make the same check
against what their computer trusts
([the Proxmox certificate](../../resources/k8s/README.md#the-proxmox-certificate)).

`k8s-main:iscsi-verify` needs the storage cables. Pass `--input confirmed` only after Andrew has said the cables are in;
it sets `STORAGE_LINKS_CABLED` for that run, and the job refuses without it.

None of them checks how fast a drive is. The [disk sync test](#the-disk-sync-test-of-pve-node-2) does.

`restrict` refuses a terminal, so [`home-ops-ansible.cfg`](home-ops-ansible.cfg) turns `usetty` off.
[`firstmate-key-options.py`](../tests/firstmate-key-options.py) checks the limits on real macOS and
Windows in its own workflow.

## The disk sync test of pve-node-2

`pve-node-2:disk-sync` shows whether the new drive in `pve-node-2` completes small synced writes fast enough for `etcd`.
Run it once the drive is [fitted](../../apps/pve/README.md#a-drive-for-vm-disks) and before the drive gets its storage. If
it does not end with `OK`, do not move `k8s-main`.

[`home-ops-disk-sync.py`](home-ops-disk-sync.py) signs in to `pve-node-2` alone and runs
[`home-ops-disk-sync-node.py`](home-ops-disk-sync-node.py) there. That program writes nothing unless all of this holds:

- Exactly one NVMe drive says that it is a `WD_BLACK SN850X` of 2 TB. Linux gives a path such as `/dev/nvme1n1` to whichever
  drive it finds first, so the program opens the drive by its lasting identity and asks for its model and identity again
  once it has it.
- No file system, LVM or RAID uses the drive or a partition of it. The kernel refuses the test otherwise, and refuses those
  the drive until the test ends.
- The drive has no partition.
- Each byte of the drive is a zero. Only the mark that a whole test of this same drive leaves can be there too.
- Nothing wrote on the drive while the program read it. The kernel counts the writes on each drive.

So it does not write over data that was on the drive when it read it. A drive that was erased in a way that does not leave
zeros counts as not blank, and the test then writes nothing. The program reads all 2 TB to know this, which takes about 10 to
20 minutes.

[`pve:add-vm-drive`](../../apps/pve/README.md#a-drive-for-vm-disks) makes the same check before it gives the drive its
storage, and also asks for the mark of a whole test. Right before Proxmox makes the storage, it asks once more that this is
the same drive and that nothing wrote on it since. A drive that was taken out and put back, or a node that restarted, stops it
too, because the kernel then counts the writes from zero again.

**Nobody else may use the drive during the test or while it gets its storage.** Nothing blocks another program that starts to
write on it then, and neither the test nor the command notices a write after its last check. A test also fills its 80 MiB
with zeros at its end, so anything that another program wrote there during the test is erased.

Then the program writes 2300 bytes and calls `fdatasync` 50 times a second. Each of these is one sync, with one flush of the
drive. The first minute has no load. The second minute has a load of 64 MiB a second beside it.

The figures leave out what the file system of a VM adds. It can flush its own journal after a sync of `etcd`'s log: on Linux
6.8, `ext4` did so for 56 of 100 syncs of this size. So a result close to a limit is a weaker sign than one far below it.

The move stops on any of these results. The limits were set before the drive was measured:

| Result, in either minute                                    | Why                                                                                       |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Fewer than 99 of 100 syncs ended in under 10 ms             | [etcd's guidance](https://etcd.io/docs/v3.6/faq/) for the syncs of its log                |
| One sync took 500 ms or longer                              | The threshold of the [`EtcdSlowFsync`](../../deployments/base/alerting/README.md) warning |
| A sync was not made within a second after its minute        | The test is then not complete                                                             |
| The drive took less than nine tenths of the load            | The second minute then does not show how the drive syncs beside that load                 |
| No complete answer, or one that the job cannot read or keep | Nothing then shows that the drive is fast enough                                          |

A sync counts from the moment it was due, so a stall also counts against the syncs that waited behind it. The load keeps
to its pace: by the program's clock, each write of 1 MiB comes at least 1/64 second after the one before it. What a slow
write holds up is left out.

This is a changing job, because it writes on the node. It writes within 80 MiB of the new drive alone, and changes no
setting. At its end it fills that place with zeros again and leaves only its mark of 4 KiB. The mark says that a test of this
drive came to its end on the node. It does not say that the drive passed, or that the job got the result: the connection can
break in the moment that the mark is written. So a result counts only when the job itself received it, and the drive passed
only when the receipt of the last run says `STAGE=OK`.

The program ends when the look at the drive takes more than 25 minutes, and three minutes after that look at the latest. It
also stops when the job is killed or the connection is cut, and after 15 seconds when the network goes silent. It then has 5
seconds to fill the place with zeros, and leaves no mark unless it was already writing it. One case takes longer: when the
drive stops answering, a write can hang inside the kernel, and the program then stays until the drive answers or the node
restarts.

A test cannot clear the place when it reaches its limit of three minutes, when it is killed on the node or when the power
fails. What it wrote then stays, and the drive counts as not blank.

A changing job returns only its receipt. The figures and the verdict are on firstmate, in a new file for each run in
`~/.local/state/home-ops/disk-sync`. The name of the file starts with the time of the run in UTC. Read the receipt
first:

- `STAGE=OK`: the drive passed.
- `STAGE=JOB`, and a `FAIL` line of this run says `99 of 100 syncs must end in under 10.00 ms` or `a sync took`: the
  drive was measured and is too slow. Do not move.
- `STAGE=JOB`, and the `FAIL` lines of this run say only `not every sync was made` or `the drive took less than`: the
  test is not complete, so it does not show whether the drive is fast enough. Do not move. Look for what else used the
  node at that time, then run the job again.
- `STAGE=JOB`, and the file of this run says `nothing shows that etcd can run`, is empty or is not there: there are no
  figures. Do not move. Fix the reason, then run the job again.
- That file gives the reason `the drive is not blank`: this run wrote nothing. An earlier test that could not clear its place
  can be the cause, or data. Only Andrew decides whether the drive is erased again.
- Any other `STAGE`: the job did not start or did not end by itself, so there is no result. Do not move. An older file
  there is from an earlier run, so do not read it as this one's result.

Do not run it while a CI machine on `pve-node-2` is being created or reset. The two would slow each other down.

The test covers two minutes. It does not show a stall that comes once a day or with the weekly trim. It writes to the drive
itself, so it also does not include what the thin pool and a VM's virtual disk add. After the move, `EtcdSlowFsync` watches
the real syncs.

## Run a job

Start it through Infinitary Secrets with `home-ops-1password-token` mapped to
`OP_SERVICE_ACCOUNT_TOKEN`. Approve with `Allow for this task`, never `Always allowed`.

A job whose entry has `kept` also takes values that 1Password does not hold. Map each named variable, such as
`HOME_OPS_KEPT_B2_KEY_ID`, to its Infinitary secret in the same request. The run stops with `KEPT` when one is
missing. Only that job's process gets them, and its saved output is redacted of them.

```sh
scripts/bin/with-home-ops-secrets --revision <full-commit-id> \
  --receipt <absolute-new-receipt-path> [--job <job>] [--input <value>] [--output <absolute-new-output-path>] \
  [--handed <name> <path>]...
```

`--job` defaults to `pihole:phone-status`. The worktree must be clean at `--revision`, with no root
`.env`, `.env.local` or `.local.env` file, and none may be added during a run, since Nx reads them at
startup. A reviewed, unmerged commit can be run by passing its full revision.

The command takes no program as an argument. The launcher finds what it runs at fixed locations,
never on `PATH`, and refuses one that others can write or that leads elsewhere.
[The Pi-hole README](../../apps/pihole/README.md#phone-approved-service-status) lists them and how to
put Node 26.15.1 in place. A job that needs more than macOS ships names it in `tools`:

| Program                                                            | macOS                                  | Linux (firstmate)     |
| ------------------------------------------------------------------ | -------------------------------------- | --------------------- |
| `op`                                                               | `/opt/homebrew/bin`                    | `~/.nix-profile/bin`  |
| `ansible-playbook`, `ansible-galaxy`, `go`, `kubectl`, `terraform` | `/etc/profiles/per-user/<account>/bin` | `~/.nix-profile/bin`  |
| `sshpass` tool                                                     | `/opt/homebrew/bin`                    | not available         |
| `rclone`                                                           | not available                          | one `/nix/store` path |

The programs of a Nix profile must lead into `/nix/store`. `~` is the account's home folder
as the system records it, not `HOME`.

`rclone` is in no profile: its version is pinned by its store path, `STORE_TOOLS` in the launcher, and firstmate's
`deploy` keeps that path ([rclone](../../resources/firstmate-vm/README.md#rclone)). When a run stops with `TOOL=rclone`,
the next `deploy` puts the same signed build back.

| Job                                          | Changes anything | On firstmate | `--input`                                                                             | `--output` |
| -------------------------------------------- | ---------------- | ------------ | ------------------------------------------------------------------------------------- | ---------- |
| `pihole:phone-status`                        | no               | yes          |                                                                                       | no         |
| `unifi:probe`, `unifi:ci-probe`              | no               | yes          |                                                                                       | yes        |
| `unifi:storage-plan`, `unifi:storage-verify` | no               | yes          |                                                                                       | yes        |
| `unifi:ci-plan`, `unifi:ci-verify`           | no               | yes          | `CI_MACBOOK_IPS`, such as `192.0.2.10,192.0.2.5`: the MacBook Pro's, then firstmate's | yes        |
| `stream-token:check`                         | no               | yes          |                                                                                       | yes        |
| `cluster:status`                             | no               | yes          |                                                                                       | yes        |
| `truenas:b2-key-ids`                         | no               | yes          |                                                                                       | yes        |
| `truenas:b2-read`                            | no               | yes          | a request, such as `rule` (required)                                                  | yes        |
| `truenas:b2-restore`                         | no               | yes          |                                                                                       | yes        |
| `mac-mini:deploy-crew-tools`                 | yes              | yes          |                                                                                       | no         |
| `mac-mini:deploy-crew-signing`               | yes              | yes          |                                                                                       | no         |
| `mac-mini:deploy-unreal-tools`               | yes              | yes          | the full path on the Mac of Xcode's `.xip` (required)                                 | no         |
| `ci:network-isolation`                       | yes              | yes          | `CI_MACBOOK_IPS`, as for `unifi:ci-verify`                                            | no         |
| `ci:router-fields`                           | no               | yes          | `CI_MACBOOK_IPS`, as for `unifi:ci-verify`                                            | yes        |
| `mac-mini:verify`                            | no               | yes          |                                                                                       | yes        |
| `<machine>:ssh-check`                        | no               | yes          |                                                                                       | yes        |
| `k8s-main:iscsi-verify`                      | no               | yes          | `confirmed`, the cables are in (required)                                             | yes        |
| The k8s-main move's reads (above)            | no               | yes          |                                                                                       | yes        |
| `pve-node-2:disk-sync`                       | yes              | yes          |                                                                                       | no         |
| `pbs:deploy`                                 | yes              | no           | `PBS_ENABLE_NUT`, `0` or `1` (required)                                               | no         |
| `windows-ci:router-mac`                      | no               | yes          |                                                                                       | yes        |
| `windows-ci:deploy`                          | yes              | yes          |                                                                                       | no         |
| `windows-ci:deploy-reset`                    | yes              | yes          | the router's MAC address                                                              | no         |
| `windows-ci:filter-check`                    | no               | yes          | the router's MAC address                                                              | yes        |
| `windows-ci:probe`                           | yes              | yes          |                                                                                       | no         |
| `windows-ci:verify`                          | no               | yes          |                                                                                       | yes        |
| `windows-ci:reset-timing`                    | no               | yes          |                                                                                       | yes        |
| `mac-mini:deploy-repository`                 | yes              | yes          |                                                                                       | no         |
| `mac-mini:verify-repository`                 | no               | yes          |                                                                                       | yes        |

`truenas:b2-restore` shows that an older version in the TrueNAS bucket can be restored with rclone as of a point in time.
It takes the two kept values of `truenas:b2-read` and refuses the same keys, so it runs only with a key that can read this
bucket and nothing else. It picks a file of at most 1 MB in a Mac's Time Machine folder that a newer upload replaced in
the last 3 days, restores the version from before, compares its SHA-1 with the listed one and keeps nothing. The output
also shows the exact time of that upload and the SHA-1 of the current version, which differs. rclone gets one attempt at
that one file: it opens none that is larger than the version picked, and copies nothing else when it does not find the
file. Without `match: yes` the job fails.

`--output` saves what a read job printed, with the values it was given replaced by `[redacted]`. A
setting shorter than four characters (an address, host name or user name) is replaced only where it
stands alone; any other field that short stops the run with `FIELD_FORMAT`. A job that changes
something returns only its receipt, with a `NOTE=` line for each thing an entry with `notes` wrote about
itself: a note holds no dot and no colon, so no address fits in one, and one that holds a given value is
left out. Nx's cache of a run is kept in a folder that goes with it, and
the copy of the task's output that Nx writes there is left empty.

`mac-mini:deploy-crew-signing` puts the crew's commit-signing key from the `mac-mini-crew-signing` item on the
Mac mini, and never makes a key. It stops before reaching the Mac when the item's private key is not the half of its
saved public key. Its receipt says whether crew signing was `already in place`, was `changed`, or kept the key and `changed` its Git settings
([Mac mini README](../../apps/mac-mini/README.md#crew-commit-signing)).

The receipt of `mac-mini:deploy-unreal-tools` says in `NOTE=` lines what the job found and did. `Before - ` and
`After - ` give the version of Xcode, the number of its folder and whose tools are selected. The number changes when
another copy takes Xcode's place. `Changed - ` lists the steps that changed something, or `nothing`. When the job
stops, `Stopped at - ` names the step. The job downloads Xcode's Metal toolchain from Apple, and Pillow and NumPy from
PyPI, when they are missing.
[The Mac mini README](../../apps/mac-mini/README.md#tools-for-unreal-engine) says what it installs and when it reads
the `.xip`.

`ci:network-isolation` changes only the CI cluster, where it makes one probe pod and removes it. It keeps its
results on firstmate, since a changing job returns only its receipt
([CI isolation job](../../infrastructure/base/arc/isolation-job/README.md)).

No job deploys the backup server from a phone. The `pbs:deploy` entry is not marked for firstmate, and Andrew
runs the deploy himself in Terminal on the MacBook Pro
([PBS](../../resources/pbs/README.md)). The entry signs in with firstmate's key for that server, which works
only from firstmate, where the launcher refuses the entry.

`--handed` gives a job a file that is in neither the revision nor 1Password, such as a host key another job read
from a new machine. The entry names the file and the SHA-256 checksum that was reviewed. The launcher reads the file
once and hands the job a copy of the bytes it checked, before it asks 1Password for anything. A file that is
missing, differs or is not in the entry stops the run with `HANDED_FILE`. Keep the path an argument of its own, since
Infinitary Secrets hands the launcher a read-only copy of a file only when an argument is exactly its path.

### Mac mini repository host keys

`mac-mini:deploy-repository` takes two independently sourced handoffs. Read the saved host record from firstmate's
`~/.ssh/known_hosts`, using the `windows-dev` host name resolved by `ssh -G windows-dev` and `ssh-keygen -F`.
Obtain `C:\ProgramData\ssh\ssh_host_ed25519_key.pub` independently from windows-dev through an approved read.
Never obtain either key from the network. The handoffs are public keys; keep them separate so the deploy compares
the saved record with the file read on Windows.

To recreate the exact files after a rebuild, set `saved_record` and `windows_public_key` to those independently
obtained inputs, and `saved_key` and `windows_key` to two new local output paths. On firstmate, run:

```sh
for pair in saved windows; do
  if [ "$pair" = saved ]; then source=$saved_record; output=$saved_key; else source=$windows_public_key; output=$windows_key; fi
  awk '{ for (i = 1; i < NF; i++) if ($i == "ssh-ed25519") { print $i, $(i+1); n++ } } END { if (n != 1) exit 1 }' "$source" > "$output" || exit 1
  printf '%s  %s\n' '9c7b747351a41796ca0d5b533f6035fb4fcc65851880f39d6f426ed9c5804535' "$output" | sha256sum --check --status || exit 1
done
```

Pass `--handed saved_host_key "$saved_key" --handed windows_host_key "$windows_key"` to the deploy job. The
normalization keeps only the key type and data, followed by a newline; comments and host names cannot affect the
checksum. A missing or different key stops the job before it reads 1Password. The verification job needs no handoffs.
A separate Windows setup follows; these Mac jobs create no Windows account or authorized key.

The receipt holds the job, the revision, whether the job changes anything, its `--input` (`accepted` in its place for `ci:router-fields`, whose input is addresses), the stage,
the `FIELD` (`item/field`, or a kept value's variable), `TOOL` or `FILE` that stopped it, if one did, and the exit status. It is an unsigned log written by the same user, not proof against tampering;
Infinitary records the approval and use separately.

| `STAGE`                                         | What stopped the run                                                                          |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `OK`                                            | Nothing                                                                                       |
| `START`, `WORKTREE`, `ROOT_ENV`, `NODE_VERSION` | The token is missing, or the worktree or Node is not as above                                 |
| `JOB_LIST`, `INPUT`, `OUTPUT`                   | An unknown job, a refused `--input` or `--output`                                             |
| `HANDED_FILE`                                   | The `FILE` line's file is missing or is not the reviewed one, or the entry names no such file |
| `KEPT`                                          | The kept value the `FIELD` line names was not handed to the run                               |
| `NOT_ON_FIRSTMATE`                              | On firstmate, the entry is not marked for it or runs another route than the reviewed one      |
| `BUSY`                                          | On firstmate, another changing job is running or still ending                                 |
| `UPDATE_WINDOW`                                 | On firstmate, the changing job could still be running at 11:00 PM                             |
| `UNIT`                                          | On firstmate, the account's systemd did not answer or did not start the job                   |
| `TOOL`                                          | The program the `TOOL` line names is missing from its location or unsafe                      |
| `CHECKOUT_COPY`                                 | The private copy of `--revision` or its packages could not be made                            |
| `VAULT_SCOPE`, `ITEM_LOOKUP`, `VAULT_READ`      | The account's vaults are not `home-ops` and `agents`, or a field is missing                   |
| `FIELD_FORMAT`                                  | A public key field OpenSSH cannot read as one key, or a too short field                       |
| `RATE_LIMIT` (exit 75)                          | 1Password's rate limit. Wait; the launcher never retries                                      |
| `JOB`, `TIMEOUT`, `CLEANUP`                     | The job failed, ran out of time, or left its SSH agent running                                |

The launcher reads the list as `--revision` holds it, and runs the job from a private copy of that
revision. For an Nx target, Yarn installs the packages there from the committed cache, without network
or build scripts. The checkout needs no install of its own, and nothing in it reaches the job, during
the run or left from before. What a job writes in its copy is deleted with it.

The worktree still has to be clean. The committed cache holds the packages for macOS and for Linux with
glibc, each on arm64 and x64, so a `yarn install` on one of these changes nothing in it. On another platform
an Nx target stops at `CHECKOUT_COPY`.

The install and the job get an empty `HOME` of their own, so Yarn, Ansible and curl take no settings or
plugins from the account's home folder. Yarn reads only the revision's `.yarnrc.yml`. Ansible reads only
[`home-ops-ansible.cfg`](home-ops-ansible.cfg), with the collections installed with Ansible itself.

A service account on a personal or family plan gets 1,000 requests a day. The launcher reads each
field once, by vault and item ID. Two items with one title in a vault stop the run.

## What a job gets

The token stays in the launcher and is dropped before the job starts.

On firstmate, other programs of the same account cannot read the token from `/proc` once the launcher's code
runs. It turns off core dumps and tracing for itself first, before its other imports, and it starts `op` from a
copy in memory that the account can run but not read, so `op` is protected the same way. It ends every process
`op` left running as soon as the fields are read.

The fields and the SSH keys then go from the launcher to the process that runs the job over a socket. The launcher
answers only that process, which has turned off tracing for itself by then. No pipe, argument, environment or file
holds them on the way, and neither does `systemd-run`, which starts a changing job's unit. `ssh-add` is also given
each key over a socket, because another program of the account can open a pipe it holds.

One window remains. Until Python has started and read the launcher, its environment, the token included, can be
read by any program of the same account. That took 10 to 15 milliseconds in 30 measured runs on firstmate. A
program that watches for the launcher at that moment could take the token.

This protection ends where the job begins. The job's own programs, such as Node and Ansible, are ordinary programs
of the account, and while the job runs another program of the account can use the job's `op` and its SSH agent.

- `op` in the job is a stand-in that answers only `op read` of the fields the entry names, from
  memory. Every other `op` command fails.
- An entry with `sshKeys` gets a private `ssh-agent` holding only those keys, which is stopped after
  the job. `ssh`, `scp` and `sftp` in the job read no SSH configuration of the account or the computer, and offer no
  key of the account's `~/.ssh`. They use that agent, or none, and the identity files their command names.
- The job and every program in its process group are stopped when it ends, runs out of time or the run
  is cancelled. A program that leaves the group, such as a playbook run with its own stop signal, is left
  to the job to stop. On firstmate, the unit of a changing job ends those programs too.

The launcher checks that the account sees exactly `home-ops` and `agents`. An approved run holding
that token can read both vaults, so approving a task does not limit the token to one job. The owner
stated that the account was created read-only; write access was not tested.

## Windows CI

These jobs take [`resources/windows-ci`](../../resources/windows-ci/README.md) from a provisioned VM to a
proven one. No job does what comes before them. In Andrew's Terminal, first do steps 1 to 3 of the
[run order](../../resources/windows-ci/README.md#run-order): the CI network, then `pve:deploy` and its
read-back of the nightly backup job against the expected result kept in the Home Ops private space, then the product key. `provision` changes things
through `pve-next`, so it stays there too, as do two steps after it:

1. `OP_VAULT=home-ops yarn nx run resource-windows-ci:provision --diskStorage=<storage>`.
2. [`set-up-firstmate-keys`](#firstmates-own-keys), so that `windows-ci-firstmate-ssh` holds the VM's key and
   `k8s-main` has the probe's `storage-check` login.
   Run it before the first `deploy`: it skips the VM once a clean snapshot exists.
3. [`build-probe-inventory`](build-probe-inventory) builds the probe's target list and saves it as
   `windows-ci/probe-inventory`. Run it from a clone of `main`, after step 2, because it reads the router as
   [`ci:network-isolation`](../../infrastructure/base/arc/isolation-job/README.md) does, and the router's rules admit
   firstmate only once `set-up-firstmate-keys` has run. It needs `yarn`, and `CI_MACBOOK_IPS` where this computer
   reaches the router over Tailscale. Run it again after a change to the home network.
   [What the list holds](../../resources/windows-ci/README.md#the-probes-target-list) says which targets it takes
   and when it saves nothing.

Then the jobs, in this order, each with
`scripts/bin/with-home-ops-secrets --revision <full-commit-id> --receipt <absolute-new-receipt-path>` and:

| Order | Arguments                                                     | Go on only with `OK` on the receipt, and                                                    |
| ----- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 4     | `--job windows-ci:router-mac --output <path>`                 | one `ROUTER_MAC=` line in the output                                                        |
| 5     | `--job windows-ci:deploy`                                     | a `NOTE=Saved the snapshot` line. A watchdog note says why it cancelled                     |
| 6     | `--job windows-ci:deploy-reset --input <MAC>`                 | a `NOTE=The reset service is installed` line                                                |
| 7     | `--job windows-ci:filter-check --input <MAC> --output <path>` | `PASS` for every check in the output, `the reset service is held` among them, and no `FAIL` |
| 8     | `--job windows-ci:probe`                                      | a `NOTE=The probe passed` line                                                              |
| 9     | `--job windows-ci:verify --output <path>`                     | `PASS` for every check in the output, and no `FAIL`                                         |
| 10    | `--job windows-ci:reset-timing --output <path>`               | a `total` line in the output                                                                |

The session that runs the jobs reads the address from step 4's output and passes it as `<MAC>`; nobody types it.

Send no job to the runner until `probe` and `verify` pass. Anything short of the row above stops the run, a job
that ended before it printed a `FAIL` too: do not run the job again, report it. That goes for a port 22 block on
the VM too. A probe that reached a target leaves the service held until a probe passes. After any other failed or
unproven probe, read whether the service is held with `filter-check`, never from the failed receipt, and
fix the cause before the next probe.

A job that changes something and was stopped, cancelled or timed out may have gone further on the node or the
VM than its receipt says. Read the state back before anything else runs: `filter-check` says whether the service
is held and the filter loaded, and `qm listsnapshot 30400` on the node, in your own Terminal, which snapshots
there are.

- `deploy`, `probe` and `verify` hold the node's key and the guest's key, and check both machines' saved
  host keys. `probe` also holds the key of `k8s-main`'s `storage-check` account, and checks that machine's host key. That
  key runs the [storage check](../../resources/windows-ci/README.md#network) and no other command, and gives no
  root or cluster access. The other jobs hold the node's key alone, and `router-mac` holds `k8s-ci`'s.
- `deploy-reset` alone is given the GitHub App's private key. The launcher refuses any other entry that
  names it.
- `deploy` runs with a watchdog: a session on the node asks every 15 seconds whether the VM runs and its
  guest agent answers. It cancels the setup, so that no snapshot is saved, after 4 minutes of `down`, or when
  the node is silent for 60 seconds or answers anything else. It stops watching before the planned shutdown. The VM is left running.
- The guest's count of new SSH connections is kept in `~/.local/state/home-ops/windows-ci-connections` on
  firstmate, over all runs, as [the README says](../../resources/windows-ci/README.md#network).
- `deploy` may take 3 hours and `deploy-reset` 45 minutes; every other job 30 minutes. Neither starts when its
  limit reaches 11 PM, firstmate's update, so a `deploy` can start until just before 8 PM.

## Add a job

A job is one entry of [`home-ops-jobs.json`](home-ops-jobs.json), added in the change that adds its
code, and reviewed like code: what it names is what it can read.

| Key                | Meaning                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `changes`          | Required. Whether the job changes anything                                                                                                                                                                                                                                                                                                                                    |
| `firstmate`        | Whether it may run on firstmate. Never for the classes above. Needs a row in `FIRSTMATE_ROUTES`                                                                                                                                                                                                                                                                               |
| `timeoutSeconds`   | Required. At most 1800, apart from the two jobs in the launcher's `LONGER_SECONDS`                                                                                                                                                                                                                                                                                            |
| `target`/`command` | One of them: an Nx target, or a command run from the repository root                                                                                                                                                                                                                                                                                                          |
| `reads`            | `op://` references the job may `op read`                                                                                                                                                                                                                                                                                                                                      |
| `inputReads`       | By `--input` value, more references that only a run with that input reads and needs                                                                                                                                                                                                                                                                                           |
| `publicKeys`       | References among those that must hold one public key line, checked before the job starts. The key fields of `files` are checked without it                                                                                                                                                                                                                                    |
| `sshKeys`          | `op://.../private key?ssh-format=openssh` references loaded into the job's agent                                                                                                                                                                                                                                                                                              |
| `env`              | Environment variables. `{field:op://...}`, `{file:name}`, `{agent}` and `{state:name}` are filled in. A state file outlasts the run                                                                                                                                                                                                                                           |
| `tools`            | Programs from the table above, which the job finds on its `PATH`                                                                                                                                                                                                                                                                                                              |
| `files`            | Files made for the job: `publicKey`, `fingerprint`, or `host` and `hostKey` (known_hosts, or a list of them for more machines), with the `olderHostKey` that [`machines.json`](../../packages/ssh-public-keys/machines.json) gives the machine, read only while `hostKey` is missing or empty. `private` for a field only its owner reads. `sha256` for one the run is handed |
| `notes`            | Whether the receipt takes the lines the job writes to the file named by `HOME_OPS_NOTES`                                                                                                                                                                                                                                                                                      |
| `args`             | Arguments. `{file:name}`, `{agent}` and `{input}` are filled in, never a field                                                                                                                                                                                                                                                                                                |
| `input`            | One checked, non-secret value: `pattern`, and `env` or `option` for where it goes                                                                                                                                                                                                                                                                                             |
| `output`           | Allow `--output`. Only with `changes` false                                                                                                                                                                                                                                                                                                                                   |

References name items by title; the launcher turns them into IDs.

An entry for firstmate also needs its row in `FIRSTMATE_ROUTES` in [`with-home-ops-secrets`](with-home-ops-secrets).
Add or change a row only after reading what the route runs and finding that it changes none of the machines and
settings above.

A job that logs in to the Mac mini, windows-dev, a Proxmox node or the Windows CI guest sets `HOME_OPS_KNOWN_HOSTS` to its `host` and `hostKey` file
and `HOME_OPS_IDENTITY` to its `publicKey` file. With both set, those targets check the machine's host key in that
file alone, offer that key alone, and never learn a host key or repair SSH. With neither, they offer the
account's own keys. A deploy then takes the host key saved in 1Password, or for the Mac mini and the Windows CI
guest the one in the account's own file. A guest connection (`ansible_shell_type` `powershell`) takes `HOME_OPS_GUEST_IDENTITY`
instead.

## Tests

`yarn nx test scripts` runs `scripts/tests/home-ops-jobs.test.sh`, `home-ops-ssh.test.sh`,
`home-ops-pve-read.test.sh`, `home-ops-disk-sync.test.sh` and the
launcher tests in containers with stand-in 1Password items and no network. `home-ops-changing-jobs.test.sh` runs
changing jobs under a real systemd, and kills or freezes each process that watches one. Both it and
`home-ops-jobs.test.sh` need Docker 28 or later. `home-ops-token.test.sh` reads
`/proc` as another program of the account would, and `home-ops-packages.test.sh` installs the checkout's
packages for Linux x64.
Four journeys run on demand. `scripts/tests/home-ops-launcher-journey.sh` checks the real Yarn and Nx path; run
it when the launcher or its coverage changes. `scripts/tests/home-ops-mac-mini-journey.sh` runs the Mac mini's
jobs with the real Ansible and OpenSSH against a stand-in Mac; run it when the launcher, those jobs or the Mac
mini's targets change. Its signing cases also run with every scripts test, through
`scripts/tests/auto-mac-mini-signing-journey`. `scripts/tests/home-ops-ci-isolation-journey.sh` runs `ci:network-isolation` with the real
OpenSSH against a stand-in router, cluster and CI host; run it when the launcher, that job or its code changes.
`scripts/tests/home-ops-disk-sync-journey.sh` runs `pve-node-2:disk-sync` at its full length against a stand-in node;
run it when the launcher, that job or its code changes.
