# Makes the given lines one account's only marked lines and leaves every other line as it is.
# The caller sets account, line and marker above this text. The marker is the line's comment, so that a
# replaced key takes the place of the old one. line holds the wanted lines, one for an install and any number
# to put back what was there; empty takes the marked lines out. With mode=read, nothing is written and each
# marked line is printed after WAS. Exit 3 means the machine has no such account.
set -eu
# A guest agent runs as a service with no HOME, so the account database answers there.
if [ "$(id -un)" = "$account" ] && [ -n "${HOME:-}" ]; then
  home=$HOME
else
  home=$(getent passwd "$account" | cut -d: -f6)
  [ -n "$home" ] || exit 3
fi
dir=$home/.ssh
file=$dir/authorized_keys
marked() { awk -v m="$marker" '$NF == m' "$1"; }
if [ "${mode:-}" = read ]; then
  # Assigned on its own, so that a file that cannot be read ends the script.
  if [ -e "$file" ]; then
    held=$(marked "$file")
    [ -z "$held" ] || printf '%s\n' "$held" | sed 's/^/WAS /'
  fi
  echo READ
  exit 0
fi
made=
[ -d "$dir" ] || { mkdir -m 700 "$dir"; made="$dir"; }
# Never chmod an existing file: on a Proxmox node it is a link into the cluster filesystem, which refuses it.
[ -e "$file" ] || { (umask 077; : > "$file"); made="$made $file"; }
if [ -n "$made" ] && [ "$(id -u)" -eq 0 ] && [ "$account" != root ]; then
  for path in $made; do chown "$account:" "$path"; done
fi
held=$(marked "$file")
if [ "$held" = "$line" ]; then
  echo PRESENT
  exit 0
fi
# The new file takes the old one's place whole, so that a write that fails leaves every login as it was. A
# link, such as a Proxmox node's, stays a link.
target=$file
[ ! -L "$file" ] || target=$(readlink -f "$file")
new=$target.firstmate-$$
trap 'rm -f "$new"' EXIT
# A copy first keeps the mode and owner; Proxmox's cluster filesystem refuses to set them.
cp -p "$target" "$new" 2>/dev/null || cp "$target" "$new"
awk -v m="$marker" '$NF != m' "$target" > "$new"
[ -z "$line" ] || printf '%s\n' "$line" >> "$new"
[ "$(marked "$new")" = "$line" ]
mv -f "$new" "$target"
echo ADDED
