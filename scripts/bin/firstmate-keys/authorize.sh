# Adds one restricted key line for one account and leaves every other line as it is.
# The caller sets account, line and marker above this text. The marker is the line's comment, so that a
# replaced key takes the place of the old one. An empty line takes the marked line out. A replaced line is
# printed after WAS, so that the caller can put it back. Exit 3 means the machine has no such account.
set -eu
if [ "$(id -un)" = "$account" ]; then
  home=$HOME
else
  home=$(getent passwd "$account" | cut -d: -f6)
  [ -n "$home" ] || exit 3
fi
dir=$home/.ssh
file=$dir/authorized_keys
made=
[ -d "$dir" ] || { mkdir -m 700 "$dir"; made="$dir"; }
# Never chmod an existing file: on a Proxmox node it is a link into the cluster filesystem, which refuses it.
[ -e "$file" ] || { (umask 077; : > "$file"); made="$made $file"; }
if [ -n "$made" ] && [ "$(id -u)" -eq 0 ] && [ "$account" != root ]; then
  for path in $made; do chown "$account:" "$path"; done
fi
mine=$(awk -v m="$marker" '$NF == m { n++ } END { print n + 0 }' "$file")
if [ -n "$line" ] && [ "$mine" -eq 1 ] && grep -Fqx -- "$line" "$file"; then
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
if [ -n "$line" ]; then
  printf '%s\n' "$line" >> "$new"
  grep -Fqx -- "$line" "$new"
fi
awk -v m="$marker" '$NF == m { print "WAS " $0 }' "$target"
mv -f "$new" "$target"
echo ADDED
