#!/usr/bin/env python3
"""Writes the exit node's tunnel metrics for node_exporter's textfile collector.

Runs on the Tailscale LXC (apps/tailscale) from a systemd timer. It writes two
files into the textfile directory, which node_exporter serves on :9100:

  tailscaled.prom          `tailscale metrics write`: tailscaled's own client
                           metrics (bytes and packets by path, dropped packets,
                           home DERP region, health messages).
  tailscale-exitnode.prom  what tailscaled does not export, built here:
                             - per peer: online, and the path it uses right now
                               (direct, derp, idle or offline) with its DERP
                               region, from `tailscale status --json`
                             - the DNS forward errors and the DERP route removals
                               tailscaled logged in the last five minutes, from
                               its journal

The window counts are gauges over a fixed five minutes, not counters, because the
journal is the only place tailscaled reports these two events.

Standard library only, so the LXC needs nothing installed for it.
"""

import calendar
import json
import os
import re
import subprocess
import sys
import time

TEXTFILE_DIR = "/var/lib/prometheus/node-exporter"
WINDOW = "5 minutes ago"

# Lines tailscaled logs, as seen on the exit node:
#   peerapi: handleDNS fwd error: waiting for response or error from [10.2.0.130:53]: context canceled
#   magicsock: derp-16 does not know about peer [SphnB], removing route
DNS_FORWARD_ERROR = re.compile(r"handleDNS fwd error")
ROUTE_REMOVAL = re.compile(r"does not know about peer \[[^\]]+\], removing route")

ZERO_TIME = "0001-01-01T00:00:00Z"


