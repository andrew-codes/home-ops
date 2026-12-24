#!/usr/bin/env python3
# Checks every paused image and CVE pair of CriticalImageFinding (captain's alerts answer: pause, HOO-847 part 4).
# PAIRS are typed from the live metric (trivy_vulnerability_id, Critical with a fixed version, read 2026-12-24),
# not read from the rule, so a list edited in the rule and not reviewed fails here.
# before: each listed pair is quiet, and each paused image still fires for a CVE that another paused image lists.
# after: each listed pair fires. test-trivy-rules.sh runs this file with the dates replaced by a stand-in threshold.
import json
import sys

mode = sys.argv[1] if len(sys.argv) > 1 else ""
if mode not in ("before", "after"):
    raise SystemExit("usage: test-trivy-pairs.py before|after")
before = mode == "before"

# The four newer findings (CVE-2026-115490, CVE-2026-116375 and CVE-2026-123158 on Home Assistant, CVE-2026-123158
# on kustomize-controller) come from the December 24 scans (Home Assistant 2026.12.2, 2026.12.3 and dev; kustomize v1.9.5),
# not from the live metric. They use the tag the other pairs of their image use, so each image keeps one tag here.
PAIRS = [
    ("ghcr.io", "flannel-io/flannel", "v0.26.4", "CVE-2025-68121", "1.24.13, 1.25.7, 1.26.0-rc.3"),
    ("ghcr.io", "flannel-io/flannel", "v0.26.4", "CVE-2026-111497", "1.2.1-r0"),
    ("ghcr.io", "flannel-io/flannel", "v0.26.4", "CVE-2026-31789", "3.5.6-r0"),
    ("ghcr.io", "flannel-io/flannel", "v0.26.4", "CVE-2026-33186", "1.79.3"),
    ("ghcr.io", "flannel-io/flannel-cni-plugin", "v1.6.2-flannel1", "CVE-2025-68121", "1.24.13, 1.25.7, 1.26.0-rc.3"),
    ("ghcr.io", "flannel-io/flannel-cni-plugin", "v1.6.2-flannel1", "CVE-2026-31789", "3.5.6-r0"),
    ("ghcr.io", "fluxcd/kustomize-controller", "v1.9.5", "CVE-2026-111497", "1.2.1-r0"),
    ("ghcr.io", "fluxcd/kustomize-controller", "v1.9.5", "CVE-2026-60002", "10.2_p1-r2"),
    ("ghcr.io", "fluxcd/kustomize-controller", "v1.9.5", "CVE-2026-123158", "10.2_p1-r1"),
    ("index.docker.io", "homeassistant/home-assistant", "2026.12", "CVE-2026-135736", "8.1.4-r0"),
    ("index.docker.io", "homeassistant/home-assistant", "2026.12", "CVE-2026-58016", "2.88.4-r1"),
    ("index.docker.io", "homeassistant/home-assistant", "2026.12", "CVE-2026-115490", "3.6.8-r0"),
    ("index.docker.io", "homeassistant/home-assistant", "2026.12", "CVE-2026-116375", "3.6.8-r0"),
    ("index.docker.io", "homeassistant/home-assistant", "2026.12", "CVE-2026-123158", "10.3_p1-r2"),
    ("index.docker.io", "library/postgres", "18.3", "CVE-2025-68121", "1.24.13, 1.25.7, 1.26.0-rc.3"),
    ("index.docker.io", "library/postgres", "18.3", "CVE-2026-13221", "5.40.1-6+deb13u1"),
    ("index.docker.io", "library/postgres", "18.3", "CVE-2026-33845", "3.8.9-3+deb13u4"),
    ("index.docker.io", "library/postgres", "18.3", "CVE-2026-42010", "3.8.9-3+deb13u4"),
    ("index.docker.io", "library/postgres", "18.3", "CVE-2026-42496", "5.40.1-6+deb13u1"),
    ("index.docker.io", "library/postgres", "18.3", "CVE-2026-8376", "5.40.1-6+deb13u1"),
    ("index.docker.io", "zwavejs/zwave-js-ui", "zwavejs/zwave-js-ui:11.28.1", "CVE-2026-137199", "7.1.0, 6.0.7"),
    ("index.docker.io", "zwavejs/zwave-js-ui", "zwavejs/zwave-js-ui:11.28.1", "CVE-2026-90711", "2.0.8"),
    ("registry.k8s.io", "coredns/coredns", "v1.11.3", "CVE-2025-68121", "1.24.13, 1.25.7, 1.26.0-rc.3"),
    ("registry.k8s.io", "coredns/coredns", "v1.11.3", "CVE-2026-33186", "1.79.3"),
    ("registry.k8s.io", "etcd", "3.5.24-0", "CVE-2025-68121", "1.24.13, 1.25.7, 1.26.0-rc.3"),
    ("registry.k8s.io", "etcd", "3.5.24-0", "CVE-2026-33186", "1.79.3"),
    ("registry.k8s.io", "etcd", "3.5.24-0", "CVE-2026-37236", "2.29.0"),
    ("registry.k8s.io", "kube-apiserver", "v1.32.13", "CVE-2026-33186", "1.79.3"),
    ("registry.k8s.io", "kube-apiserver", "v1.32.13", "CVE-2026-37236", "2.29.0"),
    ("registry.k8s.io", "kube-controller-manager", "v1.32.13", "CVE-2026-33186", "1.79.3"),
    ("registry.k8s.io", "kube-controller-manager", "v1.32.13", "CVE-2026-37236", "2.29.0"),
    ("registry.k8s.io", "kube-proxy", "v1.32.13", "CVE-2026-31789", "3.0.19-1~deb12u2"),
    ("registry.k8s.io", "kube-proxy", "v1.32.13", "CVE-2026-33186", "1.79.3"),
    ("registry.k8s.io", "kube-proxy", "v1.32.13", "CVE-2026-37236", "2.29.0"),
    ("registry.k8s.io", "kube-scheduler", "v1.32.13", "CVE-2026-33186", "1.79.3"),
    ("registry.k8s.io", "kube-scheduler", "v1.32.13", "CVE-2026-37236", "2.29.0"),
    ("registry.k8s.io", "sig-storage/nfs-subdir-external-provisioner", "v4.0.2", "CVE-2022-23806", "1.16.14, 1.17.7"),
    ("registry.k8s.io", "sig-storage/nfs-subdir-external-provisioner", "v4.0.2", "CVE-2023-24538", "1.19.8, 1.20.3"),
    ("registry.k8s.io", "sig-storage/nfs-subdir-external-provisioner", "v4.0.2", "CVE-2023-24540", "1.19.9, 1.20.4"),
    ("registry.k8s.io", "sig-storage/nfs-subdir-external-provisioner", "v4.0.2", "CVE-2024-24790", "1.21.11, 1.22.4"),
    ("registry.k8s.io", "sig-storage/nfs-subdir-external-provisioner", "v4.0.2", "CVE-2025-68121", "1.24.13, 1.25.7, 1.26.0-rc.3"),

]

