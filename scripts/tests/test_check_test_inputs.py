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
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("check_test_inputs", HERE.parent / "bin" / "check-test-inputs.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def trace_log(workdir, command):
    """Runs `sh -c <command>` under strace as Nx does, inside an outer shell that is not the task;
    returns the trace file."""
    log = pathlib.Path(workdir) / "strace.log"
    outer = f"cat {workdir}/outer-only.txt; sh -c '{command}'"
    subprocess.run(
        ["strace", "-f", "-y", "-s", "4096", "-qq", "-e", f"trace={check.TRACED}", "-o", str(log), "sh", "-c", outer],
        cwd=workdir,
        check=True,
        capture_output=True,
    )
    return log


def trace(workdir, command):
    return check.read_accesses(trace_log(workdir, command), workdir, {command})[0]


class TraceFolder(unittest.TestCase):
    """A folder with files to read, a subfolder and a program in it."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = os.path.realpath(self.tmp.name)
        os.makedirs(f"{self.dir}/sub")
        for name in ("outer-only.txt", "in-cwd.txt", "sub/in-sub.txt", "sibling.txt"):
            pathlib.Path(self.dir, name).write_text("x")
        # A compiled program, because the interpreter of a script opens the script, and that open
        # names the file whatever directory the audit thinks the process is in.
        shutil.copy(shutil.which("true"), f"{self.dir}/sub/tool")

    def paths(self, command):
        return {p for p, kind in trace(self.dir, command) if kind != "write" and p.startswith(self.dir)}


class ReadAccessesTests(TraceFolder):
    def test_a_relative_read_resolves_against_the_working_directory(self):
        self.assertIn(f"{self.dir}/in-cwd.txt", self.paths("cat in-cwd.txt"))

    def test_a_path_named_after_cd_resolves_against_the_new_directory(self):
        # An open carries the kernel's path for the file it opened; an exec names only the path it
        # was given, so the audit resolves that against the directory the process has moved to.
        paths = self.paths("cd sub && ./tool && cat ../sibling.txt")
        self.assertIn(f"{self.dir}/sub/tool", paths)
        self.assertIn(f"{self.dir}/sibling.txt", paths)

    def test_a_read_by_a_child_process_counts(self):
        self.assertIn(f"{self.dir}/in-cwd.txt", self.paths("sh -c \"cat in-cwd.txt\""))

    def test_a_file_the_command_writes_is_not_a_read(self):
        self.assertNotIn(f"{self.dir}/written.txt", self.paths("echo hi > written.txt"))

    def test_what_the_outer_process_reads_is_not_the_tasks(self):
        self.assertNotIn(f"{self.dir}/outer-only.txt", self.paths("cat in-cwd.txt"))

    def test_a_folder_changed_before_its_threads_start_is_theirs_too(self):
        # Review finding, the case firstmate-vm's ci_parts.py runs: the process changes folder
        # first, and its threads, which share the folder, then start the tests.
        pathlib.Path(self.dir, "threads.py").write_text(
            "import os, subprocess, threading\n"
            "os.chdir('sub')\n"
            "thread = threading.Thread(target=subprocess.run, args=[['./tool']])\n"
            "thread.start()\n"
            "thread.join()\n"
        )
        reads = trace(self.dir, "python3 threads.py")
        self.assertIn((f"{self.dir}/sub/tool", "exec"), reads)
        self.assertEqual([], [c for c, kind in reads if kind == "unknown"])

    def test_a_trace_that_gives_one_id_to_two_processes_is_refused(self):
        # Review finding: the audit keeps one parent and one folder for each id, so a reused id
        # would join two processes. The shell starts the second cat after the first has ended, as
        # an id is only reused then; the trace is the real one with the second cat's id made the
        # first's.
        command = "cat in-cwd.txt; cat sibling.txt"
        lines = trace_log(self.dir, command).read_text().splitlines(keepends=True)
        first, second = (
            next(line.split()[0] for line in lines if re.match(rf'^\d+\s+execve\("[^"]*/cat", \["cat", "{name}"\]', line))
            for name in ("in-cwd.txt", "sibling.txt")
        )
        reused = [re.sub(rf"= {second}\b", f"= {first}", re.sub(rf"^{second}\b", first, line)) for line in lines]
        log = pathlib.Path(self.dir, "reused.log")
        log.write_text("".join(reused))
        reads = check.read_accesses(log, self.dir, {command})[0]
        self.assertIn((f"the trace gives process id {first} to more than one process", "unknown"), reads)


def clone_return_orders(lines):
    """The trace's lines in each order strace can print a clone's return in among the child's calls.

    For each clone, the return goes before the child's first call and after each of its calls, the
    parent's calls after the clone staying after its return. The clone prints split, as strace
    prints a call another process's line interrupts: its entry right after the parent's previous
    call, which is before the child's first call. Yields (child pid, how many of its calls print
    before the return, the lines)."""
    calls = list(check.join_split_lines(lines))
    for i, (parent, call) in enumerate(calls):
        m = check.RESULT.match(call)
        if not m or m.group(1) not in ("clone", "clone3", "fork", "vfork") or m.group(3) == "?" or int(m.group(3)) <= 0:
            continue
        child = m.group(3)
        rest = calls[:i] + calls[i + 1:]
        child_at = [j for j, (pid, _) in enumerate(rest) if pid == child]
        entry = (parent, f"{call[:m.end(2)]} <unfinished ...>")
        resumed = (parent, f"<... {m.group(1)} resumed>{call[m.end(2):]}")
        before_clone = max([j for j, (pid, _) in enumerate(rest[:i]) if pid == parent], default=-1) + 1
        for k in range(len(child_at) + 1):
            at = child_at[k - 1] + 1 if k else (child_at[0] if child_at else i)
            later = [j for j in range(i, at) if rest[j][0] == parent]
            order = [c for j, c in enumerate(rest[:at]) if j not in later] + [resumed] + [rest[j] for j in later] + rest[at:]
            order.insert(before_clone, entry)
            yield child, k, [f"{pid} {text}\n" for pid, text in order]


class CloneOrderBoundedTests(TraceFolder):
    """Bug fix: strace may print a child's calls, such as a vfork child's exec, before its parent's
    clone returns.

    Rule: whatever order strace prints a parent's clone return in among its child's calls, the audit
    resolves the child's exec of ./tool against the folder the child started in and its own chdir
    and fchdir calls, or refuses the exec when the trace does not name that folder. Bound: one real
    trace of each command below; for each clone in it, one at a time, its return at every place
    among its child's calls, the rest of the trace as recorded. It does not reach threads that share
    a folder or an id given to two processes."""

    # A command goes on after ./tool so that the shell does not exec it in place.
    COMMANDS = (
        # The shell changes folder and then starts ./tool.
        "cd sub && ./tool && cat ../sibling.txt",
        # The subshell changes folder itself and execs ./tool.
        "(cd sub && exec ./tool); cat sibling.txt",
        # Python changes folder with fchdir and execs ./tool.
        "python3 fchdir.py; cat sibling.txt",
    )

    def setUp(self):
        super().setUp()
        pathlib.Path(self.dir, "fchdir.py").write_text(
            "import os\nos.fchdir(os.open('sub', os.O_RDONLY))\nos.execv('./tool', ['./tool'])\n"
        )

    def orders(self, command, lines):
        """Each reordered trace's reads; checks the return of the clone that started ./tool was
        tried before the child's first call and after its exec."""
        tool = {line.split()[0] for line in lines if re.match(r'^\d+\s+execve\("\./tool"', line)}
        tried = set()
        for child, k, order in clone_return_orders(lines):
            log = pathlib.Path(self.dir, "reordered.log")
            log.write_text("".join(order))
            yield (child, k), check.read_accesses(log, self.dir, {command})[0]
            if child in tool:
                tried.add(k)
        self.assertEqual(1, len(tool), command)
        calls = [call for pid, call in check.join_split_lines(lines) if pid in tool]
        after_exec = next(i for i, call in enumerate(calls) if call.startswith('execve("./tool"')) + 1
        self.assertLessEqual({0, after_exec}, tried, command)

    def test_a_child_resolves_paths_in_its_own_folder_wherever_its_parents_clone_returns(self):
        for command in self.COMMANDS:
            lines = trace_log(self.dir, command).read_text().splitlines(keepends=True)
            for at, reads in self.orders(command, lines):
                paths = {p for p, kind in reads if kind == "exec"}
                self.assertIn(f"{self.dir}/sub/tool", paths, (command, at))
                self.assertNotIn(f"{self.dir}/tool", paths, (command, at))

    def test_an_exec_after_an_fchdir_strace_did_not_name_is_refused_wherever_its_parents_clone_returns(self):
        # Review finding: strace -y names the folder of the descriptor fchdir gets; the trace is the
        # real one with that name taken out, as it reads when strace cannot tell it.
        command = self.COMMANDS[2]
        lines = [re.sub(r"^(\d+\s+fchdir\(\d+)<[^>]*>", r"\1", line)
                 for line in trace_log(self.dir, command).read_text().splitlines(keepends=True)]
        self.assertEqual(1, sum(bool(re.match(r"^\d+\s+fchdir\(\d+\)", line)) for line in lines))
        for at, reads in self.orders(command, lines):
            refused = [c for c, kind in reads if kind == "unknown"]
            self.assertEqual(1, len(refused), (at, refused))
            self.assertRegex(refused[0], r"^process \d+ calls execve on \./tool in a folder the audit cannot tell, "
                                          r"after an fchdir to a folder strace did not name$")
            self.assertFalse({p for p, kind in reads if kind == "exec" and p.endswith("/tool")}, at)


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
    cannot tell the two apart or cannot tell which host folder a mount binds. Bound: every sequence of
    up to three of the option forms below, after each global prefix and each way to name the
    subcommand, then an image and a container command that looks like a mount. Each form carries the
    mount it binds, written out here, not read from the code, or None when the start must fail."""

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
        (["--mount", "type=bind,src=../g,dst=/g"], ["/repo/apps/g"]), (["--mount", "target=/anonymous"], []),
        (["--made-up-option", "x"], None), (["-X"], None),
        (["--volumes-from", "other"], None), (["--volume-driver", "local"], None), (["-v", "~/cache:/c"], None),
        (["--mount", "type=bind,target=/no-source"], None), (["--mount", "type=npipe,source=p,target=/p"], None),
        (["--mount", "type=volume,source=data,target=/d,volume-opt=o=bind,volume-opt=device=/repo/apps"], None),
        (["--mount", 'type=bind,"source=/repo/apps/h,i",target=/h'], None),
        (["--mount", "Type=Bind,Source=/repo/apps/k,Target=/k"], ["/repo/apps/k"]),
        (["--mount", "type=bind,source=/repo/apps/l,src=/repo/apps/m,target=/m"], ["/repo/apps/m"]),
        (["--mount", "Type=Volume,Source=data,Volume-Opt=o=bind,Target=/d"], None),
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
                     ["docker", "port", "c", "9428/tcp"], ["docker", "volume", "create", "data"]):
            self.assertEqual(([], None), check.container_mounts(argv, self.CWD), argv)

    def test_commands_that_bind_host_folders_out_of_the_audits_sight_fail(self):
        # A volume with driver options can be a bind of a host folder, and compose, stack and
        # service read their mounts from a definition rather than from docker's arguments.
        for argv in (["docker", "volume", "create", "--opt", "type=none", "--opt", "o=bind", "--opt", "device=/repo/apps", "data"],
                     ["docker", "volume", "create", "-d", "local-persist", "data"], ["docker", "compose", "up", "-d"],
                     ["docker", "--context", "default", "compose", "run", "t"], ["docker", "stack", "deploy", "-c", "stack.yml", "s"],
                     ["docker", "service", "create", "--mount", "type=bind,source=/repo/apps,target=/a", "alpine"]):
            mounts, why = check.container_mounts(argv, self.CWD)
            self.assertIsNotNone(why, argv)


class ExecModeTests(unittest.TestCase):
    """The task wrapper against the real strace and the real Nx inputs of string-utils:test.

    A rejected audit must be a failed task: Nx stores a result only for a task that succeeded, so
    an unaudited pass can never be replayed. The fixture reads one tracked file inside the
    project and one tracked file of another project, which string-utils does not declare."""

    cwd = check.ROOT / "packages" / "string-utils"
    own = "package.json"
    other = "../../apps/pve/project.json"

    def run_task(self, command, audit=True, args=(), token=None, target=("string-utils", "test"), stdin=None):
        env = {**os.environ, "NX_NO_CLOUD": "true"}
        env.update(zip(["NX_TASK_TARGET_PROJECT", "NX_TASK_TARGET_TARGET", "NX_TASK_TARGET_CONFIGURATION"], target))
        env.pop("NX_CLOUD_ACCESS_TOKEN", None)
        env.pop("AUDIT_TEST_INPUTS", None)
        if token is not None:
            env["NX_CLOUD_ACCESS_TOKEN"] = token
        if audit:
            env["AUDIT_TEST_INPUTS"] = "1"
        return subprocess.run(
            [sys.executable, str(check.ROOT / "scripts/bin/check-test-inputs.py"), "--exec", command, *args],
            cwd=self.cwd, env=env, text=True, capture_output=True, stdin=stdin,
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

    def test_the_test_never_gets_the_nx_cloud_token_audited_or_not(self):
        # Review finding: the cache stores a test's output, and only Nx needs the token.
        for audit in (True, False):
            result = self.run_task('test -z "${NX_CLOUD_ACCESS_TOKEN+set}"', audit=audit, token="ro-0c8e1f2a9b7d4e6f")
            self.assertEqual(0, result.returncode, f"audit={audit}: {result.stderr}")

    def test_a_read_through_a_folder_link_the_test_removed_counts_as_the_file_it_reached(self):
        # Review findings: the playbook tests link a temporary folder to repository files, and the
        # folder is gone by the time the trace is judged; an open for reading and writing reads too.
        # A shell redirect opens the file and looks at nothing else, so only the path strace gives
        # the descriptor names the file it reached. <> opens without truncating.
        for redirect in ("<", "<>"):
            with self.subTest(redirect=redirect):
                result = self.run_task(f'd="$(mktemp -d)" && ln -s "$(pwd)/../../apps/pve" "$d/pve" && : {redirect} "$d/pve/project.json"; rm -rf "$d"')
                self.assertEqual(1, result.returncode, result.stderr)
                self.assertIn("reads apps/pve/project.json, which its inputs do not declare", result.stderr)

    def test_a_look_through_a_tracked_folder_link_counts_as_the_file_it_reaches(self):
        # Review finding: apps/pve/src/deploy/library is a tracked link to packages/ansible/library.
        result = self.run_task("test -e ../../apps/pve/src/deploy/library/secret_file.py")
        self.assertEqual(1, result.returncode, result.stderr)
        self.assertIn("reads packages/ansible/library/secret_file.py, which its inputs do not declare", result.stderr)

    def test_a_pass_that_starts_a_tool_without_a_version_input_fails_the_task(self):
        result = self.run_task("perl -e 1")
        self.assertEqual(1, result.returncode)
        self.assertIn("starts perl", result.stderr)

    def test_a_library_lookup_through_the_images_ldconfig_passes(self):
        # Hosted cold run: tests on the runner started ldconfig, and the audit failed them. Python's
        # library lookup runs /sbin/ldconfig -p, a tool of the image that ImageVersion stands for.
        result = self.run_task("python3 -c 'import ctypes.util; ctypes.util.find_library(\"c\")'")
        self.assertEqual(0, result.returncode, result.stderr)

    def test_a_relative_exec_after_a_thread_changed_the_folder_it_shares_fails_the_task(self):
        # Review finding: threads share one folder, and the audit keeps a folder for each process on
        # its own, so once one thread changes it the others' folder is not known.
        result = self.run_task(
            "python3 -c 'import os, subprocess, threading; thread = threading.Thread(target=os.chdir, args=[\"/usr/bin\"]); "
            "thread.start(); thread.join(); subprocess.run([\"./true\"])'"
        )
        self.assertEqual(1, result.returncode, result.stderr)
        self.assertRegex(result.stderr, r"FAIL  string-utils:test: process \d+ calls execve on \./true in a folder the audit "
                                        r"cannot tell, after process \d+ changed the folder it shares with it, so the audit "
                                        r"cannot tell what it reads")

    def run_with_docker(self, command, name="docker", target=("string-utils", "test")):
        """Runs the task with a program by that name ahead on PATH that starts nothing.

        The audit reads only the arguments the test passes to docker; the container itself runs
        under the Docker daemon, outside the trace, so a real daemon would add nothing it sees."""
        with tempfile.TemporaryDirectory() as bin_dir:
            docker = pathlib.Path(bin_dir, name)
            docker.write_text("#!/bin/sh\nexit 0\n")
            docker.chmod(0o755)
            with unittest.mock.patch.dict(os.environ, {"PATH": f"{bin_dir}:{os.environ['PATH']}"}):
                return self.run_task(command, target=target)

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

    def test_a_tracked_link_under_a_mounted_folder_is_keyed_by_its_text_not_judged_as_a_file(self):
        # Hosted cold run: firstmate-vm's tests mount src/deployment, whose tracked link library
        # points to packages/ansible/library, outside the mount, and the audit failed them for it.
        # Nx's file list leaves the link out; the link key holds its text.
        result = self.run_with_docker(
            'docker run --rm -v "$(git rev-parse --show-toplevel)/resources/firstmate-vm/src/deployment:/deployment:ro" alpine true',
            target=("firstmate-vm", "test/ci-part", "part-1"),
        )
        self.assertEqual(0, result.returncode, result.stderr)

    def test_a_target_whose_inputs_leave_out_the_link_key_fails_the_task(self):
        # Review finding: without the key, a test that mounts, looks at or reads through a link
        # could replay a pass stored before the link was pointed at other files. string-utils'
        # clean target has the project's files as inputs and none of testShared.
        result = self.run_task(f"cat {self.own}", target=("string-utils", "clean"))
        self.assertEqual(1, result.returncode, result.stderr)
        self.assertIn(f"string-utils:clean: its inputs do not hold the link key ({check.LINK_KEY})", result.stderr)

    def test_the_stdin_every_task_shares_stays_blocking_while_the_audit_runs(self):
        # Hosted cold run: Nx hands every task the step's stdin, one empty pipe. The audit's own
        # Nx call marked it non-blocking while it ran, and in gaming-pc's tests beside it
        # ansible-playbook exited at once, as it requires blocking IO on stdin.
        read, write = os.pipe()
        os.close(write)
        made_non_blocking = threading.Event()
        done = threading.Event()

        def watch():
            while not done.is_set():
                if not os.get_blocking(read):
                    made_non_blocking.set()

        watcher = threading.Thread(target=watch)
        watcher.start()
        try:
            result = self.run_task(f"cat {self.own}", stdin=read)
        finally:
            done.set()
            watcher.join()
            os.close(read)
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertFalse(made_non_blocking.is_set(), "the task's shared stdin was made non-blocking during the audit")

    def test_the_command_gets_a_blocking_stdin_of_its_own_audited_or_not(self):
        # Hosted cold run: the shared stdin was non-blocking, as a Node start in another task
        # leaves it, and ansible-playbook in tailscale's update test exited at once.
        read, write = os.pipe()
        os.close(write)
        os.set_blocking(read, False)
        try:
            for audit in (True, False):
                result = self.run_task(
                    "python3 -c 'import os, sys; sys.exit(0 if os.get_blocking(0) else 9)'", audit=audit, stdin=read)
                self.assertEqual(0, result.returncode, f"audit={audit}: {result.stderr}")
        finally:
            os.close(read)

    def test_the_docker_clis_query_of_a_plugins_metadata_starts_no_container(self):
        # Hosted cold run: docker info, which the firstmate-vm tests run, starts the runner's
        # compose plugin with this one argument, and the audit failed every part for it.
        query = self.run_with_docker('"$(command -v docker-compose)" docker-cli-plugin-metadata', name="docker-compose")
        self.assertEqual(0, query.returncode, query.stderr)
        start = self.run_with_docker("docker-compose up -d", name="docker-compose")
        self.assertEqual(1, start.returncode)
        self.assertIn("starts docker-compose, which starts containers from a definition the audit does not read", start.stderr)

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
        return check.target_inputs(target)

    def test_every_kind_of_cacheable_test_is_keyed_on_the_audit_and_its_mode(self):
        for target in ("string-utils:test", "pve:test", "firstmate-vm:test/ci-part", "firstmate-vm:test/not-python"):
            found = self.inputs(target)
            self.assertIn("scripts/bin/check-test-inputs.py", found["files"], target)
            self.assertIn("AUDIT_TEST_INPUTS", found["environment"], target)

    def test_the_key_changes_when_the_docker_daemon_stops_answering(self):
        # Review finding: tests that need the daemon skip without it, so a pass stored while it was
        # down holds fewer tests and must not be replayed where it answers.
        docker = [r for r in self.inputs("pve:test")["runtime"] if r.split()[0] == "docker"]
        self.assertEqual(1, len(docker), docker)
        with tempfile.TemporaryDirectory() as folder:
            answers = [
                subprocess.run(["sh", "-c", docker[0]], env={**os.environ, **extra}, text=True, capture_output=True).stdout
                for extra in ({}, {"DOCKER_HOST": f"unix://{folder}/no-daemon.sock"})
            ]
        self.assertIn("Server:", answers[0], "this check needs a Docker daemon that answers")
        self.assertNotIn("Server:", answers[1])
        # Docker 29 says "check if ... the daemon is running"; earlier clients "Is the docker daemon running?".
        self.assertRegex(answers[1], r"daemon (is )?running")
        self.assertNotEqual(answers[0], answers[1], answers)


class LinkKeyTests(unittest.TestCase):
    """The link key's command, run in a repository of its own, as Nx runs it from the top folder.

    Review finding: a path or a link's text may hold whatever a printed list would separate them
    with, and two different sets of links must still give two different keys."""

    def key(self, links):
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run(["git", "init", "-q", folder], check=True)
            for path, text in links:
                os.symlink(text, os.path.join(folder, path))
            subprocess.run(["git", "add", "--", *(path for path, _ in links)], cwd=folder, check=True)
            return subprocess.run(
                [sys.executable, str(check.ROOT / "scripts/bin/check-test-inputs.py"), "--links"],
                cwd=folder, text=True, capture_output=True, check=True,
            ).stdout

    def test_links_whose_paths_or_text_hold_separators_give_different_keys(self):
        for one, other in (
            ([["a -> b", "c"]], [["a", "b -> c"]]),
            ([["x", "y\nz -> w"]], [["x", "y"], ["z", "w"]]),
        ):
            with self.subTest(one=one, other=other):
                first, second = self.key(one), self.key(other)
                self.assertNotEqual(first, second)
                self.assertEqual(one, json.loads(first))
                self.assertEqual(other, json.loads(second))


class CacheOrderTests(unittest.TestCase):
    """The order of events across runs, against the real Nx cache in an empty cache folder.

    Rule: a result an audited run receives, from the cache or from its own pass, was produced by an
    audited run of the same audit code that passed its audit. Each order is one a spec of the design
    found breaks the rule when one part of the design is dropped: the audit mode, the audit code or
    the storing of a task only after its audit."""

    def run_nx(self, cache_dir, audited, root=check.ROOT, extra=None):
        """Runs string-utils:test once; returns hit, miss or failed, and the run's output."""
        env = {**os.environ, "NX_DAEMON": "false", "NX_NO_CLOUD": "true", "NX_CACHE_DIRECTORY": cache_dir, **(extra or {})}
        env.pop("AUDIT_TEST_INPUTS", None)
        if audited:
            env["AUDIT_TEST_INPUTS"] = "1"
        done = subprocess.run(
            ["yarn", "nx", "run", "string-utils:test", "--excludeTaskDependencies", "--output-style=static"],
            cwd=root, env=env, text=True, capture_output=True,
        )
        output = done.stdout + done.stderr
        if done.returncode != 0:
            return "failed", output
        return ("hit" if "1/1 hit" in done.stdout else "miss"), output

    def outcomes(self, runs):
        """Runs each (label, run_nx keyword arguments) in one empty cache; returns (label, outcome)."""
        with tempfile.TemporaryDirectory(dir=os.environ.get("TRACE_LOG_DIR")) as cache_dir:
            events = []
            for label, kwargs in runs:
                outcome, output = self.run_nx(cache_dir, **kwargs)
                events.append((label, outcome))
                self.outputs.append(output)
        return events

    def setUp(self):
        self.outputs = []

    def scratch_checkout(self, folder):
        """A copy of this checkout, with its uncommitted edits, that a test may change.

        It has its own copy of the installed packages, hard-linked where the file system allows:
        Node follows a linked .yarn folder back to this checkout, and Yarn's resolution then mixes
        the two. The copy shares no git state, so this checkout's files and index stay as they are."""
        copy = pathlib.Path(folder, "checkout")

        def git(*args, cwd=check.ROOT):
            # A failure names git's own message, which a CalledProcessError's text leaves out.
            done = subprocess.run(["git", *args], cwd=cwd, text=True, capture_output=True)
            if done.returncode != 0:
                raise AssertionError(f"git {' '.join(args)} exited {done.returncode}: {done.stderr}")
            return done.stdout

        git("clone", "--quiet", "--shared", "--no-checkout", str(check.ROOT), str(copy))
        git("checkout", "--quiet", git("rev-parse", "HEAD").strip(), "--", ".", ":!.yarn/cache", cwd=copy)
        for name in (git("diff", "--name-only", "HEAD") + git("ls-files", "--others", "--exclude-standard")).splitlines():
            if name.startswith(".yarn/"):
                continue
            if (check.ROOT / name).exists():
                (copy / name).parent.mkdir(parents=True, exist_ok=True)
                (copy / name).write_bytes((check.ROOT / name).read_bytes())
            else:
                (copy / name).unlink(missing_ok=True)

        def link_or_copy(source, target):
            try:
                os.link(source, target)
            except OSError:
                shutil.copy2(source, target)

        for name in ("cache", "unplugged"):
            shutil.copytree(check.ROOT / ".yarn" / name, copy / ".yarn" / name, symlinks=True, copy_function=link_or_copy)
        shutil.copy2(check.ROOT / ".yarn/install-state.gz", copy / ".yarn/install-state.gz")
        return copy

    def test_only_an_audited_pass_is_replayed_to_an_audited_run(self):
        events = self.outcomes([
            ("ordinary", {"audited": False}),
            ("audited", {"audited": True}),
            ("audited", {"audited": True}),
            ("ordinary", {"audited": False}),
        ])
        self.assertEqual(
            [("ordinary", "miss"), ("audited", "miss"), ("audited", "hit"), ("ordinary", "hit")],
            events, self.outputs,
        )

    def test_a_rejected_audit_stores_nothing_and_the_next_audited_pass_runs_and_is_stored(self):
        # NODE_OPTIONS is not an input, so the rejected run and the clean ones share one key. The
        # rejected run's node loads a tracked file of another project, which string-utils does not
        # declare, and the test itself still passes.
        undeclared = {"NODE_OPTIONS": f'--require "{check.ROOT / "apps/pve/package.json"}"'}
        events = self.outcomes([
            ("rejected", {"audited": True, "extra": undeclared}),
            ("audited", {"audited": True}),
            ("audited", {"audited": True}),
        ])
        self.assertEqual([("rejected", "failed"), ("audited", "miss"), ("audited", "hit")], events, self.outputs)
        self.assertIn("reads apps/pve/package.json, which its inputs do not declare", self.outputs[0])

    def test_an_edit_to_the_audit_misses_every_pass_the_old_audit_stored(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get("TRACE_LOG_DIR")) as folder:
            copy = self.scratch_checkout(folder)
            audit = copy / "scripts/bin/check-test-inputs.py"
            with tempfile.TemporaryDirectory(dir=os.environ.get("TRACE_LOG_DIR")) as cache_dir:
                events = [("old audit", self.run_nx(cache_dir, audited=True, root=copy)[0])]
                audit.write_text(audit.read_text() + "\n# A change to the audit, as an edit would make.\n")
                events += [("new audit", self.run_nx(cache_dir, audited=True, root=copy)[0]) for _ in range(2)]
        self.assertEqual([("old audit", "miss"), ("new audit", "miss"), ("new audit", "hit")], events)

    def test_a_link_pointed_at_other_files_misses_every_pass_stored_before(self):
        # Review finding: Nx's file list leaves out firstmate-vm's tracked link src/deployment/library,
        # which its tests mount into containers, so only the link key can see it pointed at the
        # mount's own files folder, whose files Nx already hashes and which stay as they are. The
        # key is in every cacheable test's inputs, so string-utils' pass misses too.
        with tempfile.TemporaryDirectory(dir=os.environ.get("TRACE_LOG_DIR")) as folder:
            copy = self.scratch_checkout(folder)
            link = copy / "resources/firstmate-vm/src/deployment/library"
            with tempfile.TemporaryDirectory(dir=os.environ.get("TRACE_LOG_DIR")) as cache_dir:
                events = [("before", self.run_nx(cache_dir, audited=True, root=copy)[0])]
                link.unlink()
                link.symlink_to("files")
                events += [("pointed elsewhere", self.run_nx(cache_dir, audited=True, root=copy)[0]) for _ in range(2)]
        self.assertEqual([("before", "miss"), ("pointed elsewhere", "miss"), ("pointed elsewhere", "hit")], events)


if __name__ == "__main__":
    unittest.main()
