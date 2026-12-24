#!/usr/bin/env python3
import json
import sys
from pathlib import Path

exceptions = {
    "cluster-admin": {"AVD-KSV-0044", "AVD-KSV-0046"},
    "admin": {"AVD-KSV-0041", "AVD-KSV-0046"},
    "edit": {"AVD-KSV-0041", "AVD-KSV-0046"},
    "view": {"AVD-KSV-0046"},
    "system:aggregate-to-edit": {"AVD-KSV-0041"},
    "kube-state-metrics": {"AVD-KSV-0041"},
    "secrets-unsealer": {"AVD-KSV-0041"},
    "system:node": {"AVD-KSV-0041"},
    "system:controller:legacy-service-account-token-cleaner": {"AVD-KSV-0041"},
    "system:kube-controller-manager": {"AVD-KSV-0041", "AVD-KSV-0046"},
    "system:controller:namespace-controller": {"AVD-KSV-0046"},
    "system:controller:generic-garbage-collector": {"AVD-KSV-0046"},
    "system:controller:resourcequota-controller": {"AVD-KSV-0046"},
    "system:controller:horizontal-pod-autoscaler": {"AVD-KSV-0046"},
    "crd-controller-default": {"AVD-KSV-0041", "AVD-KSV-0046"},
    "flux-edit-default": {"AVD-KSV-0046"},
    "flux-view-default": {"AVD-KSV-0046"},
    "vmoperator-victoria-metrics-operator": {
        "AVD-KSV-0041", "AVD-KSV-0045", "AVD-KSV-0046", "AVD-KSV-0050",
    },
    "cert-manager-cainjector": {"AVD-KSV-0041", "AVD-KSV-0114"},
    "cert-manager-controller-certificates": {"AVD-KSV-0041"},
    "cert-manager-controller-challenges": {"AVD-KSV-0041"},
    "cert-manager-controller-clusterissuers": {"AVD-KSV-0041"},
    "cert-manager-controller-issuers": {"AVD-KSV-0041"},
    "cert-manager-controller-orders": {"AVD-KSV-0041"},
    "traefik-gateway": {"AVD-KSV-0041"},
    "trivy-operator": set(),
}
checks = ["AVD-KSV-0041", "AVD-KSV-0044", "AVD-KSV-0045", "AVD-KSV-0046", "AVD-KSV-0050", "AVD-KSV-0114"]
dashboard = "https://grafana.smith-simms.family/d/trivy-operator/trivy-operator"
common = {"category": "security", "severity": "warning", "incident": "true"}
tests = []
for role, accepted in exceptions.items():
    for check in checks:
        for severity in ("CRITICAL", "HIGH"):
            for success in (0, 1):
                alerts = []
                if severity == "CRITICAL" and success == 0 and check not in accepted:
                    alerts.append({
                        "exp_labels": {**common, "kind": "ClusterRole", "role": role, "check_id": check},
                        "exp_annotations": {
                            "summary": f"Critical RBAC finding {check} on ClusterRole/{role}",
                            "description": "Trivy found a critical cluster RBAC issue. Inspect the report before changing the role.",
                            "dashboard_url": dashboard,
                        },
                    })
                tests.append({
                    "name": f"{role} {check} {severity} success={success}",
                    "interval": "1m",
                    "input_series": [{
                        "series": f'kube_trivy_cluster_rbac_check_success{{kind="ClusterRole",role="{role}",check_id="{check}",severity="{severity}"}}',
                        "values": f"{success}x10",
                    }],
                    "alert_rule_test": [{"eval_time": "6m", "alertname": "CriticalClusterRoleFinding", "exp_alerts": alerts}],
                })
