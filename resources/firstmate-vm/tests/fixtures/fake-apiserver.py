"""A stand-in Kubernetes API server for tests/test_keyring_credential.py.

It answers only `kubectl auth whoami` (POST /apis/authentication.k8s.io/v1/selfsubjectreviews):
the named service account when the request carries the expected bearer token, 401 otherwise.
Usage: fake-apiserver.py <port> <cert.pem> <key.pem> <expected token file>
"""

import http.server
import json
import ssl
import sys

port, cert, key, token_file = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
expected = "Bearer " + open(token_file).read().strip()
SERVICE_ACCOUNT = "system:serviceaccount:default:firstmate"


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path != "/apis/authentication.k8s.io/v1/selfsubjectreviews" or self.headers.get("Authorization") != expected:
            status, body = 401, {"kind": "Status", "apiVersion": "v1", "status": "Failure", "reason": "Unauthorized", "code": 401}
        else:
            status = 201
            body = {
                "kind": "SelfSubjectReview",
                "apiVersion": "authentication.k8s.io/v1",
                "status": {"userInfo": {"username": SERVICE_ACCOUNT}},
            }
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


server = http.server.HTTPServer(("127.0.0.1", port), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(cert, key)
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
