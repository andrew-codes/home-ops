#!/bin/sh
# A stand-in for curl in the egress lab, whose image has none: the boundary
# probe's three uses, through BusyBox wget. "curl -fsS --max-time 10 <url>"
# prints the page and fails on an HTTP error, as wget does. "curl -sS -o
# /dev/null --max-time 20 -w %{http_code} <url>" prints the answer's status, or
# 000 when nothing answered, and fails then, from the status line wget -S
# prints. "curl -sSL -o <file> --max-time 120 -w %{http_code} <url>" follows
# redirects, writes the last answer's body to <file> and prints its status, as
# curl does: it ends 0 on any whole answer, an error status included, since it
# has no -f, 7 when nothing answered and 18 when the answer stopped before its
# end. wget fails on an error status and keeps no body then, and saves the body
# of a redirect with no Location, as curl does.
for url; do :; done
case " $* " in
  *" -sSL "*)
    while [ "$#" -gt 0 ] && [ "$1" != -o ]; do shift; done
    file=$2
    headers=$(wget -S -T 10 -O "$file" "$url" 2>&1) && whole=yes || whole=no
    status=$(printf '%s\n' "$headers" | sed -n 's|^ *HTTP/[0-9.]* \([0-9][0-9][0-9]\).*|\1|p' | tail -n 1)
    printf '%s' "${status:-000}"
    [ -n "$status" ] || exit 7
    [ "$whole" = yes ] || [ "$status" -ge 400 ] || exit 18
    ;;
  *" -w "*)
    status=$(wget -S -T 10 -O /dev/null "$url" 2>&1 | sed -n 's|^ *HTTP/[0-9.]* \([0-9][0-9][0-9]\).*|\1|p' | tail -n 1)
    printf '%s' "${status:-000}"
    [ -n "$status" ]
    ;;
  *) exec wget -q -T 10 -O- "$url" ;;
esac
