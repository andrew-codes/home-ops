# Makes the account that runs one check, and installs the file that check is. The caller sets
# account, target and agent (the file, base64) above this text. The account owns neither the file
# nor its folder, so its own command cannot change what it runs.
set -eu
getent passwd "$account" >/dev/null || useradd --system --create-home --shell /bin/sh "$account"
# No password signs in. "*" rather than the "!" useradd leaves, which sshd without PAM reads as a
# locked account and refuses its key too.
usermod --password '*' "$account"
mkdir -p "${target%/*}"
chmod 755 "${target%/*}"
new=$target.new
trap 'rm -f "$new"' EXIT
printf '%s' "$agent" | base64 -d > "$new"
chmod 644 "$new"
mv -f "$new" "$target"
echo READY