for severity in ("Critical", "High", "Medium"):
    for fixed in ("1.20.2-r1", ""):
        alerts = []
        if severity == "Critical" and fixed:
            alerts.append({
                "exp_labels": {**common, "image_registry": "index.docker.io", "image_repository": "acockburn/appdaemon", "image_tag": "4.4.2"},
                "exp_annotations": {
                    "summary": "Critical security findings in index.docker.io/acockburn/appdaemon:4.4.2",
                    "description": "Trivy found at least one fixable critical CVE, critical image secret or High private key. Check the dashboard for current findings. Treat an exposed secret as compromised. A fixed image may not yet be available.",
                    "dashboard_url": dashboard,
                },
            })
        tests.append({
            "name": f"image severity={severity} fixed={bool(fixed)}",
            "interval": "1m",
            "input_series": [{
                "series": f'trivy_vulnerability_id{{image_registry="index.docker.io",image_repository="acockburn/appdaemon",image_tag="4.4.2",severity="{severity}",fixed_version="{fixed}",vuln_id="CVE-2024-37371"}}',
                "values": "1x10",
            }],
            "alert_rule_test": [{"eval_time": "6m", "alertname": "CriticalImageFinding", "exp_alerts": alerts}],
        })
for critical in (0, 1, 2):
    alerts = []
    if critical > 0:
        alerts.append({
            "exp_labels": {**common, "resource_kind": "PersistentVolume", "resource_name": "test-volume"},
            "exp_annotations": {
                "summary": "Critical configuration finding on PersistentVolume/test-volume",
                "description": "Trivy found a critical cluster configuration issue. Inspect the report before changing the resource.",
                "dashboard_url": dashboard,
            },
        })
    tests.append({
        "name": f"cluster configuration critical={critical}",
        "interval": "1m",
        "input_series": [{"series": 'kube_trivy_cluster_config_critical{resource_kind="PersistentVolume",resource_name="test-volume"}', "values": f"{critical}x10"}],
        "alert_rule_test": [{"eval_time": "6m", "alertname": "CriticalClusterConfigurationFinding", "exp_alerts": alerts}],
    })

# HOO-705: either report scope must appear; neither must remain no data.
dashboard_json = json.loads((Path(__file__).resolve().parents[3] / "deployments/base/grafana/dashboards/trivy-operator.json").read_text())
def panels(items):
    for panel in items:
        yield panel
        yield from panels(panel.get("panels", []))
required = {21: ("B", "D"), 28: ("A", "B", "C", "D"), 29: ("A", "B", "C", "D", "E")}
all_panels = list(panels(dashboard_json["panels"]))
for panel_id, refs in required.items():
    matches = [panel for panel in all_panels if panel.get("id") == panel_id]
    if len(matches) != 1:
        raise SystemExit(f"Expected one dashboard panel {panel_id}, found {len(matches)}")
    panel = matches[0]
    title = panel.get("title", str(panel_id))
    for ref in refs:
        matches = [target for target in panel.get("targets", []) if target.get("refId") == ref]
        if len(matches) != 1 or not matches[0].get("expr"):
            raise SystemExit(f"Expected one query {ref} in dashboard panel {panel_id}")
        target = matches[0]
        severity = "Critical" if panel_id == 21 else {"A": "Critical", "B": "High", "C": "Medium", "D": "Low", "E": "Unknown"}[target["refId"]]
        if panel_id == 28 or (panel_id == 21 and ref == "B"):
            scoped = f'trivy_resource_configaudits{{severity="{severity}",namespace="default"}}'
            cluster = f'kube_trivy_cluster_config_{severity.lower()}{{resource_kind="PersistentVolume",resource_name="trivy-validation-volume"}}'
        else:
            scoped = f'trivy_role_rbacassessments{{severity="{severity}",namespace="default"}}'
            cluster = f'trivy_clusterrole_clusterrbacassessments{{severity="{severity}"}}'
        for have_scoped, have_cluster in ((False, False), (True, False), (False, True), (True, True)):
            inputs = []
            if have_scoped:
                inputs.append({"series": scoped, "values": "3x10"})
            if have_cluster:
                inputs.append({"series": cluster, "values": "2x10"})
            expected = 3 * have_scoped + 2 * have_cluster
            tests.append({
                "name": f"{title} {target['refId']} {severity} namespaced={have_scoped} cluster={have_cluster}",
                "interval": "1m",
                "input_series": inputs,
                "metricsql_expr_test": [{
                    "expr": target["expr"], "eval_time": "6m",
                    "exp_samples": [{"labels": "{}", "value": expected}] if inputs else [],
                }],
            })
json.dump({"rule_files": ["trivy-rules.yaml"], "evaluation_interval": "1m", "tests": tests}, sys.stdout)
