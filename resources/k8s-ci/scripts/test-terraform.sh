#!/usr/bin/env bash
# Validates the Terraform, plans it with a mocked provider, then checks against a local
# HTTPS stand-in that the real provider sends nothing to a server it cannot verify. No
# shared backend and no Proxmox.
set -euo pipefail
cd "$(dirname "$0")/../src/provision"
. ../../../../packages/test-leftovers/leftovers.sh
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
export TF_DATA_DIR="$work/data"
server=""
trap '[ -z "$server" ] || kill "$server" || true; end_test_run' EXIT
terraform init -backend=false -input=false >/dev/null
terraform validate
terraform test

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 -addext "subjectAltName=IP:127.0.0.1" \
  -addext "extendedKeyUsage=serverAuth" -keyout "$work/tls.key" -out "$work/tls.crt" 2>/dev/null
python3 -I -c '
import http.server, ssl, sys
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
import os
os.rename(work + "/port.new", work + "/port")
server.serve_forever()
' "$work" &
server=$!
timeout 30 sh -c "until [ -s '$work/port' ]; do sleep 0.1; done"
: >"$work/requests"

# The provider itself, with a local state in place of the shared bucket.
mkdir "$work/config"
cp provision.tf "$work/config/"
printf 'terraform {\n  backend "local" {}\n}\n' >"$work/config/backend_override.tf"
cat >"$work/config/terraform.tfvars" <<VARS
pmApiUrl         = "https://127.0.0.1:$(cat "$work/port")/api2/json"
pmUsername       = "root@pam"
pmPassword       = "not-a-real-password"
targetNode       = "node-b"
vmId             = 30200
vmName           = "k8s-ci"
sourceTemplateId = 30201
diskStorage      = "tank-vm"
snippetStorage   = "local"
snippetName      = "k8s-ci-user.yaml"
ip               = "192.0.2.10/24"
gateway          = "192.0.2.1"
vlanTag          = 50
nameserver       = "192.0.2.1"
sshKey           = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
cores            = 12
cpuUnits         = 50
memoryMiB        = 24576
diskGiB          = 100
startupOrder     = 4
VARS
export TF_DATA_DIR="$work/config-data"
terraform -chdir="$work/config" init -input=false -plugin-dir="$work/data/providers" >/dev/null

if terraform -chdir="$work/config" plan -input=false -no-color >"$work/plan.log" 2>&1; then
  echo "FAIL - planned against a server with an unknown certificate" >&2
  exit 1
fi
if ! grep -q "x509" "$work/plan.log" || [ -s "$work/requests" ]; then
  cat "$work/plan.log" "$work/requests" >&2
  echo "FAIL - the provider did not stop at the certificate" >&2
  exit 1
fi
echo "PASS - nothing is sent to a server with an unknown certificate"

# Go reads SSL_CERT_FILE on Linux only; macOS asks its keychain. This shows that the
# refusal above was about trust and that a trusted certificate reaches the login.
if [ "$(uname)" = Linux ]; then
  SSL_CERT_FILE="$work/tls.crt" terraform -chdir="$work/config" plan -input=false -no-color >"$work/plan.log" 2>&1 || true
  if ! grep -q "^POST /api2/json/access/ticket" "$work/requests"; then
    cat "$work/plan.log" "$work/requests" >&2
    echo "FAIL - a trusted certificate did not reach the login" >&2
    exit 1
  fi
  echo "PASS - a trusted certificate reaches the login"
fi
