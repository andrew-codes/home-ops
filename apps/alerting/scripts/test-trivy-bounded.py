#!/usr/bin/env python3
import json
import sys

exceptions = {
    "cluster-admin": {"AVD-KSV-0044", "AVD-KSV-0046"},
    "admin": {"AVD-KSV-0041"},
    "edit": {"AVD-KSV-0041"},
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
    "vm-operator-victoria-metrics-operator": {
        "AVD-KSV-0041", "AVD-KSV-0045", "AVD-KSV-0046", "AVD-KSV-0050",
    },
    "trivy-operator": set(),
}
checks = ["AVD-KSV-0041", "AVD-KSV-0044", "AVD-KSV-0045", "AVD-KSV-0046", "AVD-KSV-0050"]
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
json.dump({"rule_files": ["trivy-rules.yaml"], "evaluation_interval": "1m", "tests": tests}, sys.stdout)
