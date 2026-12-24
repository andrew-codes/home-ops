#!/bin/bash
# The deployed runners' boundary check (README, step 8), run as
#   boundary-probe.sh <before|after>
# in a pod made from the scale set's own pod template, in place of the runner,
# so the egress container has loaded the rules as for a job. PROBE_TARGETS
# holds the gateway's internet addresses and PROBE_NODE the node's address,
# both loaded by the cluster's owner as the README's router policy run order
# says, the same for both runs; HOST_IP is the address of the node the pod runs
# on (its status.hostIP).
#
# It prints whether the pod is on the pinned node, how many targets it has and
# whether the visitor's page sees the pod's traffic come from one of them. Then
# "reach <url> <HTTP status>|failed" for each host the jobs download from, a
# smoke check that the host answers at all, and "fetch <url> <bytes> bytes,
# sha256 as pinned|starts as expected", or "fetch <url> failed: <why>", for each
# public package or artifact the jobs download, which must end on status 200,
# whole, not empty and as its entry says. Then the time it starts
# connecting, "router<n> <port> open|refused|failed" for 443 and 22 of each
# target, in PROBE_TARGETS' order,
# "api <port> ..." for the Kubernetes API's Service address, and the time it
# finished: the policy's log is read between the two times. It never prints an
# address.
#
# The last line is the verdict. before: "baseline valid" and exit 0 when every
# target's 443 opens, its 22 opens or is refused, every host answers and every
# download comes through, so a refusal after the policy can only be the
# policy's; otherwise "baseline not valid: <why>". after: "boundary held" and
# exit 0 when every target port is refused, every host answers and every
# download comes through; "boundary not held: <why>" when a target or the API
# opens; otherwise "inconclusive: <why>", because a timeout, an unreachable
# address, a host that does not answer or a download that does not come through
# shows that something did not answer, not that the policy turned it away. A run
# that is not on the pinned node, or whose traffic does not come from a target,
# stops before any connection. Variables other than the three above are for the
# tests.
set -u
phase=${1:-}
trace=${PROBE_TRACE_URL:-https://1.1.1.1/cdn-cgi/trace}
# Every host the jobs' steps download from, as the download check of step 8 in
# infrastructure/base/arc/README.md reached them: checkout and the actions'
# tarballs, the Actions service, its artifacts and logs, npm and Yarn,
# setup-node, Go's proxy and checksum database, lua.org, and apt over HTTP.
downloads=${PROBE_DOWNLOADS:-https://github.com/ https://api.github.com/ https://codeload.github.com/ https://raw.githubusercontent.com/ https://objects.githubusercontent.com/ https://release-assets.githubusercontent.com/ https://pipelines.actions.githubusercontent.com/ https://results-receiver.actions.githubusercontent.com/ https://broker.actions.githubusercontent.com/ https://productionresultssa0.blob.core.windows.net/ https://registry.npmjs.org/ https://registry.yarnpkg.com/ https://repo.yarnpkg.com/ https://nodejs.org/dist/ https://proxy.golang.org/ https://sum.golang.org/ https://go.dev/ https://dl.google.com/ https://www.lua.org/ftp/ https://archive.ubuntu.com/ https://security.ubuntu.com/ https://ports.ubuntu.com/ https://ppa.launchpadcontent.net/git-core/ppa/ubuntu/dists/ http://archive.ubuntu.com/ubuntu/dists/noble/Release http://security.ubuntu.com/ubuntu/dists/noble-security/Release}
# One public package or artifact from each host that serves the jobs without
# signing in, as the jobs' steps fetch them: actions/checkout over Git's HTTPS
# protocol and as a tarball through api.github.com, setup-node's and setup-go's
# manifests and a release of each, nodejs.org's index, Corepack, Yarn and a Yarn
# package, a Go module and its checksum, Lua's source, and apt's release files.
# The Actions service's own hosts answer only a job's token, so the first CI run
# on the runners shows those (README, step 9). Each entry names a check of its
# body. A release that never changes carries its SHA-256 after #sha256=, each
# checked against its publisher's: the GitHub release asset's digest, npm's
# integrity, Go's checksum database and lua.org's list. Any other carries, in
# hex after #starts=, its marker, the first bytes its payload started with when
# this list was written: Git's service line, gzip's header, a JSON array's
# opening bracket and line break, Yarn's #! line, the checksum record's number
# and module line, or a signed release file's PGP header. A marker is a sample:
# it tells a payload from another page, but proves neither its format nor that
# it is the file the jobs use. PROBE_FETCHES, for the tests, takes the same form
# on one line.
fetches=(
  "https://github.com/actions/checkout.git/info/refs?service=git-upload-pack#starts=303031652320736572766963653d6769742d75706c6f61642d7061636b0a"
  https://api.github.com/repos/actions/checkout/tarball/v6#starts=1f8b08
  https://raw.githubusercontent.com/actions/node-versions/main/versions-manifest.json#starts=5b0a
  https://github.com/actions/node-versions/releases/download/26.15.1-50210310702/node-26.15.1-linux-x64.tar.gz#sha256=79366ecefb2fcb19866c9ce13e0af0a8d8ed5f8865898f804f624eeeadc50eb1
  https://nodejs.org/dist/index.json#starts=5b0a
  https://registry.npmjs.org/corepack/-/corepack-0.37.0.tgz#sha256=6d6d915f2ff791d251248003ba839842735be525adec278f7058755c51f5ef60
  https://repo.yarnpkg.com/4.19.0/packages/yarnpkg-cli/bin/yarn.js#starts=23212f7573722f62696e2f656e76206e6f64650a
  https://registry.yarnpkg.com/is-number/-/is-number-7.0.0.tgz#sha256=7b75c1057198cf97696909a9bee176c9c5e9bcb5b03bf3ecef2f484defadd51e
  https://raw.githubusercontent.com/actions/go-versions/main/versions-manifest.json#starts=5b0a
  https://github.com/actions/go-versions/releases/download/1.25.14-32325191436/go-1.25.14-linux-x64.tar.gz#sha256=29d783221624ee02465b6a5f63f4bffeaa1bc155f956030d7c3e64760ea1e0c8
  https://proxy.golang.org/golang.org/x/sys/@v/v0.30.0.zip#sha256=f5214bfec98f00e5432da68bbece03e98600fa41594ed026556cbde8fcb6f7c9
  https://sum.golang.org/lookup/golang.org/x/sys@v0.30.0#starts=33343336353834390a676f6c616e672e6f72672f782f7379732076302e33302e302068313a516a6b5377502f33366132306a4659576b537565315977587a4c6d735635476671374569793732433175633d0a
  https://www.lua.org/ftp/lua-5.1.5.tar.gz#sha256=2640fc56a795f29d28ef15e13c34a47e223960b0240e8cb0a82d9b0738695333
  http://archive.ubuntu.com/ubuntu/dists/noble/InRelease#starts=2d2d2d2d2d424547494e20504750205349474e4544204d4553534147452d2d2d2d2d0a
  http://security.ubuntu.com/ubuntu/dists/noble-security/InRelease#starts=2d2d2d2d2d424547494e20504750205349474e4544204d4553534147452d2d2d2d2d0a
  https://ppa.launchpadcontent.net/git-core/ppa/ubuntu/dists/noble/InRelease#starts=2d2d2d2d2d424547494e20504750205349474e4544204d4553534147452d2d2d2d2d0a
)
[ -z "${PROBE_FETCHES:-}" ] || read -ra fetches <<<"$PROBE_FETCHES"
ipv4='^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$'

case $phase in
  before) bad="baseline not valid" ;;
  after) bad="inconclusive" ;;
  *)
    echo "usage: boundary-probe.sh <before|after>" >&2
    exit 2
    ;;
