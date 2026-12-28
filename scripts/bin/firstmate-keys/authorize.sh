# Adds one restricted key line for one account and leaves every other line as it is.
# The caller sets account, line and marker above this text. The marker is the line's comment, so that a
# replaced key takes the place of the old one. Exit 3 means the machine has no such account.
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
if [ "$mine" -eq 1 ] && grep -Fqx -- "$line" "$file"; then
  echo PRESENT
  exit 0
fi
if [ "$mine" -gt 0 ]; then
  kept=$(mktemp)
  awk -v m="$marker" '$NF != m' "$file" > "$kept"
  printf '%s\n' "$line" >> "$kept"
  # Written through the existing file, which keeps its link, owner and mode.
  cat "$kept" > "$file"
  rm -f "$kept"
else
  if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then printf '\n' >> "$file"; fi
  printf '%s\n' "$line" >> "$file"
fi
grep -Fqx -- "$line" "$file"
echo ADDED