DASHBOARD = "https://grafana.smith-simms.family/d/trivy-operator/trivy-operator"
DESCRIPTION = "Trivy found at least one fixable critical CVE, critical image secret or High private key. Check the dashboard for current findings. Treat an exposed secret as compromised. A fixed image may not yet be available."


def series(registry, repository, tag, fixed, cve):
    return (
        f'trivy_vulnerability_id{{image_registry="{registry}",image_repository="{repository}",'
        f'image_tag="{tag}",severity="Critical",fixed_version="{fixed}",vuln_id="{cve}"}}'
    )


def firing(registry, repository, tag):
    return {
        "exp_labels": {
            "image_registry": registry,
            "image_repository": repository,
            "image_tag": tag,
            "category": "security",
            "severity": "warning",
            "incident": "true",
        },
        "exp_annotations": {
            "summary": f"Critical security findings in {registry}/{repository}:{tag}",
            "description": DESCRIPTION,
            "dashboard_url": DASHBOARD,
        },
    }


images = {}
for registry, repository, tag, cve, fixed in PAIRS:
    images.setdefault((registry, repository, tag), fixed)
listed = {(registry, repository, tag, cve) for registry, repository, tag, cve, _ in PAIRS}
all_cves = sorted({cve for _, _, _, cve, _ in PAIRS})

tests = []
for registry, repository, tag, cve, fixed in PAIRS:
    tests.append({
        "name": f"{repository}:{tag} {cve} is {'quiet' if before else 'firing'} {'before' if before else 'after'} its pause",
        "interval": "1m",
        "input_series": [{"series": series(registry, repository, tag, fixed, cve), "values": "1x15"}],
        "alert_rule_test": [{
            "eval_time": "6m" if before else "8m",
            "alertname": "CriticalImageFinding",
            "exp_alerts": [] if before else [firing(registry, repository, tag)],
        }],
    })

if before:
    for (registry, repository, tag), fixed in images.items():
        for cve in all_cves:
            if (registry, repository, tag, cve) in listed:
                continue
            # The owning image's listed pair is in the input, so its pause is active in this test.
            owner = next(p for p in PAIRS if p[3] == cve and p[:3] != (registry, repository, tag))
            tests.append({
                "name": f"{repository}:{tag} {cve} fires: another image's pause does not cover it",
                "interval": "1m",
                "input_series": [
                    {"series": series(registry, repository, tag, fixed, cve), "values": "1x15"},
                    {"series": series(owner[0], owner[1], owner[2], owner[4], owner[3]), "values": "1x15"},
                ],
                "alert_rule_test": [{
                    "eval_time": "6m",
                    "alertname": "CriticalImageFinding",
                    "exp_alerts": [firing(registry, repository, tag)],
                }],
            })

rule_file = "trivy-rules.yaml" if before else "trivy-rules-after-date.yaml"
json.dump({"rule_files": [rule_file], "evaluation_interval": "1m", "tests": tests}, sys.stdout)
