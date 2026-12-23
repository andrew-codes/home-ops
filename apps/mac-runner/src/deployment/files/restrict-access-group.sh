#!/bin/bash
# Makes the admin user the only direct member of an access group (com.apple.access_ssh or
# com.apple.access_screensharing) and gives it no nested groups. macOS lets every account in until
# the group exists and then only its members, so access is never narrowed before the admin is a
# direct member: a missing group is built under another name and takes its real name in one step,
# and members are removed only after the admin is read back as a direct member. A group macOS
# keeps in two places (GroupMembership names and GroupMembers UUIDs) is reconciled in both.
# Nothing is renamed or removed until a readback shows the admin in both places.
# Usage: restrict-access-group.sh <group> <admin>. The last line printed is yes or no: changed.
set -eu
group="$1"
admin="$2"
pending="mac-runner-pending-access"

# One attribute of a dscl record, continuation lines included.
field() {
  printf '%s\n' "$dump" | awk -v key="$1" '
    index($0, key ":") == 1 { on = 1; sub("^[^:]*: *", ""); print; next }
    /^[^ \t]/ { on = 0 }
    on { print }'
}
# Returns 2 when the record cannot be read, 1 when the admin is missing from either field, 0 when
# the admin is in both. errexit is off inside the conditionals that call these, so a failed read
# is returned explicitly: an unreadable record must never look like a record without the admin.
load() { dump="$(dscl . -read "/Groups/$1")" || return 2; }
direct() {
  load "$1" || return 2
  case " $(field GroupMembership | tr '\n' ' ') " in *" $admin "*) ;; *) return 1 ;; esac
  case " $(field GroupMembers | tr '\n' ' ') " in *" $admin_uuid "*) ;; *) return 1 ;; esac
}
exists() { printf '%s\n' "$listing" | grep -qx "$1"; }

listing="$(dscl . -list /Groups)"
admin_uuid="$(dscl . -read "/Users/$admin" GeneratedUID | awk '{ print $2 }')"
[ -n "$admin_uuid" ]
changed=no

if exists "$pending"; then dseditgroup -o delete -q "$pending"; fi
if ! exists "$group"; then
  dseditgroup -o create -q "$pending"
  dseditgroup -o edit -a "$admin" -t user "$pending"
  load "$pending"
  case " $(field GroupMembers | tr '\n' ' ') " in *" $admin_uuid "*) ;; *) dscl . -append "/Groups/$pending" GroupMembers "$admin_uuid" ;; esac
  if ! direct "$pending"; then dseditgroup -o delete -q "$pending"; exit 1; fi
  dscl . -change "/Groups/$pending" RecordName "$pending" "$group"
  changed=yes
fi

rc=0
direct "$group" || rc=$?
if [ "$rc" = 2 ]; then echo "$group cannot be read; nothing was changed" >&2; exit 1; fi
if [ "$rc" = 1 ]; then
  dseditgroup -o edit -a "$admin" -t user "$group"; changed=yes
  load "$group"
  case " $(field GroupMembers | tr '\n' ' ') " in *" $admin_uuid "*) ;; *) dscl . -append "/Groups/$group" GroupMembers "$admin_uuid" ;; esac
fi
direct "$group" || { echo "the admin is not a direct member of $group; nothing was removed" >&2; exit 1; }

# The admin is now a direct member in both places; only then is anyone taken out.
load "$group"
for member in $(field GroupMembership); do
  [ "$member" = "$admin" ] && continue
  dseditgroup -o edit -d "$member" -t user "$group"; changed=yes
done
load "$group"
for uuid in $(field GroupMembers); do
  [ "$uuid" = "$admin_uuid" ] && continue
  dscl . -delete "/Groups/$group" GroupMembers "$uuid"; changed=yes
done
load "$group"
for nested in $(field NestedGroups); do
  dscl . -delete "/Groups/$group" NestedGroups "$nested"; changed=yes
done

load "$group"
[ "$(field GroupMembership | tr -s ' \n' ' ' | sed 's/ $//')" = "$admin" ]
[ "$(field GroupMembers | tr -s ' \n' ' ' | sed 's/ $//')" = "$admin_uuid" ]
[ -z "$(field NestedGroups | tr -d ' \n')" ]
echo "$changed"
