"""Tests of scripts/bin/check-test-inputs.py against real strace logs.

Intent: the check must report a tracked file a test reads outside its inputs, and only that.
"""

import contextlib
import importlib.util
import io
import itertools
import json
import unittest.mock
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("check_test_inputs", HERE.parent / "bin" / "check-test-inputs.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def trace(workdir, command):
    """Runs `sh -c <command>` under strace as Nx does, inside an outer shell that is not the task."""
    log = pathlib.Path(workdir) / "strace.log"
    outer = f"cat {workdir}/outer-only.txt; sh -c '{command}'"
    subprocess.run(
        ["strace", "-f", "-y", "-s", "4096", "-qq", "-e", f"trace={check.TRACED}", "-o", str(log), "sh", "-c", outer],
        cwd=workdir,
        check=True,
        capture_output=True,
    )
    return check.read_accesses(log.read_text().splitlines(), workdir, {command})[0]


class ReadAccessesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = os.path.realpath(self.tmp.name)
        os.makedirs(f"{self.dir}/sub")
        for name in ("outer-only.txt", "in-cwd.txt", "sub/in-sub.txt", "sibling.txt"):
            pathlib.Path(self.dir, name).write_text("x")

    def paths(self, command):
        return {p for p, kind in trace(self.dir, command) if kind != "write" and p.startswith(self.dir)}

    def test_a_relative_read_resolves_against_the_working_directory(self):
        self.assertIn(f"{self.dir}/in-cwd.txt", self.paths("cat in-cwd.txt"))

    def test_a_read_after_cd_resolves_against_the_new_directory(self):
        paths = self.paths("cd sub && cat in-sub.txt && cat ../sibling.txt")
        self.assertIn(f"{self.dir}/sub/in-sub.txt", paths)
        self.assertIn(f"{self.dir}/sibling.txt", paths)

    def test_a_read_by_a_child_process_counts(self):
        self.assertIn(f"{self.dir}/in-cwd.txt", self.paths("sh -c \"cat in-cwd.txt\""))

    def test_a_file_the_command_writes_is_not_a_read(self):
        self.assertNotIn(f"{self.dir}/written.txt", self.paths("echo hi > written.txt"))

    def test_what_the_outer_process_reads_is_not_the_tasks(self):
        self.assertNotIn(f"{self.dir}/outer-only.txt", self.paths("cat in-cwd.txt"))


class UndeclaredFilesTests(unittest.TestCase):
    def test_only_tracked_files_outside_the_inputs_are_gaps(self):
        root = str(check.ROOT) + os.sep
        reads = [
            (root + "apps/a/declared.txt", "read"),
            (root + "apps/b/undeclared.txt", "read"),
            (root + "apps/b/untracked-output.txt", "read"),
            (root + ".yarn/cache/pkg.zip", "read"),
            ("/usr/lib/libc.so", "read"),
        ]
        tracked = {"apps/a/declared.txt", "apps/b/undeclared.txt", ".yarn/cache/pkg.zip"}
        self.assertEqual(["apps/b/undeclared.txt"], check.undeclared_files(reads, {"apps/a/declared.txt"}, tracked))


class ContainerMountsBoundedTests(unittest.TestCase):
    """A bounded check of container_mounts over every docker start up to three options long.

    Rule: whatever options a test passes to docker run or create, the audit counts each folder bound
    into the container, never an argument of the container's own command, and fails the start when it
    cannot tell the two apart. Bound: every sequence of up to three of the option forms below, after
    each global prefix and each way to name the subcommand, then an image and a container command that
    looks like a mount. Each form carries the mount it binds, written out here, not read from the code."""

    CWD = "/repo/apps/pve"
    FORMS = [
        (["--rm"], []), (["-it"], []), (["-d"], []), (["--name", "t"], []), (["--name=t"], []),
        (["-e", "A=1"], []), (["--env", "B=--volume"], []), (["-w", "/src"], []), (["-p", "127.0.0.1::9428"], []),
        (["--user", "1000:1000"], []), (["--network", "net"], []), (["-v", "data:/data"], []), (["-v", "/cache"], []),
        (["--mount", "type=volume,source=data,target=/d"], []), (["--mount", "type=tmpfs,target=/t"], []),
        (["-v", "/repo/apps/a:/a:ro"], ["/repo/apps/a"]), (["-v/repo/apps/b:/b"], ["/repo/apps/b"]),
        (["--volume", "/repo/apps/c:/c"], ["/repo/apps/c"]), (["--volume=/repo/apps/d:/d"], ["/repo/apps/d"]),
        (["-dv", "/repo/apps/e:/e"], ["/repo/apps/e"]), (["-v", "./tests:/t"], ["/repo/apps/pve/tests"]),
        (["--mount", "type=bind,source=/repo/apps/f,target=/f,readonly"], ["/repo/apps/f"]),
        (["--mount", "type=bind,src=../g,dst=/g"], ["/repo/apps/g"]),
        (["--made-up-option", "x"], None), (["-X"], None),
    ]
    PREFIXES = [[], ["--context", "default"], ["-H", "unix:///run/docker.sock"], ["--debug"]]
    SUBCOMMANDS = [["run"], ["create"], ["container", "run"]]
    TAIL = ["alpine", "sh", "-c", "true", "-v", "/repo/apps/not-a-mount:/x"]

    def test_every_start_up_to_three_options_reports_exactly_its_mounts_or_fails(self):
        cases = 0
        for length in range(4):
            for forms in itertools.product(self.FORMS, repeat=length):
                options = [arg for form, _ in forms for arg in form]
                readable = all(mounts is not None for _, mounts in forms)
                expected = [m for _, mounts in forms for m in (mounts or [])]
                for prefix in self.PREFIXES:
                    for sub in self.SUBCOMMANDS:
                        argv = ["docker", *prefix, *sub, *options, *self.TAIL]
                        mounts, unknown = check.container_mounts(argv, self.CWD)
                        cases += 1
                        if readable:
                            self.assertEqual((expected, None), (mounts, unknown), argv)
                        else:
                            self.assertIsNotNone(unknown, argv)
        self.assertEqual(sum(len(self.FORMS) ** n for n in range(4)) * len(self.PREFIXES) * len(self.SUBCOMMANDS), cases)

    def test_other_docker_commands_bind_nothing(self):
        # The forms the alerting and pve tests use around their containers.
        for argv in (["docker", "build", "--tag", "x", "-"], ["docker", "rm", "-fv", "c"], ["docker", "network", "create", "n"],
                     ["docker", "port", "c", "9428/tcp"]):
            self.assertEqual(([], None), check.container_mounts(argv, self.CWD), argv)


class ExecModeTests(unittest.TestCase):
    """The task wrapper against the real strace and the real Nx inputs of string-utils:test.

    A rejected audit must be a failed task: Nx stores a result only for a task that succeeded, so
    an unaudited pass can never be replayed. The fixture reads one tracked file inside the
    project and one tracked file of another project, which string-utils does not declare."""

    cwd = check.ROOT / "packages" / "string-utils"
    own = "package.json"
    other = "../../apps/pve/project.json"

    def run_task(self, command, audit=True, args=()):
        env = {**os.environ, "NX_TASK_TARGET_PROJECT": "string-utils", "NX_TASK_TARGET_TARGET": "test", "NX_NO_CLOUD": "true"}
        env.pop("NX_CLOUD_ACCESS_TOKEN", None)
        env.pop("AUDIT_TEST_INPUTS", None)
        if audit:
            env["AUDIT_TEST_INPUTS"] = "1"
        return subprocess.run(
            [sys.executable, str(check.ROOT / "scripts/bin/check-test-inputs.py"), "--exec", command, *args],
            cwd=self.cwd, env=env, text=True, capture_output=True,
        )

    def test_a_pass_that_reads_only_declared_files_succeeds(self):
        self.assertEqual(0, self.run_task(f"cat {self.own}").returncode)

    def test_a_pass_that_reads_an_undeclared_file_fails_the_task(self):
        result = self.run_task(f"cat {self.own} {self.other}")
        self.assertEqual(1, result.returncode)
        self.assertIn("apps/pve/project.json", result.stderr)

    def test_a_failing_command_keeps_its_exit_status(self):
        self.assertEqual(3, self.run_task("exit 3").returncode)

    def test_without_a_token_or_a_request_the_command_runs_unaudited(self):
        self.assertEqual(0, self.run_task(f"cat {self.other}", audit=False).returncode)

    def test_arguments_after_the_command_reach_it_audited_or_not(self):
        for audit in (True, False):
            result = self.run_task("printf '[%s]'", audit=audit, args=["two words", "--flag"])
            self.assertEqual("[two words][--flag]", result.stdout, f"audit={audit}")

    def test_a_pass_that_starts_a_tool_without_a_version_input_fails_the_task(self):
        result = self.run_task("perl -e 1")
        self.assertEqual(1, result.returncode)
        self.assertIn("starts perl", result.stderr)

    def run_with_docker(self, command):
        """Runs the task with a docker that starts nothing ahead on PATH.

        The audit reads only the arguments the test passes to docker; the container itself runs
        under the Docker daemon, outside the trace, so a real daemon would add nothing it sees."""
        with tempfile.TemporaryDirectory() as bin_dir:
            docker = pathlib.Path(bin_dir, "docker")
            docker.write_text("#!/bin/sh\nexit 0\n")
            docker.chmod(0o755)
            with unittest.mock.patch.dict(os.environ, {"PATH": f"{bin_dir}:{os.environ['PATH']}"}):
                return self.run_task(command)

    def test_a_pass_that_mounts_an_undeclared_folder_into_a_container_fails_the_task(self):
        # The shape of firstmate-vm's provisioned dashboard test, which mounts a folder of another
        # project. --name takes a value, so the mount after it is still one of docker's options.
        result = self.run_with_docker('docker run --rm --name t -v "$(pwd)/../../apps/pve/tests:/tests:ro" alpine true')
        self.assertEqual(1, result.returncode)
        self.assertIn("mounts apps/pve/tests into a container", result.stderr)

    def test_a_bind_mount_given_with_the_mount_option_counts_too(self):
        result = self.run_with_docker(
            'docker run --rm --mount "type=bind,source=$(pwd)/../../apps/pve,target=/pve,readonly" alpine true'
        )
        self.assertEqual(1, result.returncode)
        self.assertIn("mounts apps/pve into a container", result.stderr)

    def test_a_mount_of_a_declared_folder_passes(self):
        result = self.run_with_docker('docker run --rm -it -v "$(pwd):/src:ro" -w /src alpine python3 -m unittest -v')
        self.assertEqual(0, result.returncode, result.stderr)

    def test_a_container_start_with_an_option_the_audit_does_not_know_fails_the_task(self):
        result = self.run_with_docker("docker run --rm --made-up-option x alpine true")
        self.assertEqual(1, result.returncode)
        self.assertIn("starts a docker container with --made-up-option, an option the audit does not know", result.stderr)

    def test_a_container_start_whose_arguments_the_trace_cut_short_fails_the_task(self):
        # strace keeps the first 4096 bytes of each argument (-s 4096), so a longer one, such as a
        # script given inline, leaves the mounts after it unread.
        result = self.run_with_docker(
            'docker run --rm --env "SCRIPT=$(printf %5000s | tr " " x)" -v "$(pwd)/../../apps/pve:/pve" alpine true'
        )
        self.assertEqual(1, result.returncode)
        self.assertIn("starts docker with arguments the trace does not hold whole", result.stderr)

    def test_a_pass_that_left_no_usable_trace_fails_the_task(self):
        # Real strace always records the command it starts, so the stand-in is the tracer's answer:
        # the command succeeded and the trace holds no start of it and no reads.
        untraced = subprocess.CompletedProcess(["strace"], 0, "", "")
        env = {"NX_TASK_TARGET_PROJECT": "string-utils", "NX_TASK_TARGET_TARGET": "test", "AUDIT_TEST_INPUTS": "1"}
        stderr = io.StringIO()
        with unittest.mock.patch.dict(os.environ, env), unittest.mock.patch.object(
            check, "traced", return_value=(untraced, [], set())
        ), contextlib.redirect_stderr(stderr):
            status = check.exec_command("true")
        self.assertEqual(1, status)
        self.assertIn("left no trace", stderr.getvalue())

    def test_an_unreadable_tracked_file_list_fails_the_audit(self):
        failed = subprocess.CompletedProcess(["git", "ls-files"], 128, "", "fatal: not a git repository")
        with unittest.mock.patch.object(check, "sh", return_value=failed):
            with self.assertRaises(SystemExit):
                check.tracked_files()


class CacheKeyTests(unittest.TestCase):
    """The audit changes what a stored result means, so it must change the key.

    The captain chose to reuse only audited passes: an ordinary local pass must not satisfy an
    audited run, and an edit to the audit must miss every pass the old audit stored."""

    def inputs(self, target):
        env = {**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true"}
        done = subprocess.run(["yarn", "nx", "show", "target", "inputs", target, "--json"], cwd=check.ROOT, env=env, text=True, capture_output=True)
        self.assertEqual(0, done.returncode, done.stderr)
        return json.loads(done.stdout)

    def test_every_kind_of_cacheable_test_is_keyed_on_the_audit_and_its_mode(self):
        for target in ("string-utils:test", "pve:test", "firstmate-vm:test/ci-part", "firstmate-vm:test/not-python"):
            found = self.inputs(target)
            self.assertIn("scripts/bin/check-test-inputs.py", found["files"], target)
            self.assertIn("AUDIT_TEST_INPUTS", found["environment"], target)


class CacheOrderTests(unittest.TestCase):
    """The order of events across runs, against the real Nx cache in an empty cache folder.

    A pass available to an audited run was made by an audited run of the same audit: an ordinary
    pass stored first is not replayed to an audited run, an audited pass is replayed to audited
    runs only, and an ordinary run keeps reading its own result."""

    def run_nx(self, cache_dir, audited):
        env = {**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true", "NX_CACHE_DIRECTORY": cache_dir}
        env.pop("AUDIT_TEST_INPUTS", None)
        if audited:
            env["AUDIT_TEST_INPUTS"] = "1"
        done = subprocess.run(
            ["yarn", "nx", "run", "string-utils:test", "--excludeTaskDependencies", "--output-style=static"],
            cwd=check.ROOT, env=env, text=True, capture_output=True,
        )
        self.assertEqual(0, done.returncode, done.stdout + done.stderr)
        return "hit" if "1/1 hit" in done.stdout else "miss"

    def test_only_an_audited_pass_is_replayed_to_an_audited_run(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get("TRACE_LOG_DIR")) as cache_dir:
            events = [
                ("ordinary", self.run_nx(cache_dir, audited=False)),
                ("audited", self.run_nx(cache_dir, audited=True)),
                ("audited", self.run_nx(cache_dir, audited=True)),
                ("ordinary", self.run_nx(cache_dir, audited=False)),
            ]
        self.assertEqual(
            [("ordinary", "miss"), ("audited", "miss"), ("audited", "hit"), ("ordinary", "hit")],
            events,
        )


class AuditOrderSpecTests(unittest.TestCase):
    """A bounded check of every order of runs, over a model of how Nx stores and replays a test.

    Rule: a result an audited run receives, from the cache or from its own pass, was produced by an
    audited run of the same audit code that passed its audit. The model's key has the parts Nx
    hashes (the audit mode and the audit code; CacheKeyTests ties both to the real inputs) and
    stores only a task that succeeded; a rejected audit fails the task. Bound: every sequence of up to six runs, each one
    ordinary or audited, under audit code 1 or 2, passing or failing its audit. The broken models
    drop one part of the design and must each have a counterexample.

    This is a spec check of the model, not a run of Nx. Each counterexample has its own check on
    the real code, and the three differ in kind:
      mode dropped       - CacheOrderTests runs that order on real Nx (a runtime check).
      audit code dropped - CacheKeyTests asserts the script is a real input (an input assertion,
                           not a runtime check); the transcript evidence/cache-identity.txt shows
                           an edited script missing the old pass on real Nx.
      storage before audit - ExecModeTests fails the task on a rejected audit, and
                           evidence/audit-order.txt shows two rejected pve runs, neither a hit."""

    BOUND = 6
    RUNS = [(mode, code, passes) for mode in ("ordinary", "audited") for code in (1, 2) for passes in (True, False)]

    @staticmethod
    def violations(sequence, key_mode=True, key_code=True, store_before_audit=False):
        cache = {}
        for mode, code, passes in sequence:
            key = (mode if key_mode else None, code if key_code else None)
            result = cache.get(key)
            if result is None:
                if passes or (store_before_audit and mode == "audited"):
                    result = (mode, code, passes)
                    cache[key] = result
                if not passes and mode == "audited":
                    result = None
            if mode == "audited" and result is not None and result != ("audited", code, True):
                return True
        return False

    def counterexamples(self, **design):
        for length in range(1, self.BOUND + 1):
            for sequence in itertools.product(self.RUNS, repeat=length):
                if self.violations(sequence, **design):
                    return sequence
        return None

    def test_the_designed_key_and_storage_order_admit_no_unaudited_reuse(self):
        self.assertIsNone(self.counterexamples())

    def test_each_broken_design_has_a_counterexample(self):
        ordinary_then_audited = (("ordinary", 1, True), ("audited", 1, True))
        self.assertEqual(ordinary_then_audited, self.counterexamples(key_mode=False))
        self.assertEqual((("audited", 1, True), ("audited", 2, True)), self.counterexamples(key_code=False))
        self.assertEqual((("audited", 1, False), ("audited", 1, True)), self.counterexamples(store_before_audit=True))


if __name__ == "__main__":
    unittest.main()
