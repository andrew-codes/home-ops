#!/usr/bin/env bash
# The job that checks the VM's plan from a phone runs provision.tf with certificate checking on
# and trusts the cluster's CA through SSL_CERT_FILE (vm-plan-no-change.ts). This runs the real
# provider against a local HTTPS stand-in whose certificate a private CA signed, as Proxmox's
# is: without that CA it sends nothing, and with it the login arrives. No shared backend and no
# Proxmox. Linux only: Go reads SSL_CERT_FILE there, and macOS asks its keychain.
set -euo pipefail
if [ "$(uname)" != Linux ]; then
  echo "SKIP - the certificate check needs Linux, where the job runs"
  exit 0
fi
cd "$(dirname "$0")/.."
resource="$PWD"
. ../../packages/test-leftovers/leftovers.sh
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
server=""
trap '[ -z "$server" ] || kill "$server" || true; end_test_run' EXIT

# Root and server certificate with the extensions Go asks of each.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=stand-in cluster CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" \
  -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 -CA "$work/ca.crt" -CAkey "$work/ca.key" \
  -addext "basicConstraints=CA:FALSE" -addext "subjectAltName=IP:127.0.0.1" -addext "extendedKeyUsage=serverAuth" \
  -keyout "$work/tls.key" -out "$work/tls.crt" 2>/dev/null
python3 -I -c '
import http.server, os, ssl, sys
work = sys.argv[1]
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with open(work + "/requests", "a") as log:
            log.write(self.command + " " + self.path + "\n")
        self.send_error(401)
    do_POST = do_GET
    def log_message(self, *args):
        pass
server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(work + "/tls.crt", work + "/tls.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.handle_error = lambda *args: None
with open(work + "/port.new", "w") as port:
    port.write(str(server.server_port))
os.rename(work + "/port.new", work + "/port")
server.serve_forever()
' "$work" &
server=$!
timeout 30 sh -c "until [ -s '$work/port' ]; do sleep 0.1; done"
: >"$work/requests"

# The real configuration, with a local state in place of the shared bucket.
mkdir -p "$work/src/provision" "$work/src/deployment/vars"
cp "$resource/src/provision/provision.tf" "$work/src/provision/"
cp "$resource/src/deployment/vars/storage-network.yml" "$work/src/deployment/vars/"
printf 'terraform {\n  backend "local" {}\n}\n' >"$work/src/provision/backend_override.tf"
export TF_DATA_DIR="$work/data"
export TF_VAR_pmTlsInsecure=false
export TF_VAR_pmApiUrl="https://127.0.0.1:$(cat "$work/port")/api2/json"
export TF_VAR_pmUsername=root@pam TF_VAR_pmPassword=not-a-real-password
export TF_VAR_vmId=120144 TF_VAR_hostname=k8s-main TF_VAR_ip=192.0.2.10/24 TF_VAR_gateway=192.0.2.1
export TF_VAR_nameserver=192.0.2.1 TF_VAR_targetNode=node-b TF_VAR_sourceTemplateId=9001
export TF_VAR_sshKey="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
terraform -chdir="$work/src/provision" init -input=false >/dev/null

if terraform -chdir="$work/src/provision" plan -input=false -no-color >"$work/plan.log" 2>&1; then
  echo "FAIL - planned against a server with an unknown certificate" >&2
  exit 1
fi
if ! grep -q "x509" "$work/plan.log" || [ -s "$work/requests" ]; then
  cat "$work/plan.log" "$work/requests" >&2
  echo "FAIL - the provider did not stop at the certificate" >&2
  exit 1
fi
echo "PASS - nothing is sent to a server with an unknown certificate"

SSL_CERT_FILE="$work/ca.crt" terraform -chdir="$work/src/provision" plan -input=false -no-color >"$work/plan.log" 2>&1 || true
if ! grep -q "^POST /api2/json/access/ticket" "$work/requests"; then
  cat "$work/plan.log" "$work/requests" >&2
  echo "FAIL - the cluster CA did not let the login through" >&2
  exit 1
fi
echo "PASS - the cluster CA lets the login through"
