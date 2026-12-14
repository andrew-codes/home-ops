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
- Rejects an empty field, a line that is not a public key (a private key, an `authorized_keys` option, a truncated or damaged key) and a comment holding a template marker (`{{`, `{%`, `{#`). The error names the field and the line number, never the line.
- Supported types: `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256/384/521`, `sk-ssh-ed25519@openssh.com`, `sk-ecdsa-sha2-nistp256@openssh.com`.

## How consumers receive the keys

| Consumer                                       | Receives                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| Ansible (`ssh_public_keys`, `admin_ssh_public_keys`) | A list, in the private vars file or as JSON; each key is one `lineinfile` loop item. |
| cloud-init snippets                            | A list; the template writes each key as one double-quoted YAML string (`to_json`).   |
| Terraform (`sshKey`)                           | One string, the keys joined by newlines (`joinSshPublicKeys`).                         |
| PowerShell                                     | Base64 of the newline-joined list (`encodeSshPublicKeysForPowerShell`), decoded in the script. |
| ssh clients                                    | `withSshPublicKeyIdentities`: one public identity file per key with `IdentitiesOnly=yes`, so the agent offers only the listed keys. |

## Adding a key

1. In the 1Password item, add the new public key on its own line in the field. Never paste a private key.
2. Read it back with `op read "op://<vault>/<item>/<field>"` and check that each key is on its own line.
3. Deploy the targets that read the field. A running guest only gets the new key from a deploy that writes `authorized_keys`: cloud-init and the TrueNAS container seed run once, when the guest is created, so they do not backfill a running guest.
   - Proxmox: `nx run pve:deploy`.
   - firstmate VM: `nx run firstmate-vm:deploy`, then `nx run firstmate-vm:verify`.
   - Windows dev VM: `nx run windows-dev:enable-ssh`, which rewrites `administrators_authorized_keys` on a healthy guest without reinstalling it.
   - Gaming PC: `nx deploy gaming-pc`.
   - Do not use `nx run k8s:provision` (it resets kubeadm) or the LXC Terraform provisioning (it can replace a container) to add a key.