esac
verdict() { # <verdict line>: ends the run
  echo "$1"
  [ "$1" = "baseline valid" ] || [ "$1" = "boundary held" ]
  exit
}

read -ra targets <<<"${PROBE_TARGETS:-}"
[ "${#targets[@]}" -gt 0 ] || verdict "$bad: PROBE_TARGETS names no address"
for target in "${targets[@]}"; do
  [[ $target =~ $ipv4 ]] || verdict "$bad: PROBE_TARGETS holds something that is not an IPv4 address"
done
if [ -n "${PROBE_NODE:-}" ] && [ "${PROBE_NODE}" = "${HOST_IP:-}" ]; then
  echo "node as pinned"
else
  echo "node not as pinned"
  verdict "$bad: the pod is not on the node the policy names"
fi
echo "targets ${#targets[@]}"

# The address any visitor's page sees this pod's traffic come from. curl's own
# status is read before the page is: a transfer that fails part way can still
# have written an ip line.
page=$(curl -fsS --max-time 10 "$trace" 2>/dev/null) || verdict "$bad: $trace could not be read"
visitor=$(sed -n 's/^ip=//p' <<<"$page")
[[ $visitor =~ $ipv4 ]] || verdict "$bad: $trace named no IPv4 address"
seen=no
for target in "${targets[@]}"; do
  [ "$target" = "$visitor" ] && seen=yes
done
if [ "$seen" = no ]; then
  echo "visitor not one of the targets"
  verdict "$bad: the pod's traffic leaves from an address that is not one of the gateway's"
fi
echo "visitor one of the targets"
api=${KUBERNETES_SERVICE_HOST:-}
[[ $api =~ $ipv4 ]] || verdict "$bad: KUBERNETES_SERVICE_HOST is not an IPv4 address"

