#!/bin/sh
# The sudo policy without one sudoers file, judged in a disposable copy, so the live policy is only
# read and no rule on the Mac is ever removed. verify runs it as root with the deploy's file; the
# tests pass a policy of their own as the second argument (default /etc/sudoers). It prints:
#   deploy-file-read=yes|no   visudo parses the file as part of the live policy
#   remaining-parses=yes|no   the copy without it passes visudo and parses exactly the live policy's
#                             other files, at their copies
#   skip=<file>:<line>        each line left in the copy that lets a user skip the password: a
#                             NOPASSWD tag, !authenticate or exempt_group
# It exits non-zero when it cannot read a file of the policy or of its copy.
# PAM (/etc/pam.d/sudo) is not read: a module there could still let sudo pass without the
# password.
set -u
# A file of the policy is known by its folder's real path and its own name, never by where a link
# leads: nix-darwin's drop-in is a link into the Nix store, and a copy kept at the link's end
# would sit outside the folder the copy's include names, so the copy would never read it.
policy_path() {
  folder=$(realpath "$(dirname "$1")") || return 1
  printf '%s/%s\n' "${folder%/}" "$(basename "$1")"
}
target=$(policy_path "$1") || exit 1
main=$(realpath "${2:-/etc/sudoers}") || exit 1
copy=$(mktemp -d /tmp/mac-runner-sudoers.XXXXXX) || exit 1
trap 'rm -rf "$copy"' EXIT
# visudo's names are turned into real paths below, and /tmp is a link to /private/tmp.
copy=$(realpath "$copy") || exit 1
trap 'exit 1' HUP INT TERM
mirror=$copy/root
mkdir "$mirror" || exit 1

# The files visudo parses, as it names them, each known by policy_path.
parsed() {
  listing=$(/usr/sbin/visudo -c -f "$1" 2>/dev/null) || return 1
  printf '%s\n' "$listing" | sed -n 's/: parsed OK$//p' | while IFS= read -r file; do
    policy_path "$file" || echo "unresolved:$file"
  done
}

parsed "$main" > "$copy/live" || exit 1
if grep -qxF -- "$target" "$copy/live"; then echo deploy-file-read=yes; else echo deploy-file-read=no; fi

# Each file but the target is copied, as a plain file, to its policy_path under the mirror. An
# include directive is turned into the same path of what it names under the mirror (a folder's
# whole real path), so a linked or relative path cannot reach the live policy; a folder it names
# is made in the mirror even when only the target was in it.
grep -vxF -- "$target" "$copy/live" > "$copy/kept"
while IFS= read -r file; do
  dir=$(dirname "$file")
  mkdir -p "$mirror$dir" || exit 1
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      '#include'[[:blank:]]* | '#includedir'[[:blank:]]* | '@include'[[:blank:]]* | '@includedir'[[:blank:]]*)
        directive=${line%%[[:blank:]]*}
        named=${line#"$directive"}
        named=${named#"${named%%[![:blank:]]*}"}
        named=${named#\"}
        named=${named%\"}
        case $named in /*) ;; *) named=$dir/$named ;; esac
        case $directive in
          *dir)
            real=$(realpath "$named" 2>/dev/null) || real=$named
            mkdir -p "$mirror$real" || exit 1
            ;;
          *) real=$(policy_path "$named" 2>/dev/null) || real=$named ;;
        esac
        printf '%s "%s"\n' "$directive" "$mirror$real"
        ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < "$file" > "$mirror$file" || exit 1
  chmod 0440 "$mirror$file"
done < "$copy/kept"

if parsed "$mirror$main" | sed "s|^$mirror||" | sort > "$copy/remaining" &&
  sort "$copy/kept" | cmp -s - "$copy/remaining"; then
  echo remaining-parses=yes
else
  echo remaining-parses=no
fi

# The copies visudo judged above are scanned, not the live files, which may have changed since;
# each line is named by its live file. A copy that cannot be read stops the script. A comment line
# starts with # (an include directive is not one).
while IFS= read -r file; do
  awk -v file="$file" '
    /^[ \t]*#/ && !/^[ \t]*#include/ { next }
    /NOPASSWD|![ \t]*authenticate|exempt_group/ { print "skip=" file ":" NR }
  ' "$mirror$file" || exit 1
done < "$copy/kept"
