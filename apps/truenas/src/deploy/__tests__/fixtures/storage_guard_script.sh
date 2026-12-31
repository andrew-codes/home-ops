# home-ops storage-guard start-up script (apps/truenas)
# Written by the storage-guard deploy. The start-up command runs it only as written.
entries=$(midclt call initshutdownscript.query) || exit 1
printf '%s\n' "$entries" | python3 -c 'import json, sys; a = json.load(sys.stdin); assert isinstance(a, list); assert all(type(e["id"]) is int and isinstance(e["comment"], str) and all(isinstance(e[k], (str, type(None))) for k in ("command", "script")) for e in a); f = [e for e in a if e["comment"].startswith("storage-guard") or any(w in (e[k] or "") for k in ("command", "script") for w in ("inet storage_guard", "storage-guard-"))]; print(json.dumps(f)); sys.exit(3 if [e["comment"] for e in f] not in ([], [sys.argv[1]]) else 0)' 'storage-guard: only the storage port reaches the storage address (home-ops apps/truenas)' >/dev/null || exit 1
tables=$(/usr/sbin/nft list tables) || exit 1
old=
if echo "$tables" | grep -qx 'table inet storage_guard'; then
  table=$(/usr/sbin/nft -j list table inet storage_guard) || exit 1
  handle=$(printf '%s\n' "$table" | python3 -c 'import json, sys; [t] = [o["table"] for o in json.load(sys.stdin)["nftables"] if "table" in o]; print(t["handle"]) if t.get("comment") == sys.argv[1] else sys.exit(3)' 'home-ops storage-guard') || exit 1
  old="delete table inet handle $handle; "
fi
ip -o addr show dev enp3s0f0np0 to 192.168.20.1/32 | grep -q . || exit 1
/usr/sbin/nft "$old"'create table inet storage_guard { comment "home-ops storage-guard"; chain prerouting { type filter hook prerouting priority raw; policy accept; iifname != "enp3s0f0np0" iifname != "lo" ip daddr 192.168.20.1 counter drop; }; }'
