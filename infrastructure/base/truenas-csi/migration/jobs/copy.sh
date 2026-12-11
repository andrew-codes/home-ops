#!/bin/sh
# Runs inside the copy Job (alpine). Mounts: /src (old volume), /dst (new volume).
# Add-only (it never deletes at the destination), so a re-run removes nothing. Numeric ids are
# kept as the node sees them. lost+found of the new ext4 volume is left alone,
# and the Synology metadata (@eaDir folders, #recycle) is not copied.
set -eu
apk add --no-cache rsync >/dev/null
echo "copy: $SRC_DESC -> $DST_DESC"
df -P /src /dst
rsync -aHAX --numeric-ids --info=stats2,progress2 --exclude=/lost+found --exclude=@eaDir --exclude=/'#recycle' /src/ /dst/
sync
echo "copy: rsync finished"
