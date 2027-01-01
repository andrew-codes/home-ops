"""Checks the requested CI split preserves test work and fails closed."""

import importlib.util
from collections import Counter
import itertools
import json
import os
import pathlib
import re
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


class ScriptsAssignments(unittest.TestCase):
    """Each listed command and auto-* file runs in exactly one part; a test file no part runs fails."""

    def test_every_assignment_of_up_to_four_commands_to_three_parts(self):
        places = [chosen for size in range(4) for chosen in itertools.combinations(range(3), size)]
        cases = 0
        for count in range(5):
            commands = [f"./tests/{name}.test.sh" for name in "abcd"[:count]]
            for chosen, stale in itertools.product(itertools.product(places, repeat=count), (False, True)):
                assignment = [[command for command, into in zip(commands, chosen) if part in into] for part in range(3)]
                if stale:
                    assignment[0].append("./tests/gone.test.sh")
                with self.subTest(assignment=assignment):
                    if stale or any(len(into) != 1 for into in chosen):
                        with self.assertRaises(ValueError):
                            parts.scripts_parts(commands, [], [], [], assignment, (2, 3))
                    else:
                        selected = parts.scripts_parts(commands, [], [], [], assignment, (2, 3))
                        self.assertCountEqual([command for listed, _ in selected for command in listed], commands)
                        self.assertEqual([listed for listed, _ in selected], assignment)
                cases += 1
        self.assertEqual(cases, sum(8 ** count * 2 for count in range(5)))

    def test_every_set_of_up_to_eight_auto_files_is_dealt_out_once(self):
        names = [f"tests/auto-{letter}.sh" for letter in "abcdefgh"]
        for size in range(len(names) + 1):
            for autos in itertools.combinations(names, size):
                for auto_parts in ((1,), (2, 3), (1, 2, 3)):
                    with self.subTest(autos=autos, auto_parts=auto_parts):
                        selected = parts.scripts_parts([], list(reversed(autos)), list(autos), [], ((), (), ()), auto_parts)
                        self.assertCountEqual([path for _, dealt in selected for path in dealt], autos)
                        lengths = [len(selected[number - 1][1]) for number in auto_parts]
                        self.assertLessEqual(max(lengths) - min(lengths), 1)

    def test_every_set_of_test_files_fails_exactly_when_one_would_not_run(self):
        commands = ["./tests/listed.test.sh", "python3 -m unittest discover -s tests -p test_named.py", "python3 tests/direct.test.py",
                    "echo tests/echoed.test.sh", "python3 -m unittest discover -s tests -p test-dashed.py"]
        targets = ["node --test ./tests/target.test.mjs", "node --test ./tests/first.mjs; echo tests/trailing.test.mjs"]
        run = ["tests/listed.test.sh", "tests/test_named.py", "tests/direct.test.py", "tests/target.test.mjs",
               "tests/auto-new.test.sh", "tests/helper-container.py", "tests/wait.sh"]
        unrun = ["tests/new.test.sh", "tests/test_new.py", "tests/listed.test.sh.test.py", "tests/nested/listed.test.sh",
                 "tests/named.py.test.mjs", "tests/direct.test.p",
                 "tests/fixtures/test_named.py", "tests/echoed.test.sh",
                 "tests/test-dashed.py", "tests/trailing.test.mjs"]
        every = run + unrun
        for size in range(len(every) + 1):
            for files in itertools.combinations(every, size):
                autos = [path for path in files if path.startswith("tests/auto-")]
                with self.subTest(files=files):
                    if set(files) & set(unrun):
                        with self.assertRaisesRegex(ValueError, "no part runs"):
                            parts.scripts_parts(commands, autos, list(files), targets, (commands,), (1,))
                    else:
                        parts.scripts_parts(commands, autos, list(files), targets, (commands,), (1,))

    def test_a_command_that_names_an_auto_file_fails(self):
        for command in ("./tests/auto-a.test.sh", "python3 tests/auto-a.test.sh", "python3 'tests/auto-a.test.sh'",
                        '"./tests/auto-a.test.sh"', "true;./tests/auto-a.test.sh",
                        "python3 -m unittest discover -s tests -p auto-a.test.sh"):
            with self.subTest(command=command), self.assertRaisesRegex(ValueError, "without a list line"):
                parts.scripts_parts([command], ["tests/auto-a.test.sh"], [], [], ((command,),), (1,))

    def test_a_command_listed_twice_fails(self):
        with self.assertRaisesRegex(ValueError, "more than once"):
            parts.scripts_parts(["echo a", "echo a"], [], [], [], (("echo a",),), (1,))

    def scripts_copy(self):
        """The real scripts tests with every test replaced by one that records its own name."""
        folder = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        for path in ("bin/ci-test-parts.py", "tests/run-test-list.py", "tests/scripts-tests.txt", "project.json"):
            target = folder / "scripts" / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(ROOT / "scripts" / path, target)
        for source in (ROOT / "scripts/tests").iterdir():
            target = folder / "scripts/tests" / source.name
            if source.is_file() and not target.exists():
                target.write_text('#!/bin/sh\necho "$0" >> "$RAN"\n')
                target.chmod(0o755)
        # Stands in for the interpreter of the listed python3 commands.
        python = folder / "bin/python3"
        python.parent.mkdir()
        python.write_text('#!/bin/sh\necho "$*" >> "$RAN"\n')
        python.chmod(0o755)
        return folder

    def run_parts(self, folder):
        env = {**os.environ, "PATH": f"{folder / 'bin'}{os.pathsep}{os.environ['PATH']}", "RAN": str(folder / "ran")}
        results, ran = [], []
        for number in range(1, len(parts.SCRIPTS_PARTS) + 1):
            (folder / "ran").write_text("")
            results.append(subprocess.run([sys.executable, str(folder / "scripts/bin/ci-test-parts.py"), "scripts", str(number)],
                                          env=env, capture_output=True, text=True))
            ran.append((folder / "ran").read_text().splitlines())
        return results, ran

    def test_the_real_parts_run_every_command_and_auto_file_once_and_take_a_new_auto_file(self):
        folder = self.scripts_copy()
        added = folder / "scripts/tests/auto-zz-new.sh"
        added.write_text('#!/bin/sh\necho "$0" >> "$RAN"\n')
        added.chmod(0o755)
        results, ran = self.run_parts(folder)
        self.assertEqual([result.returncode for result in results], [0, 0, 0], [result.stderr for result in results])
        listed = (ROOT / "scripts/tests/scripts-tests.txt").read_text().split("\n")
        listed = [line.removeprefix("python3 ") for line in listed if line and not line.startswith("#")]
        autos = [f"./tests/{path.name}" for path in (folder / "scripts/tests").glob("auto-*")]
        self.assertIn("./tests/auto-zz-new.sh", autos)
        self.assertCountEqual([call for part in ran for call in part], listed + autos)

    def test_a_target_no_part_calls_does_not_count_as_running_a_file(self):
        folder = self.scripts_copy()
        (folder / "scripts/tests/new.test.mjs").write_text("")
        project = folder / "scripts/project.json"
        config = json.loads(project.read_text())
        config["targets"]["test/new"] = {"options": {"command": "node --test ./tests/new.test.mjs"}}
        config["targets"][f"ci-part-{len(parts.SCRIPTS_PARTS) + 1}"] = {"dependsOn": ["test/new"]}
        project.write_text(json.dumps(config))
        results, _ = self.run_parts(folder)
        for result in results:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("new.test.mjs", result.stderr)

    def test_a_test_file_in_no_part_fails_every_part_before_any_test_runs(self):
        for name in ("new.test.sh", "test_new.py"):
            with self.subTest(name=name):
                folder = self.scripts_copy()
                (folder / "scripts/tests" / name).write_text("")
                results, ran = self.run_parts(folder)
                for result, calls in zip(results, ran):
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(name, result.stderr)
                    self.assertEqual(calls, [])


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

    def test_the_pihole_parts_run_every_test_and_step_once(self):
        result = subprocess.run(["yarn", "nx", "show", "project", "pihole", "--json"], cwd=ROOT, check=True, capture_output=True, stdin=subprocess.DEVNULL, text=True, env={**os.environ, "NX_DAEMON": "false"})
        test = json.loads(result.stdout)["targets"]["test"]
        jest, steps = test["options"]["command"].split(" && ", 1)
        self.assertEqual(jest, "jest")
        first = test["configurations"]["ci-part-1"]["command"]
        group = re.fullmatch(r"jest -t '\^\((.+)\)'", first).group(1)
        # A name either starts with one of the group or does not, so the two patterns
        # select every test, new ones included, in exactly one part.
        self.assertEqual(test["configurations"]["ci-part-2"]["command"], f"jest -t '^(?!{group})' && {steps}")
        # The timed groups still exist. The run of both parts shows which tests execute.
        source = (ROOT / "apps/pihole/src/__tests__/deployment.test.ts").read_text()
        for name in group.split("|"):
            self.assertIn(f'describePlays("{name}', source)

    def test_the_scripts_ci_tasks_run_each_part_and_inherited_test_once_after_preparation(self):
        def graph(target):
            result = subprocess.run(["yarn", "nx", "run", f"scripts:{target}", "--graph=stdout"], cwd=ROOT, check=True, capture_output=True, stdin=subprocess.DEVNULL, text=True, env={**os.environ, "NX_DAEMON": "false"})
            return set(json.loads(result.stdout)["tasks"]["tasks"])

        targets = json.loads((ROOT / "scripts/project.json").read_text())["targets"]
        self.assertEqual(targets["test"]["options"]["command"], "python3 tests/run-test-list.py tests/scripts-tests.txt")
        whole = graph("test") - {"scripts:test"}
        inherited = {"scripts:test/task-graph", "scripts:test/type-checked-files"}
        self.assertTrue(inherited <= whole)
        ran = Counter()
        for part in range(1, len(parts.SCRIPTS_PARTS) + 1):
            self.assertEqual(targets[f"ci-part-{part}"]["options"]["command"], f"python3 bin/ci-test-parts.py scripts {part}")
            tasks = graph(f"ci-part-{part}")
            self.assertTrue(whole - inherited <= tasks, f"part {part} lacks preparation")
            ran.update(task for task in tasks if task.startswith("scripts:"))
        self.assertEqual(ran, Counter([*inherited, *(f"scripts:ci-part-{part}" for part in range(1, len(parts.SCRIPTS_PARTS) + 1))]))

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
                     ["yarn", "nx", "run", "resource-windows-ci:test"], ["yarn", "nx", "run", "mac-mini:test"],
                     ["yarn", "nx", "run", "pihole:test:ci-part-1"],
                     ["yarn", "nx", "run", "pihole:test:ci-part-2"],
                     ["yarn", "nx", "run", "firstmate-vm:test/not-python"]]
        expected += [["yarn", "nx", "run", f"scripts:ci-part-{i}", "--output-style=stream"] for i in range(1, len(parts.SCRIPTS_PARTS) + 1)]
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
        expected_counts["pihole"] = 2
        expected_counts["pve"] = 4
        expected_counts["firstmate-vm"] = 5
        expected_counts["scripts"] = len(parts.SCRIPTS_PARTS)
        self.assertEqual(test_counts, expected_counts)
        self.assertEqual(coverage_counts, Counter(coverage_projects))
