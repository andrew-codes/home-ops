#!/usr/bin/env bash
# Every run that plans or applies the VM logs in to the Proxmox API with the administrator
# password, so provision.tf has the provider check the certificate first. This runs the real
# provider against local HTTPS stand-ins whose certificates one private CA signed, as Proxmox's
# are: a login arrives only at the server whose own certificate the computer trusts and which
# lists the address. No shared backend and no Proxmox.
set -euo pipefail
cd "$(dirname "$0")/.."
resource="$PWD"
. ../../packages/test-leftovers/leftovers.sh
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
import http.server, os, ssl, sys
work, node = sys.argv[1:]
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with open(work + "/" + node + ".requests", "a") as log:
            log.write(self.command + " " + self.path + "\n")
        self.send_error(401)
    do_POST = do_GET
    def log_message(self, *args):
        pass
server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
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
  timeout 30 sh -c "until [ -s '$work/$node.port' ]; do sleep 0.1; done"
done

# The real configuration, with a local state in place of the shared bucket.
mkdir -p "$work/src/provision" "$work/src/deployment/vars"
cp "$resource/src/provision/provision.tf" "$work/src/provision/"
cp "$resource/src/deployment/vars/storage-network.yml" "$work/src/deployment/vars/"
printf 'terraform {\n  backend "local" {}\n}\n' >"$work/src/provision/backend_override.tf"
export TF_DATA_DIR="$work/data"
export TF_VAR_pmUsername=root@pam TF_VAR_pmPassword=not-a-real-password
export TF_VAR_vmId=120144 TF_VAR_hostname=k8s-main TF_VAR_ip=192.0.2.10/24 TF_VAR_gateway=192.0.2.1
export TF_VAR_nameserver=192.0.2.1 TF_VAR_targetNode=node-b TF_VAR_sourceTemplateId=9001
export TF_VAR_sshKey="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"

# $1 names the stand-in, and what follows is the environment of the plan. The stand-in answers
# every login with 401, so no plan succeeds.
plan() {
  local server="$1"
  shift
  : >"$work/$server.requests"
  if env "$@" TF_VAR_pmApiUrl="https://127.0.0.1:$(cat "$work/$server.port")/api2/json" \
    terraform -chdir="$work/src/provision" plan -input=false -no-color >"$work/plan.log" 2>&1; then
    echo "FAIL - planned against the stand-in $server" >&2
    exit 1
  fi
}
fail() {
  cat "$work/plan.log" "$work/$1.requests" >&2
  echo "FAIL - $2" >&2
  exit 1
}
refused() {
  plan "$@"
  grep -q "x509" "$work/plan.log" || fail "$1" "the provider did not stop at the certificate of $1 ($*)"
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
  refused "$server"
done
echo "PASS - nothing is sent to a server with an unknown certificate"

[ "$(uname)" = Linux ] || exit 0
for trusted in node other elsewhere; do
  for server in node other elsewhere; do
    if [ "$trusted" = "$server" ] && [ "$server" != elsewhere ]; then
      plan "$server" SSL_CERT_FILE="$work/$trusted.crt"
      grep -q "^POST /api2/json/access/ticket" "$work/$server.requests" ||
        fail "$server" "the trusted certificate of $server did not let the login through"
    else
      refused "$server" SSL_CERT_FILE="$work/$trusted.crt"
    fi
  done
done
echo "PASS - a trusted certificate lets the login through, to no other server of its CA and no other address"