def label_value(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def labels(**pairs):
    return "{" + ",".join(f'{k}="{label_value(v)}"' for k, v in pairs.items()) + "}"


def peer_name(peer):
    dns_name = peer.get("DNSName") or ""
    return dns_name.split(".")[0] or peer.get("HostName") or "unknown"


def peer_path(peer):
    """direct: a UDP path to the peer. derp: relayed and passing traffic.
    idle: no direct path and nothing recent. offline: the control plane says so."""
    if not peer.get("Online"):
        return "offline"
    if peer.get("CurAddr"):
        return "direct"
    if peer.get("Active") and peer.get("Relay"):
        return "derp"
    return "idle"


def handshake_seconds(peer):
    value = peer.get("LastHandshake") or ZERO_TIME
    if value == ZERO_TIME:
        return 0
    try:
        return calendar.timegm(time.strptime(value[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        return 0


def status_metrics(status):
    """Prometheus text lines for `tailscale status --json` output."""
    lines = [
        "# HELP tailscale_backend_running 1 when tailscaled's backend state is Running.",
        "# TYPE tailscale_backend_running gauge",
        f"tailscale_backend_running {1 if status.get('BackendState') == 'Running' else 0}",
        "# HELP tailscale_peer_online 1 when the control plane reports the peer online.",
        "# TYPE tailscale_peer_online gauge",
    ]
    peers = sorted(
        (status.get("Peer") or {}).values(), key=lambda p: (peer_name(p), p.get("OS", ""))
    )
    for peer in peers:
        lines.append(
            "tailscale_peer_online"
            + labels(peer=peer_name(peer), os=peer.get("OS") or "unknown")
            + f" {1 if peer.get('Online') else 0}"
        )
    lines += [
        "# HELP tailscale_peer_path 1 for the path the peer uses now: direct, derp, idle (no direct path, no recent traffic) or offline. derp_region is the peer's home DERP region.",
        "# TYPE tailscale_peer_path gauge",
    ]
    for peer in peers:
        lines.append(
            "tailscale_peer_path"
            + labels(
                peer=peer_name(peer),
                os=peer.get("OS") or "unknown",
                path=peer_path(peer),
                derp_region=peer.get("Relay") or "none",
            )
            + " 1"
        )
    lines += [
        "# HELP tailscale_peer_rx_bytes_total Bytes received from the peer since tailscaled started.",
        "# TYPE tailscale_peer_rx_bytes_total counter",
    ]
    for peer in peers:
        lines.append(
            "tailscale_peer_rx_bytes_total"
            + labels(peer=peer_name(peer), os=peer.get("OS") or "unknown")
            + f" {int(peer.get('RxBytes') or 0)}"
        )
    lines += [
        "# HELP tailscale_peer_tx_bytes_total Bytes sent to the peer since tailscaled started.",
        "# TYPE tailscale_peer_tx_bytes_total counter",
    ]
    for peer in peers:
        lines.append(
            "tailscale_peer_tx_bytes_total"
            + labels(peer=peer_name(peer), os=peer.get("OS") or "unknown")
            + f" {int(peer.get('TxBytes') or 0)}"
        )
    lines += [
        "# HELP tailscale_peer_last_handshake_timestamp_seconds Unix time of the last WireGuard handshake with the peer, 0 when there has been none.",
        "# TYPE tailscale_peer_last_handshake_timestamp_seconds gauge",
    ]
    for peer in peers:
        lines.append(
            "tailscale_peer_last_handshake_timestamp_seconds"
            + labels(peer=peer_name(peer), os=peer.get("OS") or "unknown")
            + f" {handshake_seconds(peer)}"
        )
    return lines


def journal_metrics(journal_text):
    """Prometheus text lines counting the two events in a journal excerpt."""
    dns_errors = 0
    route_removals = 0
    for line in journal_text.splitlines():
        if DNS_FORWARD_ERROR.search(line):
            dns_errors += 1
        if ROUTE_REMOVAL.search(line):
            route_removals += 1
    return [
        "# HELP tailscale_dns_forward_errors_5m DNS queries the exit node could not forward in the last five minutes (peerapi handleDNS fwd error).",
        "# TYPE tailscale_dns_forward_errors_5m gauge",
        f"tailscale_dns_forward_errors_5m {dns_errors}",
        "# HELP tailscale_derp_route_removals_5m DERP route removals tailscaled logged in the last five minutes (magicsock: derp does not know about peer, removing route).",
        "# TYPE tailscale_derp_route_removals_5m gauge",
        f"tailscale_derp_route_removals_5m {route_removals}",
    ]


def ok_metric(source, ok):
    return f'tailscale_textfile_source_ok{{source="{source}"}} {1 if ok else 0}'


def run(command):
    return subprocess.run(command, check=True, capture_output=True, text=True, timeout=20).stdout


def write_atomically(path, text):
    # node_exporter only reads *.prom, so a dot-prefixed temp name is never read half written.
    temp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".tmp")
    with open(temp, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.chmod(temp, 0o644)
    os.replace(temp, path)


def main(textfile_dir=TEXTFILE_DIR):
    lines = []
    results = {}

    try:
        lines += status_metrics(json.loads(run(["tailscale", "status", "--json"])))
        results["status"] = True
    except (OSError, subprocess.SubprocessError, ValueError):
        lines += [
            "# HELP tailscale_backend_running 1 when tailscaled's backend state is Running.",
            "# TYPE tailscale_backend_running gauge",
            "tailscale_backend_running 0",
        ]
        results["status"] = False

    try:
        lines += journal_metrics(
            run(["journalctl", "-u", "tailscaled", "--since", WINDOW, "-o", "cat", "--no-pager"])
        )
        results["journal"] = True
    except (OSError, subprocess.SubprocessError):
        results["journal"] = False

    # tailscaled's own metrics. The CLI writes the file itself; it goes to a temp
    # name first for the same reason as above.
    metrics_target = os.path.join(textfile_dir, "tailscaled.prom")
    metrics_temp = os.path.join(textfile_dir, ".tailscaled.prom.tmp")
    try:
        run(["tailscale", "metrics", "write", metrics_temp])
        os.chmod(metrics_temp, 0o644)
        os.replace(metrics_temp, metrics_target)
        results["metrics"] = True
    except (OSError, subprocess.SubprocessError):
        for stale in (metrics_temp, metrics_target):
            try:
                os.remove(stale)
            except FileNotFoundError:
                pass
        results["metrics"] = False

    lines += [
        "# HELP tailscale_textfile_source_ok 1 when the last run could read the source (status, journal, metrics).",
        "# TYPE tailscale_textfile_source_ok gauge",
    ]
    lines += [ok_metric(source, ok) for source, ok in sorted(results.items())]
    write_atomically(os.path.join(textfile_dir, "tailscale-exitnode.prom"), "\n".join(lines) + "\n")
    return 0 if all(results.values()) else 1


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:2]))
