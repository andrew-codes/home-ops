#!/bin/sh
# Nightly logical dump of the Home Assistant PostgreSQL database.
#
# Writes one custom-format, compressed dump per run into $BACKUP_DIR, which is a
# subdirectory of the NFS share that the TrueNAS Backblaze cloud sync already
# uploads. Then it prunes the directory to the newest $RETENTION_COUNT dumps.
# Connection settings come from the standard PG* environment variables, so no
# credential is ever on a command line or in the output.
set -eu

: "${BACKUP_DIR:?BACKUP_DIR must be set}"
RETENTION_COUNT="${RETENTION_COUNT:-14}"
PREFIX="${DUMP_PREFIX:-homeassistant}"

case "$RETENTION_COUNT" in
  '' | *[!0-9]* | 0)
    echo "RETENTION_COUNT must be a positive integer, got '$RETENTION_COUNT'" >&2
    exit 2
    ;;
esac

mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
final="$BACKUP_DIR/$PREFIX-$stamp.dump"
partial="$BACKUP_DIR/.$PREFIX-$stamp.dump.partial"
trap 'rm -f "$partial"' EXIT

echo "Dumping database '$PGDATABASE' from '$PGHOST' to $final"
pg_dump --format=custom --compress=6 --no-owner --file="$partial"

# A dump that pg_restore cannot read is not a backup, so check the archive
# before it takes the final name. The cloud sync only ever sees finished files
# plus a hidden partial that is removed on failure.
pg_restore --list "$partial" >/dev/null
mv "$partial" "$final"
echo "Wrote $final ($(wc -c <"$final") bytes)"

# Count-based, not age-based: if the dump ever stops working, the existing
# dumps stay instead of aging out. The glob expands in name order, and the names
# sort by time because of the UTC stamp, so the oldest dumps come first.
total=0
for file in "$BACKUP_DIR"/"$PREFIX"-*.dump; do
  [ -e "$file" ] && total=$((total + 1))
done
excess=$((total - RETENTION_COUNT))
for file in "$BACKUP_DIR"/"$PREFIX"-*.dump; do
  [ "$excess" -gt 0 ] || break
  echo "Pruning $file"
  rm -f "$file"
  excess=$((excess - 1))
done
if [ "$total" -gt "$RETENTION_COUNT" ]; then total="$RETENTION_COUNT"; fi
echo "Kept $total dump(s)."
