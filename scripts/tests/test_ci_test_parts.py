"""Checks the requested CI split preserves test work and fails closed."""

import importlib.util
import itertools
import os
import pathlib
import subprocess
import sys
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages/test-leftovers"))
import leftovers

leftovers.begin()
SCRIPT = ROOT / "scripts/bin/ci-test-parts.py"
spec = importlib.util.spec_from_file_location("ci_test_parts", SCRIPT)
parts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(parts)


class PveAssignments(unittest.TestCase):
    def setUp(self):
        tests = ROOT / "apps/pve/tests"
        self.files = [p.relative_to(tests).as_posix() for p in tests.rglob("test*.py")]

    def test_each_existing_file_is_assigned_once(self):
        assigned = [name for group in parts.pve_parts(self.files) for name in group]
        self.assertCountEqual(self.files, assigned)
        self.assertEqual(len(assigned), len(set(assigned)))

    def test_split_discovery_matches_the_original_discovery(self):
        tests_dir = ROOT / "apps/pve/tests"
        sys.path.insert(0, str(tests_dir))
        try:
            def ids(suite):
                for item in suite:
                    if isinstance(item, unittest.TestSuite):
                        yield from ids(item)
                    else:
                        yield item.id()
            original = list(ids(unittest.TestLoader().discover(str(tests_dir))))
            divided = []
            for group in parts.pve_parts(self.files):
                for name in group:
                    divided.extend(ids(unittest.TestLoader().discover(str(tests_dir), pattern=name)))
            self.assertFalse(any(name.startswith("unittest.loader._FailedTest") for name in original))
            self.assertCountEqual(original, divided)
            self.assertEqual(len(original), len(set(original)))
            print(f"pve discovery: {len(original)} original, {len(divided)} split")
        finally:
            sys.path.remove(str(tests_dir))

    def test_each_part_invokes_unittest_for_its_assigned_files(self):
        for number, names in enumerate(parts.pve_parts(self.files), 1):
            with self.subTest(part=number), mock.patch.object(sys, "argv", [str(SCRIPT), "pve", str(number)]), mock.patch.object(parts.subprocess, "run") as run:
                run.return_value = subprocess.CompletedProcess([], 0)
                parts.main()
                commands = [call.args[0] for call in run.call_args_list]
                self.assertEqual(commands, [[sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", name] for name in names])
                self.assertTrue(all(call.kwargs["cwd"] == ROOT / "apps/pve" for call in run.call_args_list))

    def test_a_failed_file_makes_the_part_fail_even_if_later_files_pass(self):
        count = len(parts.pve_parts(self.files)[1])
        self.assertGreater(count, 2)
        codes = [0] * count
        codes[1] = 1
        with mock.patch.object(sys, "argv", [str(SCRIPT), "pve", "2"]), mock.patch.object(parts.subprocess, "run") as run:
            run.side_effect = [subprocess.CompletedProcess([], code) for code in codes]
            self.assertEqual(parts.main(), 1)

    def test_unassigned_new_file_fails(self):
        with self.assertRaisesRegex(ValueError, "test_new_node.py"):
            parts.pve_parts([*self.files, "test_new_node.py"])

    def test_unassigned_file_with_unittest_default_pattern_fails(self):
        with self.assertRaisesRegex(ValueError, "testNewNode.py"):
            parts.pve_parts([*self.files, "testNewNode.py"])

    def test_each_missing_file_and_pair_of_missing_files_fails(self):
        for count in (1, 2):
            for missing in itertools.combinations(self.files, count):
                with self.subTest(missing=missing), self.assertRaises(ValueError):
                    parts.pve_parts([name for name in self.files if name not in missing])

    def test_duplicate_file_fails(self):
        groups = list(parts.PVE_PARTS)
        groups[1] += (groups[0][0],)
        with self.assertRaisesRegex(ValueError, "more than once"):
            parts.pve_parts(self.files, groups)


class ProjectAssignments(unittest.TestCase):
    def test_pve_parts_keep_the_original_nx_prerequisites_and_other_tests(self):
        import json
        result = subprocess.run(["yarn", "nx", "show", "project", "pve", "--json"], cwd=ROOT, check=True, capture_output=True, stdin=subprocess.DEVNULL, text=True, env={**os.environ, "NX_DAEMON": "false"})
        targets = json.loads(result.stdout)["targets"]
        original = targets["test"]
        split = targets["test/ci-part"]
        self.assertEqual(original["options"]["commands"][0], "python3 -m unittest discover -s tests")
        self.assertEqual(split["dependsOn"], original["dependsOn"])
        self.assertEqual(split["options"]["cwd"], original["options"]["cwd"])
        self.assertEqual(split["options"]["parallel"], original["options"]["parallel"])
        self.assertEqual(split["configurations"]["4"]["commands"][1:], original["options"]["commands"][1:])
        for part in range(1, 5):
            self.assertEqual(split["configurations"][str(part)]["commands"][0], f"python3 ../../scripts/bin/ci-test-parts.py pve {part}")

    def test_real_nx_test_projects_are_assigned_once(self):
        import json
        result = subprocess.run(["yarn", "nx", "show", "projects", "--with-target", "test", "--json"], cwd=ROOT, check=True, capture_output=True, stdin=subprocess.DEVNULL, text=True, env={**os.environ, "NX_DAEMON": "false"})
        projects = json.loads(result.stdout)
        first, second = parts.project_parts(projects)
        self.assertFalse(set(first) & set(second))
        self.assertCountEqual(first + second + sorted(parts.DEDICATED), projects)
        coverage = subprocess.run(["yarn", "nx", "show", "projects", "--with-target", "code-coverage", "--json"], cwd=ROOT, check=True, capture_output=True, stdin=subprocess.DEVNULL, text=True, env={**os.environ, "NX_DAEMON": "false"})
        self.assertFalse(set(json.loads(coverage.stdout)) - set(first + second), "coverage targets must have a job that uploads them")


class FinalGate(unittest.TestCase):
    def test_every_combination_of_twelve_job_results(self):
        for results in itertools.product(("success", "failure", "cancelled", "skipped"), repeat=12):
            if parts.all_succeeded(results) != (results == ("success",) * 12):
                self.fail(f"incorrect gate result for {results}")

    def test_missing_job_result_fails(self):
        self.assertFalse(parts.all_succeeded(["success"] * 11))

    def test_gate_command_accepts_successful_parts(self):
        result = subprocess.run([sys.executable, str(SCRIPT), "gate", *("success" for _ in range(12))], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)

    def test_gate_command_reports_failure(self):
        result = subprocess.run([sys.executable, str(SCRIPT), "gate", *(["success"] * 11), "cancelled"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("cancelled", result.stdout)
