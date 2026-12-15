# UniFi storage VLAN

Creates the storage VLAN on the UDM and puts the two ports of the storage link into it. The storage link is the 10G NAS NIC 2 and the spare pve-next port, which carry iSCSI between TrueNAS and the `k8s-main` VM so that nothing else shares that network. The whole design is in [the storage network plan](#where-this-fits); this project is only the UniFi part.

It runs on the captain's machine with his own UniFi login. No agent runs it.

## What it manages

| Object                                      | Setting                                                                           |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| Network `Storage`                           | VLAN 20, purpose `vlan-only`: layer 2 only, no gateway, no DHCP, no firewall zone |
| Port profile `Storage access`               | `Storage` as the native network, tagged VLANs blocked, no isolation               |
| Port assignments (`src/storage/ports.json`) | The profile on the NAS NIC 2 port and the pve-next storage port                   |

The addresses (`192.168.20.0/29`, NAS `.1`, k8s-main `.2`) live on the hosts. UniFi only carries the VLAN. Nothing here touches the Default network, the Guests network, the firewall or any port that is not listed.

Everything is found by name or by switch MAC, never by position. Names that are not ours are never changed: a network called `Storage` that is not `vlan-only` on VLAN 20, or another network on VLAN 20, stops the run.

## Run order

```bash
OP_VAULT=<vault> nx run unifi:probe          # read-only: switches, ports, free ports, link speeds, profiles
OP_VAULT=<vault> nx run unifi:storage-plan   # read-only: what would change, what is held
OP_VAULT=<vault> UNIFI_STORAGE=apply nx run unifi:storage-apply
OP_VAULT=<vault> nx run unifi:storage-verify # read-only PASS/FAIL
```

Without `UNIFI_STORAGE=apply`, `storage-apply` only prints the plan and says `HELD`. `UNIFI_STORAGE=remove` takes the setup out again (see [Rollback](#rollback)).

Credentials come from the 1Password item `unifi` (`ip`, `username`, `password`), the same fields the other projects read. Use a local UniFi OS account with write rights on Network. Two optional variables: `UNIFI_PORT` (default 443) and `UNIFI_TLS_FINGERPRINT`.

### Pin the certificate

The UDM serves a self-signed certificate. Without a pin the connection is accepted as it is, and each run logs a warning. `nx run unifi:probe` prints the certificate's SHA-256 fingerprint; export it as `UNIFI_TLS_FINGERPRINT` and a changed certificate stops the run. A pin that is not 64 hex characters is rejected at start-up, not ignored.

## Two phases, and the cables

**Phase 1, the network (needs no cable).** `storage-apply` creates the network and the profile. It does not touch any port.

**Phase 2, the ports (needs the cables in).** This is paused until the captain has plugged the NAS NIC 2 and the pve-next storage port into the two ports chosen for them. The apply refuses to run this phase until all of these hold:

1. `src/storage/ports.json` lists both ends (see below). With an empty list the phase is skipped.
2. `STORAGE_LINKS_CABLED=confirmed` is set, by hand, after the cables are in. Any other value keeps the phase held.
3. The precheck passes for every listed port, printed as PASS or FAIL: the switch is adopted, the port exists, **the link is up**, the port is unused (profile `All`) or already `Storage access`, and, when `expectedMacs` is set, nothing else sits behind the port.

One FAIL changes no port at all. The two ports go in together.

```bash
# after plugging the cables in:
OP_VAULT=<vault> nx run unifi:storage-plan    # read the port precheck first
OP_VAULT=<vault> UNIFI_STORAGE=apply STORAGE_LINKS_CABLED=confirmed nx run unifi:storage-apply
```

### Choosing the ports

`ports.json` names both ends from the output of `nx run unifi:probe`, which lists every switch with its MAC, model, and for each port the link state, speed, media, profile and clients, and marks ports that are down and unused with `FREE`. Set `UNIFI_PROBE_SWITCH_MAC=<mac>` to print one switch only. The entries were picked on 2026-12-15 from the probe's output: the NAS's second port and the pve-next spare port, both on the same USW Flex Mini switch. Each port was matched by the hardware address the controller reported behind it, not by its position in the list. A port must never be picked by a guess: a wrong one cuts off whatever uses it.

The USW Flex Mini is reported to support port-based VLANs only, and whether it takes a custom port profile such as `Storage access` is not confirmed. The captain chose to keep the profile and try it on this switch, with no further change. `storage-plan` and `storage-verify` read only what the controller stores, so they cannot show that the switch carries VLAN 20 on the port: both can print PASS while storage traffic stays on the main network. After the apply, two results must both hold: the two storage ends reach each other, and neither storage port's hardware address answers from a machine on the main network. Check the second with the two `arping` runs in [the storage runbook](../../infrastructure/base/truenas-csi/README.md#checking-the-storage-addresses-are-separate): an ARP request sent out of a main-network interface, which lists every hardware address that answers. The ARP table of a main-network machine cannot show this, because that machine sends traffic for the storage addresses to its router. A ping between the two storage addresses alone does not prove the separation, since both ends are untagged on one switch.

```json
{
  "ports": [
    { "role": "nas-nic2", "switchMac": "ac:8b:a9:00:00:01", "port": 6 },
    { "role": "pve-spare", "switchMac": "ac:8b:a9:00:00:01", "port": 7 }
  ]
}
```

- Both roles must appear, once each. A storage link has two ends.
- The two ends may be on different switches, so the switch is given per entry, by MAC.
- Moving to the 10G switch is editing this file (new `switchMac` and `port`), cabling, and running the plan and apply again. The old assignment is taken off with `UNIFI_STORAGE=remove` or in the UI.
- `expectedMacs` (optional) lists the MACs allowed behind a port. `storage-verify` then also checks that they are seen, and that no other client is on the `Storage` network. The NAS NIC 2 port has one. The pve-next port has none: its host address is seen only while the host transmits on that port, so listing it could fail a healthy link (inferred, not tested). The check that no other host is on the `Storage` network runs only when every listed port has `expectedMacs`; otherwise the storage address of the cluster node would count as a stranger. Adding `expectedMacs` publishes the hardware address, because this repository is public.

## What `verify` checks

PASS or FAIL for: the network exists, is `vlan-only` on VLAN 20, is enabled and has no gateway subnet; the profile exists with the right native network and tagged VLANs blocked; for each listed port, it has the profile and the link is up. It prints the link speed of each port (`INFO - ... link speed 1000 Mbit/s`). Read that line, do not assume it: today everything is on a 1G switch, so a port reads 1000 until the 10G switch is in.

## Rollback

```bash
OP_VAULT=<vault> UNIFI_STORAGE=remove nx run unifi:storage-apply
```

It puts every port that has the `Storage access` profile back on `All` (an override that only carried the profile is dropped), deletes the profile, and deletes the network unless something else still uses it. On a controller with no profile named `All`, which the 2026-12-15 probe found, the profile is removed from the port's override instead, and the port keeps its other settings. It reports what it kept. Unplugging a cable needs nothing in UniFi.

## How it works, and what is not proven

- It uses `packages/unifi-client`: a typed client over the controller's `/proxy/network/api/s/default` API with the local login session. No shell command is built, no cookie file is written and the password is not kept after login.
- Ubiquiti's official Integration API for 11.1.61 can create a network (management `UNMANAGED`, which is what `vlan-only` is) but cannot write switch port profiles or port overrides, so one session covers both here.
- `port_overrides` is replaced as a whole list by the controller. Each switch is read again right before it is written, only the entries of the listed ports change, and every other entry is sent back as it was.
- Writes are refused on a Network application version other than `11.x`. **Not proven against a live UDM:** the exact field names of a created `vlan-only` network and of a port profile, and the `port_overrides` shape. The tests use an in-memory controller. Run `plan` first, read what it would create, and run `verify` after `apply`. If a field is rejected the controller's message is printed and nothing else is changed.

## Where this fits

The storage network plan has four parts: this project (VLAN and ports), `apps/truenas` (NIC 2 address, portal and target limits), `apps/pve` and `resources/k8s` (the `vmbr1` bridge, the second vNIC and the guest network), and `infrastructure/base/truenas-csi` (the portal switch and the workload cutover). Everything that needs a cable in a port is paused until `STORAGE_LINKS_CABLED=confirmed`, in every project.

Tests: `nx run unifi:test` and `nx run unifi-client:test`. They need no controller.
