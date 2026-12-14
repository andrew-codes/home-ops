This project creates the storage VLAN on the UDM and assigns the storage ports. Read [README.md](README.md) before changing anything here.

# Never Run `unifi:storage-apply` From An Agent Session

It writes to the live UDM with the captain's login, and a wrong port assignment can cut a link. The captain runs it. Even `probe`, `storage-plan` and `storage-verify` log in to the UDM, so leave those to the captain too. Validate with the tests only:

```bash
nx run unifi:test
nx run unifi-client:test
```

# The Cable Gate Is A Hard Rule

Every step that needs a cable in a port is paused until `STORAGE_LINKS_CABLED=confirmed` and the port's link is up. Do not add a way around it, a default for `ports.json` or a guessed switch MAC. The file stays empty until the captain has picked the ports with `unifi:probe`.

# The Controller Replaces `port_overrides` Whole

Never write a list built from scratch. Read the switch again, change only the listed ports' entries and send the rest back unchanged (`applyPortSteps`).

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