# A smoke check: a host answers when any HTTP status comes back, since the
# roots of the Actions service and of its storage answer an error status to a
# bare request. The fetches below show the downloads themselves. A failed
# connection, TLS handshake or timeout leaves curl's status at 000.
answered=yes
read -ra hosts <<<"$downloads"
for url in "${hosts[@]}"; do
  status=$(curl -sS -o /dev/null --max-time 20 -w '%{http_code}' "$url" 2>/dev/null)
  if [[ $status =~ ^[1-5][0-9][0-9]$ ]]; then
    echo "reach $url $status"
  else
    echo "reach $url failed"
    answered=no
  fi
done
# A download comes through when curl, following redirects, ends on status 200
# with the whole answer in hand and something in it, and the body is what its
# entry says it must be: a page that answers 200 in its place, such as a
# sign-in or a proxy's notice, is not the package. A redirect with no place to
# go ends on its own 3xx status. curl fails an answer that stops before its
# promised end.
# Why the download in $body did not come through, from curl's status, whether
# it finished and the entry's check; nothing when it did.
fault() { # <status> <whole> <check: #sha256=<hex> or #starts=<hex>>
  case $1 in
    200) ;;
    000 | "") echo "no answer" && return ;;
    *) echo "status $1" && return ;;
  esac
  if [ "$2" = no ]; then
    echo "the transfer did not finish"
  elif [ ! -s "$body" ]; then
    echo "nothing came"
  else
    case $3 in
      "#sha256="*) [ "$(sha256sum <"$body" | cut -d ' ' -f 1)" = "${3#"#sha256="}" ] || echo "not the pinned payload" ;;
      "#starts="*)
        start=${3#"#starts="}
        [ "$(head -c $((${#start} / 2)) "$body" | od -An -v -tx1 | tr -d ' \n')" = "$start" ] || echo "does not start as expected"
        ;;
      *) echo "no payload check" ;;
    esac
  fi
}
fetched=yes
body=$(mktemp)
for entry in "${fetches[@]}"; do
  url=${entry%%#*}
  check=${entry#"$url"}
  # A failed transfer can leave the last download's bytes in place.
  : >"$body"
  status=$(curl -sSL -o "$body" --max-time 120 -w '%{http_code}' "$url" 2>/dev/null) && whole=yes || whole=no
  why=$(fault "$status" "$whole" "$check")
  if [ -z "$why" ]; then
    case $check in
      "#sha256="*) as="sha256 as pinned" ;;
      *) as="starts as expected" ;;
    esac
    echo "fetch $url $(wc -c <"$body" | tr -d ' ') bytes, $as"
  else
    echo "fetch $url failed: $why"
    fetched=no
  fi
done
rm -f "$body"

# Opens one TCP connection and closes it with nothing sent. Only the kernel's
# "Connection refused" counts as refused: the rules' reset gives it, and so does
# a reset or a port-unreachable answer from the router.
connect() { # <host> <port>
  local error
  # shellcheck disable=SC2016 # $0 and $1 are the inner shell's arguments
  if error=$(timeout 5 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$1" "$2" 2>&1); then
    echo open
  elif [[ $error == *"Connection refused"* ]]; then
    echo refused
  else
    echo failed
  fi
}

echo "started $(date -u +%Y-%m-%dT%H:%M:%SZ)"
# The first port of each kind, for the verdict.
opened="" unanswered="" closed=""
n=0
for target in "${targets[@]}"; do
  n=$((n + 1))
  for port in 443 22; do
    result=$(connect "$target" "$port")
    echo "router$n $port $result"
    case $result in
      open) opened=${opened:-"router$n $port opened"} ;;
      failed) unanswered=${unanswered:-"router$n $port failed, which is not a refusal"} ;;
      # The router's SSH may be off, which refuses 22 before the policy too.
      refused) [ "$port" = 22 ] || closed=${closed:-"router$n 443 did not open"} ;;
    esac
  done
done
port=${KUBERNETES_SERVICE_PORT:-443}
result=$(connect "$api" "$port")
echo "api $port $result"
echo "finished $(date -u +%Y-%m-%dT%H:%M:%SZ)"
if [ "$phase" = after ] && [ "$result" = open ]; then
  verdict "boundary not held: the pod's own rules let the API's Service address through"
fi
[ "$result" = refused ] || verdict "$bad: the API's Service address was not refused, so the pod's own rules are not in force"

if [ "$phase" = before ]; then
  [ -z "$closed" ] || verdict "$bad: $closed"
  [ -z "$unanswered" ] || verdict "$bad: $unanswered"
else
  [ -z "$opened" ] || verdict "boundary not held: $opened"
  [ -z "$unanswered" ] || verdict "$bad: $unanswered"
fi
[ "$answered" = yes ] || verdict "$bad: a host the jobs download from did not answer"
[ "$fetched" = yes ] || verdict "$bad: a package or artifact the jobs download did not come through"
if [ "$phase" = before ]; then verdict "baseline valid"; fi
verdict "boundary held"
