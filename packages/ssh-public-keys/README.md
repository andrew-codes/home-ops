# @ha/ssh-public-keys

Reads the SSH public keys that Home Ops stores in 1Password and builds the ssh options that offer only those keys.

## Field format

A 1Password field that holds SSH public keys holds **one OpenSSH public key per line**: `<type> <base64 key> [comment]`.
A field with a single key, with or without a trailing newline, behaves as it always did.
`configurationApi.get()` still returns the field as one string; each script that deploys keys parses it here, before it writes to any target.

The fields that take a list: `proxmox-ssh-key/public`, `proxmox/ssh-key/public`, `dev/ssh-key/public`, `home-assistant/ssh-key-public`, `firstmate-vm/public` and `windows-dev/public`.
Each deploy keeps reading the same fields as before, so a host is never authorized from a field it did not use.
`resources/pbs` is unchanged: it reads one key from `op://Private/andrew-mbp/public key`.

## What the parser does

- Accepts LF and CRLF line ends, ignores blank lines and trims each line.
- Keeps the order and each key's comment, and keeps only the first line of a key (type and key data) that appears twice, also across fields.
- Rejects an empty field and a line that is not a usable public key: a private key, an `authorized_keys` option, a truncated or damaged key, key data that is framed but cannot work (an ed25519 key that is not 32 bytes, an ECDSA point off its curve or for another curve, an RSA modulus under 1024 bits). It also rejects a control or line-separator character (such as a form feed or U+2028) inside a line, because Python's `splitlines` and PowerShell split on those and would read a second entry. The error names the field and the line number, never the line.
- Keeps a comment as data, whatever it holds: quotes, colons, `$(...)`, non-ASCII text and template markers (`{{`, `{%`, `{#`). Consumers take care not to reinterpret it: Ansible receives keys as `__ansible_unsafe` text (`ansibleKeyList`), cloud-init templates write each key with `to_json`, PowerShell gets base64.
- Supported types: `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256/384/521`, `sk-ssh-ed25519@openssh.com`, `sk-ecdsa-sha2-nistp256@openssh.com`.

## How consumers receive the keys

| Consumer                                                                   | Receives                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ansible (`ssh_public_keys`, `admin_ssh_public_keys`, `container_ssh_keys`) | A list of unsafe text in the private vars file (`runPlaybook`'s `secretVars`), never on the command line; each key is one `lineinfile` loop item.                                                                                                                                                                                                                                                                |
| cloud-init snippets                                                        | A list; the template writes each key as one double-quoted YAML string (`to_json`).                                                                                                                                                                                                                                                                                                                               |
| Terraform (`sshKey`)                                                       | One string, the keys joined by newlines (`joinSshPublicKeys`).                                                                                                                                                                                                                                                                                                                                                   |
| PowerShell                                                                 | Base64 of the newline-joined list (`encodeSshPublicKeysForPowerShell`), decoded in the script.                                                                                                                                                                                                                                                                                                                   |
| ssh clients                                                                | `withSshPublicKeyIdentities`: one public identity file per key with `IdentitiesOnly=yes`, so the agent offers only the listed keys. `select` tries the keys one per fresh connection (`probeSshLogin`) and offers only the first that logs in, so a long list cannot use up the server's `MaxAuthTries` on one connection; when none logs in, the first key plus the password fallback where the target has one. |

## Adding a key

1. In the 1Password item, add the new public key on its own line in the field. Never paste a private key.
2. Read it back with `op read "op://<vault>/<item>/<field>"` and check that each key is on its own line.
3. Deploy the targets that read the field. A running guest only gets the new key from a deploy that writes `authorized_keys`: cloud-init and Terraform seed a guest when it is created and the TrueNAS container play seeds a stopped container, so none of them backfills a running guest.
   - Proxmox: `nx run pve:deploy`.
   - firstmate VM: `nx run firstmate-vm:deploy`, then `nx run firstmate-vm:verify`.
   - Windows dev VM: `nx run windows-dev:enable-ssh`, which rewrites `administrators_authorized_keys` on a healthy guest without reinstalling it.
   - Gaming PC: `nx deploy gaming-pc`.
   - Kubernetes node and the LXC containers (Pi-hole 1, Tailscale): cloud-init and Terraform seed keys at creation only, so add the line to `authorized_keys` on the running guest by hand. Do not run `nx run resource-k8s:provision` or `nx run resource-k8s:deploy` (both reset kubeadm) or the LXC Terraform provisioning (`nx run pihole:provision`, `nx run tailscale:provision`; it can replace a container) to add a key.
   - Pi-hole 2 on TrueNAS: the play rewrites root's `authorized_keys` only while the container is stopped; a running container keeps its keys.
