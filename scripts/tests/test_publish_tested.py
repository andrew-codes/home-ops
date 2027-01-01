"""The main build may reuse a PR run only for the exact tested tree."""

import importlib.util
import itertools
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages/test-leftovers"))
import leftovers

leftovers.begin()
SCRIPT = ROOT / "scripts/bin/publish-tested.py"
spec = importlib.util.spec_from_file_location("publish_tested", SCRIPT)
publish_tested = importlib.util.module_from_spec(spec)
exec(compile(SCRIPT.read_bytes(), str(SCRIPT), "exec"), publish_tested.__dict__)


class Decision(unittest.TestCase):
    def test_every_input_combination(self):
        states = ("success", "failure", "pending", "missing", "cancelled", "skipped", "neutral", "timed_out")
        cases = 0
        with tempfile.TemporaryDirectory() as directory:
            folder = pathlib.Path(directory)
            for merge, same_tree, tests, package, read, tests_app, package_app, report_1, report_2, report_3 in itertools.product(
                (False, True), (False, True), states, states, ("success", "failed", "empty"),
                (False, True), (False, True), (False, True), (False, True), (False, True)
            ):
                with self.subTest(merge=merge, same_tree=same_tree, tests=tests, package=package, read=read,
                                  tests_app=tests_app, package_app=package_app, report_1=report_1, report_2=report_2, report_3=report_3):
                    coverage = folder / "coverage"
                    checks = []
                    for name, state, app in (("Verify PR - Tests", tests, tests_app),
                                             ("Verify PR - Package", package, package_app)):
                        if state != "missing":
                            checks.append({"name": name, "status": "in_progress" if state == "pending" else "completed",
                                           "conclusion": state, "app": {"id": 15368 if app else 1},
                                           "details_url": "https://github.com/owner/repo/actions/runs/42/job/12"})

                    def command(args, **kwargs):
                        if args[:3] == ["git", "rev-list", "--parents"]:
                            output = "head first second\n" if merge else "head first\n"
                        elif args[:2] == ["git", "rev-parse"]:
                            output = "tree\n" if args[-1] == "head^{tree}" or same_tree else "other\n"
                        elif args[:2] == ["gh", "api"]:
                            if read == "failed":
                                raise subprocess.CalledProcessError(1, args)
                            output = json.dumps([{"check_runs": checks}]) if read == "success" else ""
                        elif args[:3] == ["gh", "run", "download"]:
                            for part, present in ((1, report_1), (2, report_2), (3, report_3)):
                                if present:
                                    part_dir = coverage / f"coverage-part-{part}"
                                    part_dir.mkdir(parents=True, exist_ok=True)
                                    (part_dir / "tested-tree.txt").write_text("tree\n")
                                    (part_dir / "lcov.info").write_text("SF:example.ts\nend_of_record\n")
                            output = ""
                        else:
                            raise AssertionError(args)
                        return subprocess.CompletedProcess(args, 0, output, "")

                    with mock.patch.object(publish_tested.subprocess, "run", side_effect=command):
                        actual = publish_tested.decide("head", "owner/repo", coverage)
                    expected = (merge and same_tree and tests == "success" and package == "success" and
                                read == "success" and tests_app and package_app and report_1 and report_2 and report_3)
                    self.assertEqual(actual, "42" if expected else None)
                    cases += 1
            self.assertEqual(cases, 24576)
            print(f"decision: all {cases} input combinations checked")

    def test_bad_or_empty_answers_do_not_skip(self):
        for answer in ("", "null", "{}", "[]", "not json", '[{"check_runs": null}]'):
            with self.subTest(answer=answer), mock.patch.object(publish_tested, "git_output") as git:
                git.side_effect = ["head first second", "tree", "tree"]
                with mock.patch.object(publish_tested, "gh_output", return_value=answer):
                    self.assertIsNone(publish_tested.decide("head", "owner/repo", pathlib.Path("unused")))

    def test_ambiguous_checks_or_different_runs_do_not_skip(self):
        def check(name, run):
            return {"name": name, "status": "completed", "conclusion": "success", "app": {"id": 15368},
                    "details_url": f"https://github.com/owner/repo/actions/runs/{run}/job/12"}

        tests = check("Verify PR - Tests", 42)
        package = check("Verify PR - Package", 42)
        for checks in ([tests, check("Verify PR - Package", 43)], [tests, tests, package]):
            with self.subTest(checks=checks), mock.patch.object(publish_tested, "git_output") as git:
                git.side_effect = ["head first second", "tree", "tree"]
                with mock.patch.object(publish_tested, "gh_output", return_value=json.dumps([{"check_runs": checks}])) as gh:
                    self.assertIsNone(publish_tested.decide("head", "owner/repo", pathlib.Path("unused")))
                    self.assertEqual(gh.call_count, 1)

    def test_real_git_and_cli_with_a_stand_in_github(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            repo = root / "repo"
            repo.mkdir()
            bin_dir = root / "bin"
            bin_dir.mkdir()
            gh = bin_dir / "gh"
            gh.write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
if sys.argv[1] == "api":
    if os.environ.get("READ_FAIL"):
        sys.exit(1)
    checks = [{"name": name, "status": "completed", "conclusion": "success", "app": {"id": 15368},
               "details_url": "https://github.com/owner/repo/actions/runs/42/job/12"}
              for name in ("Verify PR - Tests", "Verify PR - Package")]
    print(json.dumps([{"check_runs": checks}]))
elif sys.argv[1:3] == ["run", "download"]:
    if os.environ.get("REPORT_STATE") == "download-failed":
        sys.exit(1)
    root = pathlib.Path(sys.argv[sys.argv.index("--dir") + 1])
    for part in (1, 2, 3):
        dest = root / f"coverage-part-{part}"
        dest.mkdir(parents=True)
        if part != int(os.environ.get("BAD_PART", "2")) or os.environ.get("REPORT_STATE") != "missing-tree":
            (dest / "tested-tree.txt").write_text(os.environ.get("TESTED_TREE", ""))
        if part != int(os.environ.get("BAD_PART", "2")) or os.environ.get("REPORT_STATE") != "missing-report":
            (dest / "lcov.info").write_text("" if os.environ.get("REPORT_STATE") == "empty-report" else "SF:example.ts\\nend_of_record\\n")
else:
    sys.exit(2)
''')
            gh.chmod(0o755)
            env = {**os.environ, "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"],
                   "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull,
                   "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.com",
                   "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.com",
                   "GITHUB_REPOSITORY": "owner/repo", "RUNNER_TEMP": str(root)}

            def git(*args):
                return subprocess.run(["git", *args], cwd=repo, env=env, check=True,
                                      capture_output=True, text=True).stdout.strip()

            git("init", "-q", "-b", "main")
            git("commit", "-q", "--allow-empty", "-m", "base")
            base = git("rev-parse", "HEAD")
            git("checkout", "-q", "-b", "change")
            (repo / "change").write_text("change")
            git("add", "change")
            git("commit", "-q", "-m", "change")
            parent = git("rev-parse", "HEAD")
            tree = git("rev-parse", "HEAD^{tree}")
            git("checkout", "-q", "main")
            git("merge", "-q", "--no-ff", "change", "-m", "merge")
            matching = git("rev-parse", "HEAD")
            git("checkout", "-q", "--detach", base)
            (repo / "other").write_text("other")
            git("add", "other")
            git("commit", "-q", "-m", "other")
            git("merge", "-q", "--no-ff", parent, "-m", "different tree")
            different = git("rev-parse", "HEAD")

            def run(commit, tested_tree=tree, read_fail=False, report_state="", cwd=repo):
                output = root / "output"
                output.unlink(missing_ok=True)
                result = subprocess.run([sys.executable, str(SCRIPT)], cwd=cwd, capture_output=True, text=True,
                                        env={**env, "GITHUB_SHA": commit, "GITHUB_OUTPUT": str(output),
                                             "TESTED_TREE": tested_tree, "READ_FAIL": "1" if read_fail else "",
                                             "REPORT_STATE": report_state})
                self.assertEqual(result.returncode, 0, result.stderr)
                return output.read_text().strip()

            self.assertEqual(run(matching), "skip=true\nrun_id=42")
            shallow = root / "shallow"
            subprocess.run(["git", "clone", "-q", "--depth", "2", "--branch", "main", repo.as_uri(), str(shallow)],
                           env=env, check=True, capture_output=True, text=True)
            self.assertEqual(run(matching, cwd=shallow), "skip=true\nrun_id=42")
            self.assertEqual(run(base), "skip=false")
            self.assertEqual(run("not-a-commit"), "skip=false")
            self.assertEqual(run(different), "skip=false")
            self.assertEqual(run(matching, read_fail=True), "skip=false")
            self.assertEqual(run(matching, tested_tree="wrong"), "skip=false")
            for state in ("download-failed", "missing-tree", "missing-report", "empty-report"):
                with self.subTest(report_state=state):
                    self.assertEqual(run(matching, report_state=state), "skip=false")
            for state in ("missing-tree", "missing-report"):
                with self.subTest(report_state=state, part=3), mock.patch.dict(env, {"BAD_PART": "3"}):
                    self.assertEqual(run(matching, report_state=state), "skip=false")


if __name__ == "__main__":
    unittest.main()
