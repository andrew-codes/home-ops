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
PER_NODE_ALERTS = ("PVEMemoryHigh", "PVELocalLVMHigh", "PVELocalLVMCritical")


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

    def test_missing_metrics_expects_pve_next_and_finds_any_other_node_by_its_label(self):
        expr = self.expressions()["PVEHostMetricsMissing"]
        self.assertIn('absent_over_time(memory_memtotal{object="nodes",host="pve-next"}[5m])', expr)
        # Every other node is found from its own series: no other node name may be typed in.
        others = expr.split(" or ", 1)[1]
        self.assertNotRegex(others.replace("pve-next", "").replace('host!~"pve|"', ""), r'host="')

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

    def test_a_panel_that_ignores_the_node_variable_says_it_is_about_pve_next(self):
        dashboard, _ = self.dashboard_queries()
        fixed = [p for p in dashboard["panels"] if p.get("targets") and not any("$node" in t["expr"] for t in p["targets"])]
        self.assertGreaterEqual(len(fixed), 8)
        for panel in fixed:
            self.assertTrue(panel["title"].endswith("(not per node)"), panel["title"])
            self.assertTrue(panel["description"].startswith("Not filtered by the Node picker:"), panel["title"])
            self.assertNotIn("Always pve-next", panel["description"])

    def test_the_guest_table_shows_which_node_each_guest_runs_on(self):
        dashboard, _ = self.dashboard_queries()
        table = next(p for p in dashboard["panels"] if p["title"] == "Guests" and p["type"] == "table")
        organize = next(t for t in table["transformations"] if t["id"] == "organize")["options"]
        self.assertNotIn("nodename", organize.get("excludeByName", {}))
        self.assertEqual(organize["renameByName"]["nodename"], "Node")


if __name__ == "__main__":
    unittest.main()
