#!/usr/bin/env python3
# Checks every paused image and CVE pair of CriticalImageFinding (captain's alerts answer: pause, HOO-847 part 4).
# PAIRS are typed from the live metric (trivy_vulnerability_id, Critical with a fixed version, read 2026-12-24),
# not read from the rule. The rule file given as the second argument must list exactly the PAIRS image and CVE
# pairs, so a CVE added to the rule without a PAIRS entry fails here, before any case runs.
# before: each listed pair is quiet, and each paused image still fires for a CVE that another paused image lists.
# between: each pair paused until January 31 fires, and each pair paused until March 31 is still quiet.
# after: each listed pair fires, and the cross-image cases still fire.
# test-trivy-rules.sh replaces the dates that have passed in "between" and "after" with a stand-in threshold.
# usage: test-trivy-pairs.py before|between|after RULE_FILE
import json
import re
import sys

mode = sys.argv[1] if len(sys.argv) > 1 else ""
if mode not in ("before", "between", "after") or len(sys.argv) != 3:
    raise SystemExit("usage: test-trivy-pairs.py before|between|after RULE_FILE")
before = mode == "before"
rule_path = sys.argv[2]

# The four newer findings (CVE-2026-115490, CVE-2026-116375 and CVE-2026-123158 on Home Assistant, and CVE-2026-123158 on
# kustomize-controller) come from the December 24
# scans (Home Assistant 2026.12.2, 2026.12.3 and dev; kustomize v1.9.5),
# not from the live metric. They use the tag the other pairs of their image use, so each image keeps one tag here.
# CVE-2025-22871 and the imgproxy findings come from the December 28 scans (HOO-1226): the operator's
# severity-source order rates them Critical, and Trivy's own choice of source rates them Medium.
PAIRS = [
    ("ghcr.io", "flannel-io/flannel", "v0.26.4", "CVE-2025-22871", "1.23.8, 1.24.2"),
    ("ghcr.io", "flannel-io/flannel-cni-plugin", "v1.6.2-flannel1", "CVE-2025-22871", "1.23.8, 1.24.2"),
    ("registry.k8s.io", "coredns/coredns", "v1.11.3", "CVE-2025-22871", "1.23.8, 1.24.2"),
    ("registry.k8s.io", "sig-storage/nfs-subdir-external-provisioner", "v4.0.2", "CVE-2025-22871", "1.23.8, 1.24.2"),
    ("index.docker.io", "darthsim/imgproxy", "v3.31.4", "CVE-2026-8376", "5.38.2-3.2ubuntu0.3"),
    ("index.docker.io", "darthsim/imgproxy", "v3.31.4", "CVE-2026-13221", "5.38.2-3.2ubuntu0.4"),
    ("index.docker.io", "darthsim/imgproxy", "v3.31.4", "CVE-2026-42496", "5.38.2-3.2ubuntu0.3"),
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

# The images paused until 2027-01-31; every other image in PAIRS is paused until 2027-03-31.
JANUARY = {
    "darthsim/imgproxy",
    "homeassistant/home-assistant",
    "sig-storage/nfs-subdir-external-provisioner",
    "zwavejs/zwave-js-ui",
}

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


listed_pairs = {(repository, cve) for _, repository, _, cve, _ in PAIRS}
rule_text = open(rule_path).read()
rule_pairs = set()
paired_selectors = re.findall(r'image_repository="([^"]+)", vuln_id=~"([^"]+)"', rule_text)
for repository, cves in paired_selectors:
    rule_pairs.update((repository, cve) for cve in cves.split("|"))
# The rule has one unfiltered trivy_vulnerability_id selector (severity Critical) and one selector per exception.
# An exception written without both labels, such as one for a whole image, is not read above, so the count catches it.
selectors = len(re.findall(r"trivy_vulnerability_id\{", rule_text))
if selectors != len(paired_selectors) + 1:
    raise SystemExit(f"Rule has {selectors} trivy_vulnerability_id selectors, but only {len(paired_selectors)} are image and CVE pairs")
if rule_pairs != listed_pairs:
    only_rule = sorted(rule_pairs - listed_pairs)
    only_pairs = sorted(listed_pairs - rule_pairs)
    raise SystemExit(f"Rule and PAIRS differ. Only in rule: {only_rule}. Only in PAIRS: {only_pairs}")

images = {}
for registry, repository, tag, cve, fixed in PAIRS:
    images.setdefault((registry, repository, tag), fixed)
listed = {(registry, repository, tag, cve) for registry, repository, tag, cve, _ in PAIRS}
owner_of = {}
for registry, repository, tag, cve, fixed in PAIRS:
    owner_of.setdefault(cve, (registry, repository, tag, fixed))
all_cves = sorted(owner_of)

tests = []
for registry, repository, tag, cve, fixed in PAIRS:
    quiet = before or (mode == "between" and repository not in JANUARY)
    when = {"before": "before either date", "between": "between the two dates", "after": "after both dates"}[mode]
    tests.append({
        "name": f"{repository}:{tag} {cve} is {'quiet' if quiet else 'firing'} {when}",
        "interval": "1m",
        "input_series": [{"series": series(registry, repository, tag, fixed, cve), "values": "1x15"}],
        "alert_rule_test": [{
            "eval_time": "6m" if quiet else "8m",
            "alertname": "CriticalImageFinding",
            "exp_alerts": [] if quiet else [firing(registry, repository, tag)],
        }],
    })

# The cross-image cases do not depend on which date has passed, so they run before both and after both.
for (registry, repository, tag), fixed in images.items() if mode != "between" else ():
    for cve in all_cves:
        if (registry, repository, tag, cve) in listed:
            continue
        # The owning image's listed pair is in the input, so its pause is active in this test. After its date
        # that owner fires too, so it is expected then.
        owner = owner_of[cve]
        owner_series = series(owner[0], owner[1], owner[2], owner[3], cve)
        expected = [firing(registry, repository, tag)]
        if not before:
            expected.append(firing(owner[0], owner[1], owner[2]))
        tests.append({
            "name": f"{repository}:{tag} {cve} fires: another image's pause does not cover it ({'before' if before else 'after'})",
            "interval": "1m",
            "input_series": [
                {"series": series(registry, repository, tag, fixed, cve), "values": "1x15"},
                {"series": owner_series, "values": "1x15"},
            ],
            "alert_rule_test": [{
                "eval_time": "6m" if before else "8m",
                "alertname": "CriticalImageFinding",
                "exp_alerts": expected,
            }],
        })

rule_file = {"before": "trivy-rules.yaml", "between": "trivy-rules-between-dates.yaml", "after": "trivy-rules-after-date.yaml"}[mode]
json.dump({"rule_files": [rule_file], "evaluation_interval": "1m", "tests": tests}, sys.stdout)
