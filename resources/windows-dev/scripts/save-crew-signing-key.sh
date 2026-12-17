#!/usr/bin/env bash
# Saves the crew's commit-signing private key from a running windows-dev into the
# `crew-signing-key` field of the windows-dev 1Password item, for `deploy` to restore.
# The key travels only through pipes and the environment of a child process: never an
# argument, a file or the screen. It stops before editing the item unless the text is an
# OpenSSH private key, replaces a field of that name instead of adding a second one, and
# prints the saved key's fingerprint at the end.
set -euo pipefail

vault=${OP_VAULT:-home-ops}
item=windows-dev
field=crew-signing-key
remote_path='$env:USERPROFILE\.ssh\infinitary_crew_signing_ed25519'

ip=$(op read "op://$vault/$item/ip")
user=$(op read "op://$vault/$item/username")

# A variable holds the key; `ssh` fails the script here, before anything is saved.
key=$(ssh "$user@$ip" "Get-Content -Raw \"$remote_path\"")
case "$key" in
  "-----BEGIN OPENSSH PRIVATE KEY-----"*"-----END OPENSSH PRIVATE KEY-----"*) ;;
  *) echo "The file on windows-dev is not an OpenSSH private key; nothing was saved." >&2; exit 1 ;;
esac
if ! ssh-keygen -y -f /dev/stdin <<<"$key" >/dev/null 2>&1; then
  echo "ssh-keygen cannot read that key; nothing was saved." >&2
  exit 1
fi

op item get "$item" --vault "$vault" --format json \
  | KEY="$key" jq --arg field "$field" \
      '.fields = ([.fields[] | select(.label != $field)] + [{label: $field, type: "CONCEALED", value: env.KEY}])' \
  | op item edit "$item" --vault "$vault" >/dev/null

echo "Saved. Fingerprint of the key now in the item (compare with the signing key on GitHub):"
# The item may keep the text without its last line break, which ssh-keygen needs.
saved=$(op read "op://$vault/$item/$field")
ssh-keygen -y -f /dev/stdin <<<"$saved" | ssh-keygen -lf /dev/stdin
