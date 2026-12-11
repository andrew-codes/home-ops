#!/bin/sh
# Runs inside the verify Job (alpine). Both volumes are mounted read-only.
# Prints PASS or FAIL per check and exits 1 on any FAIL.
# MODE=full checksums every file. MODE=sample checksums SAMPLE random files
# (default 500, seeded by SEED so a re-run checks the same ones) plus the 20
# biggest. lost+found is excluded everywhere.
set -u
apk add --no-cache rsync findutils coreutils >/dev/null
MODE="${MODE:-sample}"
SAMPLE="${SAMPLE:-500}"
SEED="${SEED:-migrate}"
bad=0
ok() { echo "PASS: $*"; }
no() {
  echo "FAIL: $*"
  bad=1
}

cmp_val() { # description value_src value_dst
  if [ "$2" = "$3" ]; then ok "$1 equal ($2)"; else no "$1 differ: source $2, destination $3"; fi
}
count() { find "$1" -path "$1/lost+found" -prune -o -type "$2" -print | wc -l | tr -d ' '; }
bytes() { find "$1" -path "$1/lost+found" -prune -o -type f -printf '%s\n' | awk '{ s += $1 } END { print s + 0 }'; }

for t in f d l; do
  cmp_val "count of type $t" "$(count /src $t)" "$(count /dst $t)"
done
cmp_val "total bytes of files" "$(bytes /src)" "$(bytes /dst)"

own_src="$(find /src -path /src/lost+found -prune -o -printf '%U:%G\n' | sort | uniq -c | tr -s ' ')"
own_dst="$(find /dst -path /dst/lost+found -prune -o -printf '%U:%G\n' | sort | uniq -c | tr -s ' ')"
if [ "$own_src" = "$own_dst" ]; then ok "uid:gid histogram equal"; else
  no "uid:gid histogram differs"
  echo "source:"
  echo "$own_src"
  echo "destination:"
  echo "$own_dst"
fi
cmp_val "root directory owner and mode" "$(stat -c '%u:%g %a' /src)" "$(stat -c '%u:%g %a' /dst)"

used_pct="$(df -P /dst | awk 'NR == 2 { gsub("%", "", $5); print $5 }')"
if [ "$used_pct" -le 85 ]; then ok "destination is ${used_pct}% full"; else no "destination is ${used_pct}% full (limit 85%)"; fi

if [ "$MODE" = full ]; then
  diffs="$(rsync -rcn --itemize-changes --exclude=/lost+found /src/ /dst/ | grep -c '^>f' || true)"
  if [ "$diffs" = 0 ]; then ok "full checksum compare: every file equal"; else no "full checksum compare: $diffs file(s) differ"; fi
else
  list="$(mktemp)"
  find /src -path /src/lost+found -prune -o -type f -printf '%P\n' | sort >"$list.all"
  : >"$list"
  shuf -n "$SAMPLE" --random-source=/dev/stdin "$list.all" >>"$list" <<SEEDEOF
$(yes "$SEED" | head -n 2000)
SEEDEOF
  find /src -path /src/lost+found -prune -o -type f -printf '%s %P\n' | sort -rn | head -n 20 | cut -d' ' -f2- >>"$list"
  sort -u "$list" -o "$list"
  n="$(wc -l <"$list" | tr -d ' ')"
  s="$(cd /src && tr '\n' '\0' <"$list" | xargs -0 -r sha256sum | sha256sum)"
  d="$(cd /dst && tr '\n' '\0' <"$list" | xargs -0 -r sha256sum | sha256sum)"
  if [ "$s" = "$d" ]; then ok "sha256 of $n sampled files equal (seed $SEED)"; else no "sha256 of $n sampled files differ (seed $SEED)"; fi
fi

if [ "$bad" = 0 ]; then echo "PASS: verify"; else
  echo "FAIL: verify"
  exit 1
fi
