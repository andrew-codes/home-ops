#!/usr/bin/python3
"""Logs in to a Proxmox VE API as root@pam, only on a connection whose certificate is the expected one.

The settings come as JSON on standard input: host, port, fingerprint (the SHA-256 of the node's
API certificate, read over SSH) and, to log in, password; without it only the certificate is compared. The password is sent after the certificate on this
very connection matched, never to an unchecked peer. Prints one JSON object: peer_ok, status and
whether a ticket came back; never the password or the ticket.
"""
import hashlib
import http.client
import json
import ssl
import sys
import urllib.parse


def main():
    settings = json.load(sys.stdin)
    context = ssl.create_default_context()
    # The cluster's certificate is its own: the fingerprint below is the trust anchor.
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    result = {"peer_ok": False, "status": 0, "ticket": False}
    try:
        connection = http.client.HTTPSConnection(settings["host"], int(settings["port"]), timeout=10, context=context)
        connection.connect()
        der = connection.sock.getpeercert(binary_form=True)
        served = ":".join("%02X" % byte for byte in hashlib.sha256(der).digest())
        if served == str(settings["fingerprint"]).upper():
            result["peer_ok"] = True
        # Without a password only the certificate is compared.
        if result["peer_ok"] and "password" in settings:
            body = urllib.parse.urlencode({"username": "root@pam", "password": settings["password"]})
            connection.request("POST", "/api2/json/access/ticket", body, {"Content-Type": "application/x-www-form-urlencoded"})
            response = connection.getresponse()
            result["status"] = response.status
            try:
                result["ticket"] = bool(json.loads(response.read())["data"]["ticket"])
            except (ValueError, KeyError, TypeError):
                pass
        connection.close()
    except (OSError, ssl.SSLError, http.client.HTTPException):
        pass
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
