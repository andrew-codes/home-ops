This project creates the storage VLAN on the UDM and assigns the storage ports, and builds the Mac's runner network (VLAN 40) and the CI network (VLAN 50), each with its zone and firewall policies. Read [README.md](README.md) before changing anything here.

# Never Run `unifi:storage-apply`, `unifi:runner-apply` Or `unifi:ci-apply` From An Agent Session

They write to the live UDM with the captain's login, and a wrong port assignment or firewall policy can cut a link or open a runner network. The captain runs them. Even `probe`, `storage-plan`, `storage-verify` and the `runner-*` and `ci-*` read modes log in to the UDM, so leave those to the captain too. Validate with the tests only:

```bash
nx run unifi:test
nx run unifi-client:test
```

# The Cable Gate Is A Hard Rule

Every step that needs a cable in a port is paused until `STORAGE_LINKS_CABLED=confirmed` and the port's link is up. Do not add a way around it, a default for `ports.json` or a guessed switch MAC. `ports.json` names only ports the captain has read from `unifi:probe` output.

# The Controller Replaces `port_overrides` Whole

Never write a list built from scratch. Read the switch again, change only the listed ports' entries and send the rest back unchanged (`applyPortSteps`).

# The Mac's Runner Network Never Falls Back To General HTTPS

This is the Mac's network (`src/runner`) only. The CI network (`src/ci`) allows the internet on any port by design.

The HTTPS allow matches by name only. If the controller cannot keep the domain list, `ensurePolicies` deletes it (it is written disabled and enabled only after every block reads back and the stored order and allows are checked again) and stops with the question for the captain. Never call a rule disabled unless the controller says `enabled: false`. Do not add a way to allow all of port 443, and keep a refused connection a FAIL in `runner-verify`: a refusal is an answer.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
