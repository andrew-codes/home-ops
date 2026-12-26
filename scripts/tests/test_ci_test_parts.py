"""Checks the requested CI split preserves test work and fails closed."""

import importlib.util
from collections import Counter
import itertools
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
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
        self.assertEqual(original["options"]["commands"][0], "python3 -m unittest discover -s tests")
        for part in range(1, 5):
            commands = [f"python3 ../../scripts/bin/ci-test-parts.py pve {part}"]
            if part == 4:
                commands += original["options"]["commands"][1:]
            self.assertEqual(original["configurations"][f"ci-part-{part}"]["commands"], commands)
        graph = subprocess.run(["yarn", "nx", "run-many", "--target=test", "--parallel", "--projects=pve,windows-dev", "--configuration=ci-part-4", "--graph=stdout"], cwd=ROOT, check=True, capture_output=True, text=True, env={**os.environ, "NX_DAEMON": "false"})
        tasks = json.loads(graph.stdout)["tasks"]
        test_tasks = [task["target"] for task in tasks["tasks"].values() if task["target"]["target"] == "test"]
        self.assertCountEqual(test_tasks, [{"project": "pve", "target": "test", "configuration": "ci-part-4"}, {"project": "windows-dev", "target": "test"}])
        dependencies = tasks["dependencies"]
        pve_deps = {item["id"] for item in dependencies["pve:test:ci-part-4"]}
        windows_deps = {item["id"] for item in dependencies["windows-dev:test"]}
        self.assertTrue(any(tasks["tasks"][name]["target"]["target"] == "prepare" for name in pve_deps & windows_deps))

    def test_real_nx_test_projects_are_assigned_once(self):
        import json
        result = subprocess.run(["yarn", "nx", "show", "projects", "--with-target", "test", "--json"], cwd=ROOT, check=True, capture_output=True, stdin=subprocess.DEVNULL, text=True, env={**os.environ, "NX_DAEMON": "false"})
        projects = json.loads(result.stdout)
        first, second = parts.project_parts(projects)
        self.assertFalse(set(first) & set(second))
        self.assertCountEqual(first + second + sorted(parts.DEDICATED), projects)
        coverage = subprocess.run(["yarn", "nx", "show", "projects", "--with-target", "code-coverage", "--json"], cwd=ROOT, check=True, capture_output=True, stdin=subprocess.DEVNULL, text=True, env={**os.environ, "NX_DAEMON": "false"})
        self.assertFalse(set(json.loads(coverage.stdout)) - set(first + second), "coverage targets must have a job that uploads them")


class WorkflowInvocations(unittest.TestCase):
    def test_test_and_coverage_jobs_execute_each_assigned_target_once(self):
        workflow = subprocess.run(
            ["docker", "run", "--rm", "-i", "mikefarah/yq:4.54.3", "-o=json", "."],
            input=(ROOT / ".github/workflows/tests.yml").read_text(), text=True,
            capture_output=True, check=True,
        )
        jobs = json.loads(workflow.stdout)["jobs"]
        result = subprocess.run(["yarn", "nx", "show", "projects", "--with-target", "test", "--json"], cwd=ROOT, check=True, capture_output=True, text=True, env={**os.environ, "NX_DAEMON": "false"})
        test_projects = json.loads(result.stdout)
        coverage = subprocess.run(["yarn", "nx", "show", "projects", "--with-target", "code-coverage", "--json"], cwd=ROOT, check=True, capture_output=True, text=True, env={**os.environ, "NX_DAEMON": "false"})
        coverage_projects = json.loads(coverage.stdout)
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            log = folder / "calls.jsonl"
            yarn = folder / "yarn"
            yarn.write_text(f"#!{sys.executable}\n" + r"""import json, os, sys
if sys.argv[1:5] == ['nx', 'show', 'projects', '--with-target']:
    os.execv(os.environ['REAL_YARN'], [os.environ['REAL_YARN'], *sys.argv[1:]])
with open(os.environ['CALLS'], 'a') as f:
    f.write(json.dumps(['yarn', *sys.argv[1:]]) + '\n')
""")
            yarn.chmod(0o755)
            python = folder / "python3"
            python.write_text(f"#!{sys.executable}\n" + r"""import json, os, sys
if sys.argv[1:2] == ['tests/ci_parts.py']:
    with open(os.environ['CALLS'], 'a') as f:
        f.write(json.dumps(['python3', *sys.argv[1:]]) + '\n')
else:
    os.execv(os.environ['REAL_PYTHON'], [os.environ['REAL_PYTHON'], *sys.argv[1:]])
""")
            python.chmod(0o755)
            env = {**os.environ, "PATH": f"{folder}:{os.environ['PATH']}", "CALLS": str(log), "REAL_YARN": shutil.which("yarn"), "REAL_PYTHON": sys.executable, "NX_DAEMON": "false"}
            for name, job in jobs.items():
                if name == "verify":
                    continue
                for step in job["steps"]:
                    if step.get("name", "").startswith("Run ") or step.get("name") == "Coverage":
                        execution = subprocess.run(["bash", "-eo", "pipefail", "-c", step["run"]], cwd=ROOT / step.get("working-directory", "."), env=env, capture_output=True, text=True)
                        self.assertEqual(execution.returncode, 0, f"{name}: {execution.stderr}")
            calls = [json.loads(line) for line in log.read_text().splitlines()]
        expected = [["python3", "tests/ci_parts.py", "--part", str(i), "--parts", "4", "--processes", "4"] for i in range(4)]
        expected += [["yarn", "nx", "run", f"pve:test:ci-part-{i}"] for i in range(1, 4)]
        expected += [["yarn", "nx", "run-many", "--target=test", "--parallel", "--projects=pve,windows-dev", "--configuration=ci-part-4"],
                     ["yarn", "nx", "run", "resource-windows-ci:test"], ["yarn", "nx", "run", "mac-runner:test"],
                     ["yarn", "nx", "run", "firstmate-vm:test/not-python"]]
        remaining = calls.copy()
        for call in expected:
            self.assertIn(call, remaining)
            remaining.remove(call)
        self.assertEqual(len(remaining), 4)
        self.assertEqual(sum(call[:4] == ["yarn", "nx", "run-many", "--target=test"] for call in remaining), 2)
        self.assertEqual(sum(call[:4] == ["yarn", "nx", "run-many", "--target=code-coverage"] for call in remaining), 2)

        test_counts = Counter()
        coverage_counts = Counter()
        for call in calls:
            if call[0] == "python3":
                test_counts["firstmate-vm"] += 1
            elif call[2] == "run":
                test_counts[call[3].split(":", 1)[0]] += 1
            else:
                selected = next(arg.removeprefix("--projects=") for arg in call if arg.startswith("--projects="))
                if "--target=test" in call:
                    test_counts.update(selected.split(","))
                elif "--target=code-coverage" in call:
                    coverage_counts.update(project for project in selected.split(",") if project in coverage_projects)
        expected_counts = Counter(test_projects)
        expected_counts["pve"] = 4
        expected_counts["firstmate-vm"] = 5
        self.assertEqual(test_counts, expected_counts)
        self.assertEqual(coverage_counts, Counter(coverage_projects))
