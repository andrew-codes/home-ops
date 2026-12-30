# UniFi storage VLAN, CI network and node addresses

Creates the storage VLAN on the UDM and puts the ports of the storage link into it. The storage link has three ends: the 10G NAS NIC 2, the spare pve-next port and the spare pve-node-2 port, which carry iSCSI between TrueNAS and the `k8s-main` VM so that nothing else shares that network. The whole design is in [the storage network plan](#where-this-fits); this project is only the UniFi part.

It also builds the [CI network](#ci-network) for the two CI VMs.

The writes run on the captain's machine with his own UniFi login, and no agent runs them. An agent may run the reads (`probe`, `storage-plan`, `storage-verify`, `ci-probe`, `ci-plan`, `ci-verify`, and the reads of the [CI isolation check](../../infrastructure/base/arc/isolation-job/README.md)) only through the [reviewed job list](../../scripts/bin/home-ops-jobs.md) on firstmate, after the captain approves the run.

## What it manages

| Object                                      | Setting                                                                           |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| Network `Storage`                           | VLAN 20, purpose `vlan-only`: layer 2 only, no gateway, no DHCP, no firewall zone |
| Port profile `Storage access`               | `Storage` as the native network, tagged VLANs blocked, no isolation               |
| Port assignments (`src/storage/ports.json`) | The profile on the NAS NIC 2 port, the pve-next storage port and the pve-node-2 storage port |

The addresses (`192.168.20.0/29`, NAS `.1`, k8s-main `.2`) live on the hosts. UniFi only carries the VLAN. Nothing here touches the Default network, the Guests network, the firewall or any port that is not listed.

Everything is found by name or by switch MAC, never by position. A network called `Storage` that is not `vlan-only` on VLAN 20, or another network on VLAN 20, stops the run. A port profile called `Storage access` is taken as this project's own, and apply updates it. `remove` deletes the network and the profile only when the tool [recorded making them](#rollback).

## Run order

The commands in this README are the owner's, typed at a terminal with his own 1Password sign-in. An agent does not run them as written: it runs the reads as jobs of the [reviewed list](../../scripts/bin/home-ops-jobs.md), which saves what each printed.

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```bash
OP_VAULT=<vault> yarn nx run unifi:probe          # first run: shows the router's fingerprint, sends no login
export UNIFI_TLS_FINGERPRINT='<fingerprint read on the router>'
OP_VAULT=<vault> yarn nx run unifi:probe          # read-only: switches, ports, free ports, link speeds, profiles
OP_VAULT=<vault> yarn nx run unifi:storage-plan   # read-only: what would change, what is held
OP_VAULT=<vault> UNIFI_STORAGE=apply yarn nx run unifi:storage-apply
OP_VAULT=<vault> yarn nx run unifi:storage-verify # read-only PASS/FAIL
```

Without `UNIFI_STORAGE=apply`, `storage-apply` only prints the plan and says `HELD`. A port step also needs `UNIFI_UNDO_FILE`, a file that must not exist yet: the apply saves each switch's overrides there before it writes, and refuses to write a port without it. `UNIFI_STORAGE=undo-port16` takes pve-node-2's port back off (see [Rollback](#rollback)), and `UNIFI_STORAGE=remove` takes the whole setup out.

Credentials come from the 1Password item `unifi` (`ip`, `username`, `password`), the same fields the other projects read. Use a local UniFi OS account with write rights on Network. `UNIFI_TLS_FINGERPRINT` is required, and `UNIFI_PORT` is optional (default 443).

### The fingerprint is required

The UDM serves a self-signed certificate, so the only check is its SHA-256 fingerprint. No storage or `ci-*` command logs in until `UNIFI_TLS_FINGERPRINT` is set and the router's certificate matches it. Without it, `probe` and `ci-probe` only show the fingerprint and send no login, and the other commands stop, the rollbacks included. A value that is not 64 hex characters is refused, not ignored.

Take the value from a source you already trust, not from a probe or a browser warning page: both see whatever answers on the router's address. Read it on the router, over SSH with a host key you trusted before (SSH is enabled under Control Plane, Console):

```bash
ssh root@<router> openssl x509 -noout -fingerprint -sha256 -in /data/unifi-core/config/unifi-core.crt
```

The path has not been checked against the live UDM. Compare the value with the one the probe shows, and set the variable only if the two match. A replaced certificate stops every command until you read the new value the same way and set it.

The reservation commands (`node-address-apply` and the cluster check) trust the certificate only by the SHA-256 fingerprint saved in 1Password, item `unifi`, field `tls-fingerprint`, copied from the certificate page of the controller itself; a fingerprint that the tool reads from the network is never a source. They refuse an empty or malformed field, and refuse a `UNIFI_TLS_FINGERPRINT` that differs from the saved one.

## Two phases, and the cables

**Phase 1, the network (needs no cable).** `storage-apply` creates the network and the profile. It does not touch any port.

**Phase 2, the ports (needs the cables in).** The ports are assigned and in use. For any later run of this phase, it needs the captain to have plugged the NAS NIC 2, the pve-next storage port and the pve-node-2 storage port into the three ports chosen for them: the NAS NIC 2 and pve-next ports on the USW Flex Mini, and the pve-node-2 port on the Main Switch. The apply refuses to run this phase until all of these hold:

1. `src/storage/ports.json` lists all three ends (see below). With an empty list the phase is skipped.
2. `STORAGE_LINKS_CABLED=confirmed` is set, by hand, after the cables are in. Any other value keeps the phase held.
3. The precheck passes for every listed port, printed as PASS or FAIL: the switch is adopted, the port exists, **the link is up**, the port is unused (profile `All`) or already `Storage access`, and, when `expectedMacs` is set, nothing else sits behind the port.

One FAIL changes no port at all. The three ports go in together.

```bash
# after plugging the cables in:
OP_VAULT=<vault> yarn nx run unifi:storage-plan  # read the port precheck first
OP_VAULT=<vault> UNIFI_STORAGE=apply STORAGE_LINKS_CABLED=confirmed yarn nx run unifi:storage-apply
```

### Choosing the ports

`ports.json` names all three ends from the output of `yarn nx run unifi:probe`, which lists every switch with its MAC, model, and for each port the link state, speed, media, profile and clients, and marks ports that are down and unused with `FREE`. Set `UNIFI_PROBE_SWITCH_MAC=<mac>` to print one switch only. The first two entries were picked on 2026-12-15 from the probe's output: the NAS's second port and the pve-next spare port, both on the same USW Flex Mini switch. The pve-node-2 entry is port 16 of the Main Switch. Its cable was left there by the captain's choice, after the probe showed its hardware address behind that port. The two 2026-12-15 ports were matched by the hardware address the controller reported behind them, not by their position in the list. The pve-node-2 port was matched by the hardware address behind it, and its plan is read before any write. A port must never be picked by a guess: a wrong one cuts off whatever uses it.

The USW Flex Mini is reported to support port-based VLANs only, so it was an open question whether it takes a custom port profile such as `Storage access`. The storage network setup showed that it does. After the setup assigned the profile to both storage ports, the two storage ends reached each other: `resource-k8s:storage-network/verify` passed its ping from the node to the NAS. Neither storage port's hardware address answered an ARP request sent on the main network, but the NAS's second port had answered the same request before the assignment. Since the cutover on 2026-12-17, every iSCSI volume of the cluster runs over VLAN 20 on these two ports. The setup kept no reading of the switch's own VLAN table, so this proof comes from what the ports did.

`storage-plan` and `storage-verify` read only what the controller stores, so they cannot show that the switch carries VLAN 20 on the port: both can print PASS while storage traffic stays on the main network. `storage-verify` also reads each switch's own report: its apply state, and whether its last apply succeeded where the switch sends that. The USW Flex Mini never sends that field, so only it may omit it; for it, a missing field is not a failed apply. Every other switch must send it as true. The Main Switch does not send the profile of each port in its port table, so for pve-node-2's port 16 the profile is checked from the controller only; the Flex Mini's ports are checked against its own table. A save on the controller is not proof that the switch has applied it. During the test on 2026-12-27, the first pings were sent before the Main Switch had applied the profile and were lost. That is the likely cause, not proven. A verify that passes right after an apply can be wrong for a minute or so: wait for the switch to report its apply, then verify again, and ping only after that. After any later port apply, such as the move to the 10G switch, two results must both hold again: the two storage ends reach each other, and neither storage port's hardware address answers from a machine on the main network. Check the second with the two `arping` runs in [the storage runbook](../../infrastructure/base/truenas-csi/README.md#checking-the-storage-addresses-are-separate): an ARP request sent out of a main-network interface, which lists every hardware address that answers. The ARP table of a main-network machine cannot show this, because that machine sends traffic for the storage addresses to its router. A ping between the two storage addresses alone does not prove the separation, since on the USW Flex Mini both ends are untagged on one switch. The pve-node-2 end is not on that switch: its port 16 is on the Main Switch, and its storage traffic crosses the links Main Switch to office desk switch, office desk switch to Game Room Media Cabinet switch, and Game Room Media Cabinet switch to the USW Flex Mini. Those links should carry VLAN 20 tagged, because their profiles are All. That reading comes from the controller's settings and is not proven on traffic, and changing any of those three link profiles cuts the path to the NAS for pve-node-2. Do not change them.

After the pve-node-2 port (port 16 of the Main Switch) is assigned, the path is proven before k8s-main relies on it, and `storage-verify` alone is not enough:

1. **The storage addresses reach each other over the path, before the move**: a temporary spare address from the storage /29 on pve-node-2's `vmbr1`, pinged to the NAS's storage address, then removed. This proves VLAN 20 across the three links and port 16 before k8s-main depends on them. It is removed afterwards, with its check recorded. The final reach check with `resource-k8s:storage-network/verify` runs once k8s-main is on pve-node-2.
2. **The new port's hardware address does not answer from the main network**: run 2 of the ARP check above, with the hardware address of pve-node-2's second network port added to the list. Any answer from the main network means the port is not isolated.

```json
{
  "ports": [
    { "role": "nas-nic2", "switchMac": "78:45:58:47:1e:3f", "port": 2, "expectedMacs": ["..."] },
    { "role": "pve-spare", "switchMac": "78:45:58:47:1e:3f", "port": 4 },
    { "role": "pve-node-2-spare", "switchMac": "68:d7:9a:5c:52:2f", "port": 16 }
  ]
}
```

(The file holds the real MACs; the `expectedMacs` value is elided here.)

- Every role must appear, once each. A storage link has three ends: the NAS, the pve-next spare port and the pve-node-2 spare port.
- The ends may be on different switches, so the switch is given per entry, by MAC.
- Moving to the 10G switch is editing this file (new `switchMac` and `port`), cabling, and running the plan and apply again. The old assignment is taken off with `UNIFI_STORAGE=undo-port16` (for pve-node-2's port) or in the UI. Never use `UNIFI_STORAGE=remove` on a live setup: it strips Storage access from every port, including the Flex Mini ports 2 and 4 that carry the cluster's iSCSI.
- `expectedMacs` (optional) lists the MACs allowed behind a port. `storage-verify` then also checks that they are seen, and that no other client is on the `Storage` network. The NAS NIC 2 port has one. The pve-next and pve-node-2 ports have none: their host address is seen only while the host transmits on that port, so listing it could fail a healthy link (inferred, not tested). The check that no other host is on the `Storage` network runs only when every listed port has `expectedMacs`; otherwise the storage address of the cluster node would count as a stranger. Adding `expectedMacs` publishes the hardware address, because this repository is public.

## What `verify` checks

PASS or FAIL for: the network exists, is `vlan-only` on VLAN 20, is enabled and has no gateway subnet; the profile exists with the right native network and tagged VLANs blocked; for each listed port, it has the profile and the link is up. It prints the link speed of each port (`INFO - ... link speed 1000 Mbit/s`). Read that line, do not assume it: today everything is on a 1G switch, so a port reads 1000 until the 10G switch is in.

## Rollback

To take pve-node-2's port back off, whether to undo the port step before k8s-main depends on it or because the VLAN 20 test failed:

```bash
OP_VAULT=<vault> UNIFI_STORAGE=undo-port16 yarn nx run unifi:storage-apply
```

It reads the Main Switch fresh, drops only pve-node-2's override (the port had none before the apply), sends the switch's remaining overrides back unchanged, and reads the list back once. Sending the list re-provisions the whole Main Switch, so the router, DNS and other networks on it may drop for a moment. The Flex Mini is never written, and no switch-to-switch port changes. A read back that differs is reported and not retried.

pve-node-2's port 16 stays on `Storage access` after the storage test that ran on 2026-12-27 (no undo ran, and `src/storage/ports.json` lists it as the pve-node-2 end). A later plan treats it as already in place; it is changed only by a deliberate undo or a move. `UNIFI_STORAGE=remove` is never an undo for this change. It puts every port that has the `Storage access` profile back on `All`, so it also takes Flex Mini ports 2 and 4 (the NAS and pve-next) off the storage network and cuts the cluster's live iSCSI. Use it only when the whole setup is being removed.

```bash
OP_VAULT=<vault> UNIFI_STORAGE=remove yarn nx run unifi:storage-apply
```

`storage-apply` records each network and profile it creates as an empty file named by its id, under `~/.local/state/home-ops/unifi-storage-made/`, on the computer it runs on. The records are kept apart by the certificate fingerprint of the router and by site, so a router restored or copied from another one does not take over its record. The record is kept there because the controller silently drops a field made up to mark an object. `remove` changes nothing, and says why, when the `Storage` network or the `Storage access` profile is there and that folder does not record it. That is so for one made before the tool kept the record, by hand, or by a run on another computer; the setup already in place is one of these. It is also so after the router is replaced or gets a new certificate, even though the objects are the same.

When the computer that ran the apply still has its record, run `remove` there. Without a record, delete by hand in the UniFi UI, and only once you know the two objects are this project's and the cluster no longer uses the storage network (its iSCSI has moved off it): take `Storage access` off every port, delete the profile, then delete the network.

It puts every port that has the `Storage access` profile back on `All` (an override that only carried the profile is dropped), deletes the profile, and deletes the network unless something else still uses it. On a controller with no profile named `All`, which the 2026-12-15 probe found, the profile is removed from the port's override instead, and the port keeps its other settings. It reports what it kept. Unplugging a cable needs nothing in UniFi.

## How it works, and what is not proven

- It uses `packages/unifi-client`: a typed client over the controller's `/proxy/network/api/s/default` API with the local login session. No shell command is built, no cookie file is written and the password is not kept after login.
- Ubiquiti's official Integration API for 11.1.61 can create a network (management `UNMANAGED`, which is what `vlan-only` is) but cannot write switch port profiles or port overrides, so one session covers both here.
- `port_overrides` is replaced as a whole list by the controller. Each switch is read again right before it is written, only the entries of the listed ports change, and every other entry is sent back as it was.
- Writes are refused on a Network application version other than `11.x`. **Proven against the live UDM by the storage network setup:** the controller accepted the created `vlan-only` network, the port profile and the `port_overrides` write. Before it assigned the ports, the apply's own check read the network back as `vlan-only` on VLAN 20. The ports then joined that network, so the profile's native network (`native_networkconf_id`) and the `port_overrides` entry (`port_idx`, `portconf_id`) took effect. **Not proven:** that the profile keeps tagged VLANs off those ports (`forward: native`, `tagged_vlan_mgmt: block_all`), because no check sends a tagged frame. The tests use an in-memory controller. Run `plan` first, read what it would create, and run `verify` after `apply`. If a field is rejected the controller's message is printed and nothing else is changed.

## CI network

A routed VLAN for the two CI VMs on the Proxmox node `pve-node-2`: the Linux CI runner cluster ([resources/k8s-ci](../../resources/k8s-ci/README.md)) and the Windows CI machine ([resources/windows-ci](../../resources/windows-ci/README.md)). The router does not filter between the two, because they are on one network; a [filter on the Proxmox node](../../resources/windows-ci/README.md#the-node-filter) does. The VLAN has its own gateway, its own zone and firewall policies. Jobs from a public repository run there, so nothing at home is reachable from it, but it reaches the internet on any port. The code is in `src/ci`, the commands are `ci-probe`, `ci-plan`, `ci-apply` and `ci-verify`. Its firewall helpers live in `src/ci/firewall.ts`, and it shares no policy code with another network.

| Object                      | Setting                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| Network `CI`                | VLAN 50, gateway on the UDM, no DHCP (the VMs have static addresses), IPv6 off                        |
| Firewall zone `CI`          | Holds only that network                                                                               |
| Policies `CI network - ...` | See below, in this order                                                                              |
| Switch port                 | None of its own: the VMs' NICs are tagged on the node's bridge, so the node's port must pass the VLAN |

The subnet is in `src/ci/settings.ts`. The VMs use public DNS resolvers, so nothing on the router is open to CI: no DNS, DHCP or management.

The policies, in the order the firewall evaluates them:

1. SSH (TCP 22) in from the MacBook Pro and firstmate (`CI_MACBOOK_IPS`).
2. The Kubernetes API (TCP 6443) in from the same two.
3. The metric ports (`CI_METRIC_PORTS`: TCP 9100 for the node exporter and 30080 for the runner listener) in from the cluster node (`k8s/ip`).
4. Block every private range towards the External zone, before the one allow out.
5. Block the storage network.
6. Allow CI to the External zone on any port and protocol. It asks for no return rule, which the router is reported to refuse towards External: replies come back through the router's own rule for established connections, and the blocks into CI match new connections only.
7. Block from CI to every other zone by name (Internal, Gateway, VPN and any later one), for IPv4 and IPv6. The block to Internal covers new connections only (`NEW` and `INVALID`), so replies to the MacBook Pro and the cluster node pass.
8. Block new connections from every zone into CI by name.

A zone added later gets its two blocks the next time `ci-apply` runs, and `ci-verify` fails until then.

### Run order

Once [`set-up-firstmate-keys`](../../scripts/bin/home-ops-jobs.md#firstmates-own-keys) has run, the rules also admit firstmate: give `CI_MACBOOK_IPS` both addresses, separated by a comma (the MacBook Pro's, then `firstmate-vm/ip`), or `ci-apply` takes firstmate out again.

Run these from the MacBook Pro whose address is in `CI_MACBOOK_IPS`, the first where it holds two. Reserve that address on the router first: the SSH and API allows match it exactly. Run the lines one at a time, in the home-ops checkout, and stop at the first one that fails.

Set `CI_MACBOOK_IPS` to the address you reserved on the router for this Mac and, once `set-up-firstmate-keys` has run, `firstmate-vm/ip` after it with a comma. `networksetup -listallhardwareports` lists the Mac's devices and `ipconfig getifaddr <device>` prints a device's address. If none shows the reserved address, stop here. Do not take it from the default route: with Tailscale up that is a tunnel with no address. A wrong address opens SSH and the Kubernetes API to that address instead, and `ci-verify` run with the same value still passes.

```bash
yarn install --immutable               # after cloning, and again after a pull that changes dependencies
export OP_VAULT='<vault>'
export CI_MACBOOK_IPS='<MacBook Pro address>,<firstmate-vm/ip>'  # the MacBook Pro's alone before set-up-firstmate-keys has run
yarn nx run unifi:ci-probe             # first run: shows the router's fingerprint, sends no login
export UNIFI_TLS_FINGERPRINT='<fingerprint read on the router>'
yarn nx run unifi:ci-probe             # read-only: the field names, whether the VLAN is free, the node's port
yarn nx run unifi:ci-plan              # read-only: what would change
UNIFI_CI=apply yarn nx run unifi:ci-apply
yarn nx run unifi:ci-verify            # read-only PASS/FAIL
```

Without `UNIFI_CI=apply`, `ci-apply` prints the plan and says `HELD`. Credentials, `UNIFI_PORT` and [`UNIFI_TLS_FINGERPRINT`](#the-fingerprint-is-required) are as for storage.

### The node's switch port

`ci-probe`, `ci-plan`, `ci-apply` and `ci-verify` find the port behind `pve-node-2` in the controller's client list (by `pve-node-2/host` or `pve-node-2/hostname`) and judge it from what the switch reports, its profile and its own settings. Set `CI_NODE_PORT='<switch mac>/<port>'` to name the port instead. Only that one port is read: uplinks between switches are not checked.

- `PASS`: a setting says the port carries the tagged VLAN.
- `FAIL` with a reason such as a disabled or access-only port: it would drop the VLAN. `ci-probe` and `ci-plan` exit non-zero and `ci-apply` writes nothing.
- `FAIL` with `cannot be told` or `not checked` (node not listed, switch not adopted, nothing reported): `ci-apply` still builds the network, but the run and `ci-verify` do not pass until the port can be read.

### How apply writes

A new network is created switched off, and a run that writes a missing or changed block, or finds the network off, needs no device on it and switches it off first. Every allow is written disabled and checked to be stored that way. When the network, its zone, each rule, the order and the absence of other allows read back as planned, the network is switched on and the allows are enabled one at a time, each read back. Apply reads the controller again before it writes and judges that read, not the printed plan. Repairing only an allow leaves the network on, with the VM attached. A VLAN or subnet another network uses, a network or zone named `CI` that is not ours, and a policy under our prefix that is not exactly ours all stop the run.

A failure while the policies are written, including a zone added meanwhile, tries to switch every allow off, and the network too if this run had switched it off. The `STOP` line says what read back off, what may still be on and what could not be read; check anything not confirmed in the UniFi console. A rule under the prefix that is not exactly one this made, or is listed twice, is left as it is and named in the reason, so check it there too. A node port that cannot be read undoes nothing: the network stays on with its rules, and the run does not pass.

### Rollback

```bash
UNIFI_CI=remove yarn nx run unifi:ci-apply
```

Stop the VM first: it refuses while a device is on the network. It needs the fingerprint too. It switches the network off and reads that back before deleting anything, then deletes the allows, the blocks, the network and the zone. A network it cannot confirm off keeps every policy. It keeps what it cannot tell is ours, and keeps the zone while someone else's policy refers to it. If the zone is not deleted after the network was, the run says `INCOMPLETE` and keeps saying so. If that empty `CI` zone is the one apply made, delete it in the UniFi console. The run says the same of an empty `CI` zone someone else made, so leave one you did not expect.

### What is not proven

The router refuses a match on listed addresses that does not name its `matching_target_type`, so both ends name it. It accepted the writes that create the gateway network without DHCP, switched off, and its zone. That it refuses a return rule towards External or Gateway is taken from public UniFi clients, not seen on this router.

Not proven against a live UDM: that the router takes the rest of each policy as written, that its own External rule lets the replies to CI back, the address match and comma separated port list on the allows, that the zone reads back holding the network, which port settings the switch reports, that a return rule the controller does not mark as its own is named `<allow> (Return)`, and that its return rules leave the blocks in the planned order. The tests use an in-memory controller. `ci-verify` reads what the controller stores, so that the router refuses CI is only shown by a probe from a runner pod once the cluster is up.

## Node addresses

The Proxmox VE cluster of `pve-next` and its second node records each node's address when it is created,
and does not follow a new DHCP lease. Each node keeps DHCP, so the router must hold the address in the node's
1Password item for the node's MAC.

```bash
# Reads and prints the plan; writes only with UNIFI_NODE_ADDRESS=apply. The pin is required: see "The fingerprint is required" above.
UNIFI_NODE_ADDRESS=apply OP_VAULT=home-ops yarn nx run unifi:node-address-apply
```

It reads the addresses from the `pve-next` item (`host`) and from `PVE_NODE`'s item (default `pve-node-2`: `hostname`, `host`)
and nothing about them is written in this repository. For each node it finds the one client the controller knows by the node's
name (the controller's name or the host name the node sent to DHCP), so the node must have been on the network once. It refuses,
and writes nothing, when an address is not a canonical dotted IPv4 address (a zero-padded octet such as `192.0.2.06` is refused) or both nodes have the same one, when no client or several have that name, when the address is outside every network of the controller,
or when another client holds it or is using it now. It writes `use_fixedip`, `fixed_ip` and `network_id` of that client only,
on Network 11.x only, then reads the reservations back. Run it before `yarn nx run pve:cluster-check`, which reads the same
reservations (read-only) and compares each MAC with the node's bridge.

Rollback: in the controller, clear "Fixed IP address" on the client. The node keeps its lease until it expires.

## Where this fits

The storage network plan has four parts: this project (VLAN and ports), `apps/truenas` (NIC 2 address, portal and target limits), `apps/pve` and `resources/k8s` (the `vmbr1` bridge, the second vNIC and the guest network), and `infrastructure/base/truenas-csi` (the portal switch and the workload cutover). Every step that needs a cable in a port is gated on `STORAGE_LINKS_CABLED=confirmed` in every project; the storage network's cables are in and in use.

Tests: `yarn nx run unifi:test` and `yarn nx run unifi-client:test`. They need no controller.
