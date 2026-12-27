#!/bin/sh
# ssh's ProxyCommand for the guest: connection-limit.sh <run folder> <host> <port>
#
# The network stops letting this computer reach the guest, for at least two minutes,
# after a few new connections close together. ssh runs a ProxyCommand only for a new
# connection, never for a command on a shared one, so this refuses a fourth within two
# minutes before a packet leaves, whatever retries: a lost connection, a reboot.
log="$1/connections"
now=$(date +%s)
touch "$log" || exit 1
# Both ends count, because the seconds are whole ones.
recent=$(awk -v since="$((now - 120))" '$1 >= since' "$log" | wc -l)
if [ "$recent" -ge 3 ]; then
  echo "Three new connections to $2 in two minutes: no more until one is older." >&2
  exit 1
fi
echo "$now" >>"$log"
# nc connects, passes ssh the socket (ProxyUseFdpass) and exits, so ssh sees the
# connection close as it would without this script; a relaying nc hides that. The
# system's nc, because others have no -F. -w: ssh's ConnectTimeout does not reach here.
exec /usr/bin/nc -F -w 10 "$2" "$3"
