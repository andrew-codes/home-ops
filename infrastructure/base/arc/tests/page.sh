#!/bin/sh
# A stand-in for the pages the boundary probe reads, run by nc -e for each
# connection: it reads the request up to its blank line and answers with the
# file named by $1, under the header lines in the file named by $2 when there
# is one, with the status in $3, 200 OK without it. Reading the whole request
# first means the connection closes with nothing unread, which would otherwise
# end it with a reset.
cr=$(printf '\r')
while IFS= read -r line; do
  [ -z "${line%"$cr"}" ] && break
done
printf 'HTTP/1.0 %s\r\nContent-Type: text/plain\r\n' "${3:-200 OK}"
if [ -n "${2:-}" ] && [ -e "$2" ]; then
  while IFS= read -r header; do printf '%s\r\n' "$header"; done <"$2"
fi
printf '\r\n'
cat "$1"
