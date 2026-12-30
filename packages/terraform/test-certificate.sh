#!/usr/bin/env bash
# test-certificate.sh <project folder> [file under src that its provision.tf reads]...
#
# Every run that plans or applies a guest logs in to the Proxmox API with the administrator
# password, so each project's src/provision/provision.tf has the provider check the certificate
# first. This runs the real provider on that configuration against local HTTPS stand-ins whose
# certificates one private CA signed, as Proxmox's are: a login arrives only at the server whose own
# certificate the computer trusts and which lists the address, for a plan and again when a saved
# plan is applied. The caller exports TF_VAR_* for every variable of its configuration except the
# three the provider logs in with and its address. No shared backend and no Proxmox.
set -euo pipefail
resource="$(cd "$1" && pwd)"
shift
. "$(dirname "${BASH_SOURCE[0]}")/../test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
servers=()
trap 'for server in "${servers[@]}"; do kill "$server" || true; done; end_test_run' EXIT

# A CA and three server certificates it signed, with the extensions Proxmox gives a node's. Two
# list the stand-ins' address, and `elsewhere` lists another.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=stand-in cluster CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" \
  -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
serial=1
for node in node other elsewhere; do
  address=127.0.0.1
  [ "$node" != elsewhere ] || address=192.0.2.10
  serial=$((serial + 1))
  printf 'basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:%s\n' "$address" >"$work/$node.ext"
  openssl req -new -newkey rsa:2048 -nodes -subj /CN=stand-in -keyout "$work/$node.key" -out "$work/$node.csr" 2>/dev/null
  openssl x509 -req -in "$work/$node.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -set_serial "$serial" -days 1 \
    -extfile "$work/$node.ext" -out "$work/$node.crt" 2>/dev/null
  python3 -I -c '
import http.server, json, os, ssl, sys
work, node = sys.argv[1:]
# What the provider asks for before it plans a new VM: a ticket, its user and what that user may do.
allowed = """Datastore.AllocateSpace Datastore.Audit Pool.Allocate Pool.Audit Sys.Audit Sys.Console Sys.Modify
VM.Allocate VM.Audit VM.Clone VM.Config.CDROM VM.Config.CPU VM.Config.Cloudinit VM.Config.Disk VM.Config.HWType
VM.Config.Memory VM.Config.Network VM.Config.Options VM.Migrate VM.PowerMgmt""".split()
answers = {"/api2/json/access/ticket": {"username": "root@pam", "ticket": "PVE:stand-in", "CSRFPreventionToken": "stand-in"},
           "/api2/json/access/users": [{"userid": "root@pam", "enable": 1, "expire": 0}],
           "/api2/json/access/permissions": {"/": dict.fromkeys(allowed, 1)}}
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with open(work + "/" + node + ".requests", "a") as log:
            log.write(self.command + " " + self.path + "\n")
        self.rfile.read(int(self.headers.get("content-length") or 0))
        answer = answers.get(self.path.split("?")[0])
        if answer is None:
            return self.send_error(501)
        body = json.dumps({"data": answer}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    do_POST = do_GET
    def log_message(self, *args):
        pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(work + "/" + node + ".crt", work + "/" + node + ".key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.handle_error = lambda *args: None
with open(work + "/" + node + ".port.new", "w") as port:
    port.write(str(server.server_port))
os.rename(work + "/" + node + ".port.new", work + "/" + node + ".port")
server.serve_forever()
' "$work" "$node" &
  servers+=($!)
  # No `timeout` here: macOS has none.
  tries=0
  until [ -s "$work/$node.port" ]; do
    tries=$((tries + 1))
    [ "$tries" -le 300 ] || { echo "FAIL - the stand-in $node did not start" >&2; exit 1; }
    sleep 0.1
  done
done

# The real configuration, with a local state in place of the shared bucket. Only the files named:
# a clone's own src also holds what Terraform loads by itself (tfvars, override files), which would
# outrank the stand-ins.
for file in provision/provision.tf "$@"; do
  mkdir -p "$work/src/$(dirname "$file")"
  cp "$resource/src/$file" "$work/src/$file"
done
# Nor may the caller's shell add arguments, pick a workspace, swap the provider or, through the
# provider's PM_* defaults, add a token, a header or a proxy of its own.
unset TF_WORKSPACE "${!TF_CLI_ARGS@}" "${!PM_@}"
export TF_CLI_CONFIG_FILE="$work/terraformrc"
: >"$TF_CLI_CONFIG_FILE"
printf 'terraform {\n  backend "local" {}\n}\n' >"$work/src/provision/backend_override.tf"
export TF_DATA_DIR="$work/data"
export TF_VAR_pmUsername=root@pam TF_VAR_pmPassword=not-a-real-password

scheme=https
# $1 names the stand-in, $2 the one whose certificate the computer trusts, or nothing. The rest is
# the Terraform command.
run() {
  local server="$1" trusted="$2" command="$3"
  shift 3
  : >"$work/$server.requests"
  env ${trusted:+SSL_CERT_FILE="$work/$trusted.crt"} \
    TF_VAR_pmApiUrl="$scheme://127.0.0.1:$(cat "$work/$server.port")/api2/json" \
    terraform -chdir="$work/src/provision" "$command" -input=false -no-color "$@" >"$work/run.log" 2>&1
}
fail() {
  cat "$work/run.log" "$work/$1.requests" >&2
  echo "FAIL - $2" >&2
  exit 1
}
accepted() {
  run "$@" || fail "$1" "the trusted certificate of $1 did not let the run through ($*)"
  grep -q "^POST /api2/json/access/ticket" "$work/$1.requests" || fail "$1" "$1 got no login ($*)"
}
refused() {
  ! run "$@" || fail "$1" "went on with $1 ($*)"
  grep -q "x509" "$work/run.log" || fail "$1" "the provider did not stop at the certificate of $1 ($*)"
  [ ! -s "$work/$1.requests" ] || fail "$1" "$1 was sent a request ($*)"
}

# Go reads SSL_CERT_FILE on Linux only, and macOS asks its keychain, so only the refusals of
# certificates nobody trusts run there.
if [ "$(uname)" = Linux ]; then
  # init downloads the provider from the public registry, so it also shows that the public
  # certificates stay trusted beside SSL_CERT_FILE.
  SSL_CERT_FILE="$work/node.crt" terraform -chdir="$work/src/provision" init -input=false >/dev/null
  echo "PASS - public certificates stay trusted"
else
  terraform -chdir="$work/src/provision" init -input=false >/dev/null
fi

for server in node other elsewhere; do
  refused "$server" "" plan
done
echo "PASS - nothing is sent to a server with an unknown certificate"

# The stand-in speaks TLS, so a login over http cannot show in its log: the URL itself is refused.
! scheme=http run node "" plan || fail node "planned over http"
grep -q "must start with https://" "$work/run.log" || fail node "http was not refused for what it is"
echo "PASS - an address without TLS is refused"

[ "$(uname)" = Linux ] || exit 0
for trusted in node other elsewhere; do
  for server in node other elsewhere; do
    if [ "$trusted" = "$server" ] && [ "$server" != elsewhere ]; then
      accepted "$server" "$trusted" plan
    else
      refused "$server" "$trusted" plan
    fi
  done
done
echo "PASS - a trusted certificate lets the login through, to no other server of its CA and no other address"

# An apply starts the provider again, so it signs in again.
accepted node node plan -out="$work/saved.plan"
refused node other apply "$work/saved.plan"
echo "PASS - applying a saved plan checks the certificate again"
