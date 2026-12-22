"""The alerts and the dashboard of the Proxmox hosts read each node by its host label.

Intent (HOO-529 part multi-node-deploy): the metrics-missing, memory and local-lvm alerts and the
Proxmox VE host dashboard cover each node by its host label, with no new node name typed in.
The alert behavior itself is exercised by vmalert-tool in pve-rules.test.yaml; these checks
keep a node name from being written back into the rule expressions and the dashboard queries.
"""

import json
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[3]
RULES = ROOT / "deployments" / "production" / "alerting" / "pve-vmrules.yaml"
DASHBOARD = ROOT / "deployments" / "base" / "grafana" / "dashboards" / "pve.json"
PER_NODE_ALERTS = ("PVEHostMetricsMissing", "PVEMemoryHigh", "PVELocalLVMHigh", "PVELocalLVMCritical")


class PveHostCoverageTests(unittest.TestCase):
    def expressions(self):
        found = {}
        for block in re.split(r"(?m)^\s+- alert: ", RULES.read_text())[1:]:
            name = block.splitlines()[0].strip()
            expr = re.search(r"(?m)^\s+expr: (.*)$", block)
            found[name] = expr.group(1) if expr else ""
        return found

    def test_the_per_node_alerts_name_no_node(self):
        expressions = self.expressions()
        for alert in PER_NODE_ALERTS:
            self.assertIn(alert, expressions)
            self.assertNotRegex(expressions[alert], r'(host|nodename)="pve', alert)
            self.assertNotIn("pve-next", expressions[alert], alert)

    def test_the_per_node_alerts_keep_the_host_label_so_each_node_is_its_own_alert(self):
        text = RULES.read_text()
        for alert in ("PVEHostMetricsMissing", "PVEMemoryHigh"):
            block = text[text.index(f"- alert: {alert}"):].split("- alert: ")[1]
            self.assertIn("{{ $labels.host }}", block, alert)
        for alert in ("PVELocalLVMHigh", "PVELocalLVMCritical"):
            block = text[text.index(f"- alert: {alert}"):].split("- alert: ")[1]
            self.assertIn("{{ $labels.nodename }}", block, alert)

    def dashboard_queries(self):
        dashboard = json.loads(DASHBOARD.read_text())
        return dashboard, [t["expr"] for panel in dashboard["panels"] for t in panel.get("targets", [])]

    def test_the_dashboard_picks_nodes_with_a_variable_listed_from_the_host_label(self):
        dashboard, _ = self.dashboard_queries()
        node = next(v for v in dashboard["templating"]["list"] if v["name"] == "node")
        self.assertEqual(node["type"], "query")
        self.assertTrue(node["multi"] and node["includeAll"])
        self.assertIn('label_values(memory_memtotal{object="nodes"}, host)', node["definition"])

    def test_no_dashboard_query_selects_a_node_by_name(self):
        _, queries = self.dashboard_queries()
        self.assertTrue(queries)
        for query in queries:
            self.assertNotIn("pve-next", query)
            self.assertNotRegex(query, r'(host|nodename)="(?!local-lvm")', query)

    def test_every_per_node_series_is_selected_by_the_variable(self):
        _, queries = self.dashboard_queries()
        selected = [q for q in queries if re.search(r'object(=|=~)"(nodes|storages|qemu\|lxc)"', q) or "nvme_smart" in q]
        self.assertGreater(len(selected), 20)
        for query in selected:
            self.assertRegex(query, r'(host|nodename)=~"\$node"', query)


if __name__ == "__main__":
    unittest.main()
