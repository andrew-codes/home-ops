# UniFi storage VLAN, runner network, CI network and node addresses

Creates the storage VLAN on the UDM and puts the two ports of the storage link into it. The storage link is the 10G NAS NIC 2 and the spare pve-next port, which carry iSCSI between TrueNAS and the `k8s-main` VM so that nothing else shares that network. The whole design is in [the storage network plan](#where-this-fits); this project is only the UniFi part.

It also builds the [runner network](#runner-network) for the Mac that runs CI and the captain's own macOS tests, and the [CI network](#ci-network) for the two CI VMs.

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

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```bash
OP_VAULT=<vault> yarn nx run unifi:probe          # read-only: switches, ports, free ports, link speeds, profiles
OP_VAULT=<vault> yarn nx run unifi:storage-plan   # read-only: what would change, what is held
OP_VAULT=<vault> UNIFI_STORAGE=apply yarn nx run unifi:storage-apply
OP_VAULT=<vault> yarn nx run unifi:storage-verify # read-only PASS/FAIL
```

Without `UNIFI_STORAGE=apply`, `storage-apply` only prints the plan and says `HELD`. `UNIFI_STORAGE=remove` takes the setup out again (see [Rollback](#rollback)).

Credentials come from the 1Password item `unifi` (`ip`, `username`, `password`), the same fields the other projects read. Use a local UniFi OS account with write rights on Network. Two optional variables: `UNIFI_PORT` (default 443) and `UNIFI_TLS_FINGERPRINT`.

### Pin the certificate

The UDM serves a self-signed certificate. The reservation commands (`node-address-apply` and the cluster check) trust it only by the SHA-256 fingerprint saved in 1Password, item `unifi`, field `tls-fingerprint`, copied from the certificate page of the controller itself; a fingerprint that the tool reads from the network is never a source. They refuse an empty or malformed field, and refuse a `UNIFI_TLS_FINGERPRINT` that differs from the saved one. The storage and runner commands accept `UNIFI_TLS_FINGERPRINT` alone: without it the connection is accepted as it is and each run logs a warning. Read the certificate's fingerprint without logging in, with `openssl s_client -connect <controller>:443 </dev/null | openssl x509 -noout -fingerprint -sha256`, and compare it with the certificate page of the controller itself before you save or export it: a changed certificate then stops the run. `yarn nx run unifi:probe` logs in with the controller's credentials, so run it only with the pin already set; it does not find the first pin. A pin that is not 64 hex characters is rejected at start-up, not ignored.

## Two phases, and the cables

**Phase 1, the network (needs no cable).** `storage-apply` creates the network and the profile. It does not touch any port.

**Phase 2, the ports (needs the cables in).** The ports are assigned and in use. For any later run of this phase, it needs the captain to have plugged the NAS NIC 2 and the pve-next storage port into the two ports chosen for them. The apply refuses to run this phase until all of these hold:

1. `src/storage/ports.json` lists both ends (see below). With an empty list the phase is skipped.
2. `STORAGE_LINKS_CABLED=confirmed` is set, by hand, after the cables are in. Any other value keeps the phase held.
3. The precheck passes for every listed port, printed as PASS or FAIL: the switch is adopted, the port exists, **the link is up**, the port is unused (profile `All`) or already `Storage access`, and, when `expectedMacs` is set, nothing else sits behind the port.

One FAIL changes no port at all. The two ports go in together.

```bash
# after plugging the cables in:
OP_VAULT=<vault> yarn nx run unifi:storage-plan  # read the port precheck first
OP_VAULT=<vault> UNIFI_STORAGE=apply STORAGE_LINKS_CABLED=confirmed yarn nx run unifi:storage-apply
```

### Choosing the ports

`ports.json` names both ends from the output of `yarn nx run unifi:probe`, which lists every switch with its MAC, model, and for each port the link state, speed, media, profile and clients, and marks ports that are down and unused with `FREE`. Set `UNIFI_PROBE_SWITCH_MAC=<mac>` to print one switch only. The entries were picked on 2026-12-15 from the probe's output: the NAS's second port and the pve-next spare port, both on the same USW Flex Mini switch. Each port was matched by the hardware address the controller reported behind it, not by its position in the list. A port must never be picked by a guess: a wrong one cuts off whatever uses it.

The USW Flex Mini is reported to support port-based VLANs only, so it was an open question whether it takes a custom port profile such as `Storage access`. The storage network setup showed that it does. After the setup assigned the profile to both storage ports, the two storage ends reached each other: `resource-k8s:storage-network/verify` passed its ping from the node to the NAS. Neither storage port's hardware address answered an ARP request sent on the main network, but the NAS's second port had answered the same request before the assignment. Since the cutover on 2026-12-17, every iSCSI volume of the cluster runs over VLAN 20 on these two ports. The setup kept no reading of the switch's own VLAN table, so this proof comes from what the ports did.

`storage-plan` and `storage-verify` read only what the controller stores, so they cannot show that the switch carries VLAN 20 on the port: both can print PASS while storage traffic stays on the main network. After any later port apply, such as the move to the 10G switch, two results must both hold again: the two storage ends reach each other, and neither storage port's hardware address answers from a machine on the main network. Check the second with the two `arping` runs in [the storage runbook](../../infrastructure/base/truenas-csi/README.md#checking-the-storage-addresses-are-separate): an ARP request sent out of a main-network interface, which lists every hardware address that answers. The ARP table of a main-network machine cannot show this, because that machine sends traffic for the storage addresses to its router. A ping between the two storage addresses alone does not prove the separation, since both ends are untagged on one switch.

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
OP_VAULT=<vault> UNIFI_STORAGE=remove yarn nx run unifi:storage-apply
```

It puts every port that has the `Storage access` profile back on `All` (an override that only carried the profile is dropped), deletes the profile, and deletes the network unless something else still uses it. On a controller with no profile named `All`, which the 2026-12-15 probe found, the profile is removed from the port's override instead, and the port keeps its other settings. It reports what it kept. Unplugging a cable needs nothing in UniFi.

## How it works, and what is not proven

- It uses `packages/unifi-client`: a typed client over the controller's `/proxy/network/api/s/default` API with the local login session. No shell command is built, no cookie file is written and the password is not kept after login.
- Ubiquiti's official Integration API for 11.1.61 can create a network (management `UNMANAGED`, which is what `vlan-only` is) but cannot write switch port profiles or port overrides, so one session covers both here.
- `port_overrides` is replaced as a whole list by the controller. Each switch is read again right before it is written, only the entries of the listed ports change, and every other entry is sent back as it was.
- Writes are refused on a Network application version other than `11.x`. **Proven against the live UDM by the storage network setup:** the controller accepted the created `vlan-only` network, the port profile and the `port_overrides` write. Before it assigned the ports, the apply's own check read the network back as `vlan-only` on VLAN 20. The ports then joined that network, so the profile's native network (`native_networkconf_id`) and the `port_overrides` entry (`port_idx`, `portconf_id`) took effect. **Not proven:** that the profile keeps tagged VLANs off those ports (`forward: native`, `tagged_vlan_mgmt: block_all`), because no check sends a tagged frame. The tests use an in-memory controller. Run `plan` first, read what it would create, and run `verify` after `apply`. If a field is rejected the controller's message is printed and nothing else is changed.

## Runner network

A routed VLAN for the Mac runner, with its own gateway and DHCP, its own zone in the zone-based firewall, a port profile for the Mac's switch port and firewall policies. Jobs from a public repository run on that Mac, so it must reach nothing at home. The code is in `src/runner`, the commands are `runner-probe`, `runner-plan`, `runner-apply` and `runner-verify`. It is separate from the storage commands above and shares nothing with them but the login and the client.

| Object                          | Setting                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| Network `Runners`               | VLAN 40, `192.168.40.1/24`, DHCP `.100` to `.199`, gateway on the UDM, IPv6 off                  |
| Firewall zone `Runners`         | Holds only that network                                                                          |
| Port profile `Runner access`    | `Runners` as the native network, tagged VLANs blocked, no isolation                              |
| Port (`src/runner/ports.json`)  | The profile on the Mac's switch port. Empty until the captain has picked the port with the probe |
| Policies `Runner network - ...` | See below, in this order                                                                         |

The policies, in the order the firewall evaluates them:

1. SSH in (TCP 22 to the runner network) from the cluster node (`k8s/ip`), from firstmate (`firstmate-vm/ip`) and, because the plan's answer for the Mac is own-shared, from the captain's own computers (`RUNNER_CAPTAIN_IPS`, comma separated, required). One policy for each source. Each asks the router for a return rule, which lets the Mac's replies back.
2. DNS (TCP and UDP 53) to the gateway's own address only (`192.168.40.1`). Nothing else in the Gateway zone is reachable. This rule and rule 4 ask for no return rule, which the router is reported to refuse towards Gateway and External: replies come back through the router's own rules for established connections, and the blocks of rule 6 match new connections only.
3. Block every private range (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `169.254/16`) towards the External zone, before the one allow, so a name that resolves to a private address is not reachable.
4. HTTPS (TCP 443) to the names in `ALLOWED_DOMAINS` (`src/runner/settings.ts`): GitHub, its container registry, the package sources and two Apple names (`apple.com`, `cdn-apple.com`) meant for macOS updates. Whether those two names are enough for updates is not proven until the update row under [After the apply](#after-the-apply-what-is-observed-and-by-whom) has passed. By name, not by address.
5. Block to every other zone (Internal, External, Gateway, VPN and any later one, bar the zone that holds the [CI network](#ci-network), which the CI network's own policies block both ways), one policy each, for IPv4 and IPv6 alike, so the LAN, the NAS, Home Assistant, the Kubernetes API and the Proxmox API are out. The block to Internal covers new connections only (`NEW` and `INVALID`), so replies to SSH pass. A zone added later gets its block the next time the plan runs.
6. Block every new connection (states `NEW` and `INVALID`) from every other zone into the runner network, with the same exception for the CI network's zone, one policy each, after the SSH allows of rule 1. Replies to what the Mac started are not new connections and pass. So SSH from the three listed sources is the only way in, and the verify below checks that no other policy allows a new connection.

The router also lists rules of its own: defaults for every pair of zones, and a return rule for each SSH allow. Ubiquiti documents that it evaluates custom rules before its own, so the blocks above win. The code never changes or deletes the router's own rules, and does not take them for someone else's. It knows them by the router's `predefined` mark, or as a reply-only rule named `<allow> (Return)`.

The addresses of the cluster node, firstmate and the captain's computers come from 1Password and the environment, not from this repository.

### Run order

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

Run the lines one at a time, in the home-ops checkout. The order is the same whether or not the [CI network](#ci-network) is already on the router.

```bash
yarn install --immutable               # after cloning, and again after a pull that changes dependencies
export OP_VAULT='<vault>'
export RUNNER_CAPTAIN_IPS='<ip>,<ip>'
yarn nx run unifi:runner-probe         # 1. read-only: the firewall's own field names and what is missing
yarn nx run unifi:runner-plan          # 2. read-only: what would change
UNIFI_RUNNER=apply yarn nx run unifi:runner-apply                               # 3. with the Mac unplugged
UNIFI_CI=apply yarn nx run unifi:ci-apply                                       # 4. only if step 3 asks for it
RUNNER_MAC_CABLED=confirmed UNIFI_RUNNER=apply yarn nx run unifi:runner-apply   # 5. with the Mac plugged in
RUNNER_MAC_SSH='<user>@<mac address on the runner network>' yarn nx run unifi:runner-verify   # 6. read-only PASS/FAIL
```

1. Fill `src/runner/ports.json` after the probe. The probe and the rollback need no `RUNNER_CAPTAIN_IPS`.
2. If the plan shows a `FAIL`, stop.
3. The network, zone, profile and policies need no cable and go in first. If this ends on `Done.`, skip step 4. If the CI network is already on the router, the run writes everything and then fails on these two lines, with no other `FAIL`:

   ```text
   FAIL: the CI network blocks "Runners" both ways (run yarn nx run unifi:ci-apply if not)
   REFUSED: the isolation is not confirmed, so no port was changed.
   ```

   That is expected. The CI network's policies hold the blocks between the two networks, and `ci-apply` can write them only after the `Runners` zone exists. If anything else fails, stop.

4. Shut the CI VM down first if it is on: `ci-apply` adds blocks here, and it refuses to do that while a device is on the CI network. Set `CI_MACBOOK_IPS` and `UNIFI_TLS_FINGERPRINT` as in the [CI network's run order](#run-order-2), with the address the CI network already uses. Another address rewrites its SSH and API allows. If an earlier `ci-apply` stopped part way, this run also writes the rest of the CI network and switches it on; `ci-plan` shows that first. Start the VM again once the run ends on `Done.`.
5. Plug the Mac into the port in `ports.json` first. The run changes no policy, assigns the port and ends on `Done.`. Running it again changes nothing.
6. `RUNNER_MAC_SSH` must name the Mac by the address it has on the runner network, not by a name, so verify tests from the right machine. Find that address in the UniFi client list: it is an IP address from `192.168.40.100` to `.199`, not the hardware address. If you ran step 4, run `yarn nx run unifi:ci-verify` too.

If the CI network is added after the runner network, its own `ci-apply` writes the blocks between the two and nothing here has to run again.

Pass `UNIFI_PORT` and `UNIFI_TLS_FINGERPRINT` as for storage.

### The names are checked before any write

The firewall's field names are not documented for this session API. `runner-probe` prints the zone, policy, network and port profile fields the controller uses and the `matching_target` values it has seen. `runner-plan` and `runner-apply` then refuse to go on unless the objects the controller already holds carry the keys the preflight lists (the policy keys, the network keys, the zone keys and the port profile keys, as the plan lists them; it is not every key apply writes). Some keys only exist on a policy that uses them: `source.ips` and `destination.ips` (a match on addresses), `destination.port` and `destination.port_matching_type` (a match on a port) and `destination.web_domains` (the domain list). They are not required up front, because a router can hold no such policy. They are confirmed afterwards by reading each rule back, and so is the `matching_target_type` of every match on addresses or domains. Only the HTTPS rule is written disabled and enabled after its read-back. The SSH and DNS allows are written enabled and read back, address and port match included, before the Mac's port is touched. The probe prints what it did not see and this note. They also refuse a controller version other than `11.x`, a port that is an uplink, a zone or port profile that is not exclusively ours, policies whose order would put a block behind the HTTPS allow, a policy under our name prefix that is not exactly ours (the same check runs before apply writes, so such a policy is never updated in place), a network that is not ours on VLAN 40 or the same subnet, and a network named `Runners` that is not the one this makes. Names that are not ours are never changed.

### Matching by name, and the question if it fails

Repairs are made offline. When anything has to be created or changed (a network, a profile or a policy) and the Mac is on the runner port, apply refuses before it writes anything and says so. Stop the Mac, take it off the port with `UNIFI_RUNNER=remove` (with `RUNNER_MAC_STOPPED=confirmed`), then apply again; the runner is unavailable meanwhile, and that is the cost of never changing a live rule. A port counts as holding the profile by its override or by the assignment the switch itself reports. A setup that is already complete is left alone with the Mac attached. The HTTPS allow is only safe if the controller keeps its domain list. Apply writes it disabled, last, and reads every policy back. Only when all the blocks read back as written and the disabled allow kept its domains does it enable the allow, and it reads that back too. Which policies are ours and their order are checked before the policy batch. Their order and the absence of other allows are checked on the stored list before the HTTPS allow is enabled, and the port's link and assignment are read again right before the port write. If the controller rejected the allow, or stored it with something other than its domain list changed, apply stops there and writes nothing after it so the order stays the planned one. It does not propose general HTTPS for a generic rejection. It asks the captain whether general HTTPS is acceptable only when the controller's own error names the matching target or the domain list as unsupported (an error about its `matching_target_type` is a generic rejection), or when the rule comes back without its domain list (that rule is then deleted). An allow is only called disabled when the controller says `enabled: false`; a rule with no `enabled` field, or a failed read, is an unknown outcome and the run says it could not be confirmed. The Mac is never on the port while the run is writing, so a stop leaves the Mac off the network. There is no fallback to general HTTPS in this code.

The Mac's port is changed only after a fresh read of the controller shows the isolation holds: nothing but our policies and the router's own rules allows traffic into or out of the zone, the blocks are in place and the network and zone are as planned. A failed isolation fails the apply, with or without the cable. The port is then decided on one more read taken just before the write, which supplies the switch's adoption, link, uplink flag and current assignment, and the override list that is written back. A retry after a failed write, or after a write that took effect but whose answer was lost, converges to the same state.

### Verify

`runner-verify` fails unless all of this passes:

- the Network application is a known version (`11.x`);
- the controller has what the plan describes, each of our policies is listed once, they are in the planned order (their `index` rises), every other zone's new connections into `Runners` are blocked, and no other policy allows traffic into or out of the `Runners` zone (the router's own rules and reply-only rules do not count, because none can open a connection past the blocks);
- once the CI network's zone exists, its two block policies for `Runners` are enabled and as planned (a zone only named `CI` is blocked like any other);
- the port is listed in `src/runner/ports.json` and is not an uplink, the zone holds only the runner network and DHCP is on;
- the Mac, asked over SSH as `RUNNER_MAC_SSH` (allowed from the captain's computers by rule 1), has its default route out of an address on the runner network and through the runner gateway, `RUNNER_MAC_SSH` is that address, its DHCP lease came from the runner gateway, and the gateway answers a DNS query for `github.com` when asked directly. Every probe below then needs the Mac's route to its target to leave through that same interface, and is bound to that address (`curl --interface`, `nc -s`, IPv4, no proxy); if the path cannot be established, that is a FAIL;
- from the Mac, `curl` gets a 2xx or 3xx answer over HTTPS from `github.com` and `pypi.org`;
- from the Mac, a private address stays silent. It tries the router, the NAS, the Kubernetes API, the Proxmox API, Home Assistant (port 8123), the runner gateway's own address, a public DNS resolver (`8.8.8.8:53`) and any `RUNNER_PROBE_EXTRA=host:port,...`. A connection that opens, **or is refused**, or that gets "no route to host" is a FAIL, because the address answered. Output holding both a timeout and an answer is an answer. Only a clean timeout passes;
- from the Mac, `example.com:443`, a public name that is not on the list, stays silent.

If the Mac cannot be reached over SSH, or `RUNNER_MAC_SSH` is not set, the run fails: nothing was tested from the runner network. `RUNNER_VERIFY=controller` checks the controller alone, for before the Mac is on the network, and still ends in a FAIL line so it cannot be mistaken for a pass.

### Rollback

```bash
OP_VAULT='<vault>' RUNNER_MAC_STOPPED=confirmed UNIFI_RUNNER=remove yarn nx run unifi:runner-apply
```

Stop the runner on the Mac and unplug it or turn it off first. While a port still holds the profile, the rollback refuses without `RUNNER_MAC_STOPPED=confirmed` and writes nothing. It then re-reads each switch and releases only the port listed in `src/runner/ports.json` that holds the profile, keeping the port's name and other settings. It puts the port back on `All`, or, on a controller with no profile named `All`, clears only the runner profile from it. If a port holds the profile and `ports.json` is empty, it refuses. Any other port that holds the profile keeps it, and with it the firewall. It deletes the `Runner network - ...` policies, the profile, the network and then the zone only when no port still has the profile, no other profile uses the network and no client is on `192.168.40.0/24`; otherwise the firewall stays. It deletes only policies it recognises as its own and leaves each return rule to the router, refuses to go on when one of our names is listed twice, and keeps a zone that does not hold exactly the runner network. Before it releases a port or deletes anything, it checks every policy under our name prefix: one that is not exactly ours (our name, our action and our zone at both ends), or a name listed twice, stops the rollback with nothing changed. It also needs the switch to show no link on the Mac's port, as well as `RUNNER_MAC_STOPPED=confirmed`. A policy of someone else, not a controller default, that refers to the runner zone keeps the zone, the network, the profile and our policies, with a KEPT line. The [CI network](#ci-network)'s blocks are such policies: take the CI network out first to remove the runner firewall too. The port is released either way, so a repair works without that. A network named `Runners` that is not on VLAN 40 with `192.168.40.1/24` is kept, and so is anything else that is not ours.

### What is not proven

The router refused a match on listed addresses that did not name its `matching_target_type` when `ci-apply` ran, so every address and domain match here names it. That a domain match is given the same way (`SPECIFIC`), and that the router refuses a return rule towards Gateway or External, is taken from public UniFi clients, not seen on this router.

How the router lists its own rules is taken from Ubiquiti's documentation and public captures of other consoles, not seen on this router: that they are evaluated after every custom rule, that they are marked `predefined`, and that a return rule is named `<allow> (Return)`. No public capture shows whether a return rule carries the mark, so the code accepts it with or without. An unmarked rule under our name prefix in any other form counts as someone else's: the next `runner-plan` names it and `runner-apply` refuses to go on.

Not proven against a live UDM: that the router takes each policy as written, the domain list (`web_domains`) included, that the return rules let the Mac's SSH replies back, that its own Gateway and External rules let the replies to DNS and HTTPS back into the runner network, the field names of a gateway network with DHCP, that moving the network into the `Runners` zone is a zone update, that the router answers DHCP and DNS for a zone with no policy for them beyond rule 2, and the exact text `nc` prints on the Mac. The tests use an in-memory controller. The installed network has not been exercised either. Run the probe, then the plan, read both, and run `runner-verify` after the apply. A rejected field stops with the controller's message.

### After the apply: what is observed, and by whom

`runner-verify` observes the DHCP lease, gateway DNS, the allowed HTTPS to `github.com` and `pypi.org`, the blocks, and that a UDP DNS query to a public resolver (`dig +notcp +ignore -b <mac address> @8.8.8.8`, UDP only) times out with no answer at all, not even a truncated one followed by a timeout, from the Mac. A timeout is read from dig's own line, either `communications error to ...: timed out` or the `connection timed out; no servers could be reached` that the dig shipped with macOS prints; a bare `no servers could be reached` is not taken as silence. It also joins the address it probed from to the controller's client list: that client has to be on the configured switch and port. It does not observe the rest. Those are separate checks, once, with the Mac on the network:

| Observation                                                    | How                                                                                                                                                                                                                                                                | Who                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| SSH in from each allowed source                                | `ssh <user>@<mac address>` from the cluster node, from firstmate and from each of the captain's computers                                                                                                                                                          | Crew, with the captain's consent, for the sources it can reach; the captain for the rest |
| SSH from an unlisted source gets no answer                     | From any other computer on the home network, `nc -vz -w 3 <mac address> 22` must time out. A refusal or an authentication failure means the packet arrived, so it fails                                                                                            | The captain                                                                              |
| A package artifact downloads                                   | On the Mac, `python3 -m pip download pip --no-deps --no-cache-dir -d "$(mktemp -d)"`, which must fetch from the network and not a cache                                                                                                                            | Crew, over SSH                                                                           |
| macOS update discovery and retrieval, with no update installed | On the Mac, `softwareupdate --list`, then `softwareupdate --download <label>` for one listed update, and stop. Apple also lists TCP 80 for some update endpoints, and the allow is 443 by name only, so a failure here is the answer, not a reason to open port 80 | Crew, over SSH                                                                           |
| The UDM answers DHCP and DNS for the zone                      | The first two checks of `runner-verify`                                                                                                                                                                                                                            | Captain runs it                                                                          |

Only the UniFi commands and the physical cabling are the captain's. The crew can prepare the checkout and the `ports.json` entry once the captain has named the port with the probe. Until the update row has passed, the claim that the two Apple names keep updates working is unproven.

## CI network

A routed VLAN for the two CI VMs on the Proxmox node `pve-node-2`: the Linux CI runner cluster ([resources/k8s-ci](../../resources/k8s-ci/README.md)) and the Windows CI machine ([resources/windows-ci](../../resources/windows-ci/README.md)). The router does not filter between the two, because they are on one network. [What each can reach on the other](../../resources/windows-ci/README.md#network) is in the windows-ci README. The VLAN has its own gateway, its own zone and firewall policies. Jobs from a public repository run there, so nothing at home is reachable from it, but it reaches the internet on any port. The code is in `src/ci`, the commands are `ci-probe`, `ci-plan`, `ci-apply` and `ci-verify`. It reuses the runner network's policy code and changes none of the Mac's policies.

| Object                      | Setting                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| Network `CI`                | VLAN 50, gateway on the UDM, no DHCP (the VMs have static addresses), IPv6 off                        |
| Firewall zone `CI`          | Holds only that network                                                                               |
| Policies `CI network - ...` | See below, in this order                                                                              |
| Switch port                 | None of its own: the VMs' NICs are tagged on the node's bridge, so the node's port must pass the VLAN |

The subnet is in `src/ci/settings.ts`. The VMs use public DNS resolvers, so nothing on the router is open to CI: no DNS, DHCP or management.

The policies, in the order the firewall evaluates them:

1. SSH (TCP 22) in from the MacBook Pro (`CI_MACBOOK_IPS`).
2. The Kubernetes API (TCP 6443) in from the MacBook Pro.
3. The metric ports (`CI_METRIC_PORTS`: TCP 9100 for the node exporter and 30080 for the runner listener) in from the cluster node (`k8s/ip`).
4. Block every private range towards the External zone, before the one allow out.
5. Block the storage network.
6. Allow CI to the External zone on any port and protocol. It asks for no return rule, which the router is reported to refuse towards External: replies come back through the router's own rule for established connections, and the blocks into CI match new connections only.
7. Block from CI to every other zone by name (Internal, Gateway, VPN, the Mac's `Runners` and any later one), for IPv4 and IPv6. The block to Internal covers new connections only (`NEW` and `INVALID`), so replies to the MacBook Pro and the cluster node pass.
8. Block new connections from every zone into CI by name.

A zone added later gets its two blocks the next time `ci-apply` runs, and `ci-verify` fails until then.

### Run order

Run these from the MacBook Pro whose address is in `CI_MACBOOK_IPS`. Reserve that address on the router first: the SSH and API allows match it exactly. Run the lines one at a time, in the home-ops checkout, and stop at the first one that fails.

Set `CI_MACBOOK_IPS` to the address you reserved on the router for this Mac. `networksetup -listallhardwareports` lists the Mac's devices and `ipconfig getifaddr <device>` prints a device's address. If none shows the reserved address, stop here. Do not take it from the default route: with Tailscale up that is a tunnel with no address. A wrong address opens SSH and the Kubernetes API to that address instead, and `ci-verify` run with the same value still passes.

```bash
yarn install --immutable               # after cloning, and again after a pull that changes dependencies
export OP_VAULT='<vault>'
export CI_MACBOOK_IPS='<address on the router network>'
yarn nx run unifi:ci-probe             # first run: shows the router's fingerprint, sends no login
export UNIFI_TLS_FINGERPRINT='<fingerprint>'
yarn nx run unifi:ci-probe             # read-only: the field names, whether the VLAN is free, the node's port
yarn nx run unifi:ci-plan              # read-only: what would change
UNIFI_CI=apply yarn nx run unifi:ci-apply
yarn nx run unifi:ci-verify            # read-only PASS/FAIL
```

Without `UNIFI_CI=apply`, `ci-apply` prints the plan and says `HELD`. Credentials and `UNIFI_PORT` are as for storage.

### The fingerprint is required

No `ci-*` command logs in until `UNIFI_TLS_FINGERPRINT` is set and the router's certificate matches it. Without it, `ci-probe` only shows the fingerprint and the other commands stop.

Take the value from a source you already trust, not from the probe or a browser warning page: both see whatever answers on the router's address. Read it on the router, over SSH with a host key you trusted before (SSH is enabled under Control Plane, Console):

```bash
ssh root@<router> openssl x509 -noout -fingerprint -sha256 -in /data/unifi-core/config/unifi-core.crt
```

The path has not been checked against the live UDM. The value must equal what `ci-probe` shows. A replaced certificate stops every command until you read the new value the same way and set it.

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
# Reads and prints the plan; writes only with UNIFI_NODE_ADDRESS=apply. The pin is required: see the controller certificate section above.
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
