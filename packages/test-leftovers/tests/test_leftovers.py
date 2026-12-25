"""Checks leftovers.py with real processes and the real Docker daemon.

The rule: a test run that is killed leaves no containers, images it built, networks, volumes, processes or temporary
folders once the next run has begun, and that next run touches nothing of a run still in progress and no image that
tests keep for later runs. Needs docker, bash and node; the tests that use docker are skipped without it.
Run with `python3 -m unittest discover -s tests` from packages/test-leftovers.
"""

import itertools
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

import leftovers

PACKAGE = pathlib.Path(leftovers.__file__).resolve().parent
SOURCE = leftovers.shlex.quote(str(PACKAGE / "leftovers.sh"))
CONFIGURE_JEST = PACKAGE.parent / "configure-jest" / "src"
# Its Dockerfile declares a volume, so every container of it brings an anonymous one.
IMAGE = "prom/alertmanager:v0.34.1"
# Makes one of everything through each docker command that makes something, then says what it made. The run
# then waits for its standard input to close, and ends as a finished run does.
MAKE = f"""
set -eu
# macOS mktemp -d ignores TMPDIR, so it would make this folder outside the run's own.
work=$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")
mkdir "$work/read-only" && touch "$work/read-only/file" && chmod 500 "$work/read-only"
network=$(docker network create "leftovers-$$")
volume=$(docker volume create)
# Each image differs, because Docker gives two builds of the same content one id.
build() {{ printf 'FROM {IMAGE}\nENV BUILT_WITH="%s"\n' "$*" | docker "$@" --quiet -; }}
build=$(build build --tag "leftovers-$$" --tag "leftovers-$$:again")
image_build=$(build image build)
buildx_build=$(build buildx build --load)
builder_build=$(build builder build)
run=$(docker run -d --rm --network "$network" -v "$volume:/named" "$build")
create=$(docker create {IMAGE})
container_run=$(docker container run -d {IMAGE})
container_create=$(docker container create --network "$network" {IMAGE})
tail -f "$work/read-only/file" </dev/null >/dev/null 2>&1 &
process=$!
anonymous=$(docker inspect -f '{{{{range .Mounts}}}}{{{{.Name}}}} {{{{end}}}}' "$run" "$create" "$container_run" "$container_create")
echo "containers $run $create $container_run $container_create"
echo "images $build $image_build $buildx_build $builder_build"
echo "networks $network"
echo "volumes $volume" $anonymous
echo "processes $process"
echo "folders $HOME_OPS_TEST_FOLDER $work"
echo made
"""
# How a test run begins in each language, runs MAKE and waits.
RUNS = {
    "Python": [sys.executable, "-c", f"""
import subprocess, sys
sys.path.insert(0, {str(PACKAGE)!r})
import leftovers
leftovers.begin()
subprocess.run(["sh", "-c", {MAKE!r}], check=True)
sys.stdin.read()
"""],
    "bash": ["bash", "-c", f". {SOURCE}\nsh -c {leftovers.shlex.quote(MAKE)} || exit\ncat"],
    "jest": ["node", "-e", f"""
const at = {json.dumps(str(CONFIGURE_JEST))}
require(at + "/begin-test-run")()
require("child_process").execFileSync("sh", ["-c", {json.dumps(MAKE)}], {{ stdio: "inherit" }})
process.stdin.resume().on("end", () => require(at + "/end-test-run")())
"""],
}
# The docker of a scope. It renames the label, so a run in the scope and one outside it cannot find each other's things.
# Under the label's usual name everything belongs to this test's process: a run outside leaves it alone while the test
# goes on, and removes it if the test is killed.
SCOPED_DOCKER = """#!{python} -I
import os, sys
arguments = [argument.replace({label!r}, {scoped!r}) for argument in sys.argv[1:]]
if "--label" in arguments:
    at = arguments.index("--label")
    arguments[at:at] = ["--label", {owned!r}]
os.execv({docker!r}, ["docker", *arguments])
"""


def docker_usable():
    return shutil.which("docker") and subprocess.run(["docker", "info"], capture_output=True).returncode == 0


def exists(kind, name):
    if kind == "folders":
        return os.path.exists(name)
    if kind == "processes":
        return leftovers.started(int(name)) is not None
    return subprocess.run(["docker", kind.rstrip("s"), "inspect", name], capture_output=True).returncode == 0


class RunCase(unittest.TestCase):
    def setUp(self):
        # Another test's runs, which begin beside this one's. They have a scope too, so that a cleanup broken by an
        # edit does not look for the label of the computer's real runs.
        self.others = self.scoped(os.environ)
        self.environment = self.scoped(self.others)
        # For the cleanup that a test calls in this process.
        path = mock.patch.dict(os.environ, PATH=self.environment["PATH"])
        path.start()
        self.addCleanup(path.stop)

    def scoped(self, environment):
        """The environment for runs that begin outside any run and share a folder and a Docker label with no others."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        scoped = {name: value for name, value in environment.items() if name not in (leftovers.OWNER, leftovers.FOLDER)}
        scoped["TMPDIR"] = directory.name
        docker = shutil.which("docker", path=environment["PATH"])
        if docker:
            shim = pathlib.Path(directory.name) / "bin" / "docker"
            shim.parent.mkdir()
            shim.write_text(SCOPED_DOCKER.format(
                python=sys.executable, docker=docker, label=leftovers.LABEL,
                scoped=f"{leftovers.LABEL}.{pathlib.Path(directory.name).name}",
                owned=f"{leftovers.LABEL}={leftovers.owner_of(os.getpid())}"))
            shim.chmod(0o755)
            scoped["PATH"] = f"{shim.parent}{os.pathsep}{environment['PATH']}"
        return scoped

    def start(self, command):
        process = subprocess.Popen(command, env=self.environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(process.wait)
        self.addCleanup(process.stdin.close)
        self.addCleanup(process.stdout.close)
        return process

    def made_by(self, process):
        made = {}
        for line in iter(process.stdout.readline, "made\n"):
            self.assertNotEqual(line, "", "the run ended before it had made everything")
            kind, *names = line.split()
            made[kind] = names
        self.assertEqual({kind: len(names) for kind, names in made.items()},
                         {"containers": 4, "images": 4, "networks": 1, "volumes": 6, "processes": 1, "folders": 2})
        return made

    def left(self, made):
        return {kind: [name for name in names if exists(kind, name)] for kind, names in made.items()}


@unittest.skipUnless(docker_usable(), "docker is not available")
class LeftoversTests(RunCase):
    nothing = {"containers": [], "images": [], "networks": [], "volumes": [], "processes": [], "folders": []}

    def test_the_next_run_removes_what_a_killed_run_left_and_leaves_a_run_in_progress_alone(self):
        for killed_kind, next_kind in zip(RUNS, [*RUNS][1:] + [*RUNS][:1]):
            with self.subTest(killed=killed_kind, next=next_kind):
                killed, going = self.start(RUNS[killed_kind]), self.start(RUNS[killed_kind])
                left, used = self.made_by(killed), self.made_by(going)
                # Not the process started here: a node installed by Volta runs as a child of Volta's own.
                owner = (pathlib.Path(left["folders"][0]) / "owner").read_text()
                os.kill(int(owner.split(".")[1]), signal.SIGKILL)
                killed.wait()
                subprocess.run(["bash", "-c", f". {SOURCE}"], env=self.others, check=True)
                self.assertEqual(self.left(left), left)

                following = self.start(RUNS[next_kind])
                made = self.made_by(following)
                self.assertEqual(self.left(left), self.nothing)
                self.assertEqual(self.left(used), used)

                going.stdin.close()
                self.assertEqual(going.wait(), 0)
                self.assertEqual(self.left(used), self.nothing)
                self.assertEqual(self.left(made), made)
                following.stdin.close()
                self.assertEqual(following.wait(), 0)

    def test_a_run_that_finishes_leaves_nothing(self):
        for kind, command in RUNS.items():
            with self.subTest(run=kind):
                process = self.start(command)
                made = self.made_by(process)
                process.stdin.close()
                self.assertEqual(process.wait(), 0)
                self.assertEqual(self.left(made), self.nothing)

    def test_a_shell_test_that_is_asked_to_stop_leaves_nothing(self):
        process = self.start(RUNS["bash"])
        made = self.made_by(process)
        process.send_signal(signal.SIGTERM)
        # bash acts on a signal once the command it waits for, here cat, has ended.
        process.stdin.close()
        process.wait()
        self.assertEqual(self.left(made), self.nothing)

    def test_a_container_that_a_test_removes_itself_takes_its_anonymous_volume_with_it(self):
        done = subprocess.run(["bash", "-c", f"""
set -eu
. {SOURCE}
for remove in "rm --force" "container rm --force"; do
  container=$(docker create {IMAGE})
  docker inspect -f '{{{{range .Mounts}}}}{{{{.Name}}}}{{{{end}}}}' "$container"
  docker $remove "$container" >/dev/null
done
"""], env=self.environment, capture_output=True, text=True, check=True)
        volumes = done.stdout.split()
        self.assertEqual(len(volumes), 2)
        self.assertEqual([volume for volume in volumes if exists("volumes", volume)], [])

    def test_an_image_kept_for_later_runs_and_one_built_outside_a_run_stay(self):
        for end in ("exit", "kill -KILL $$"):
            with self.subTest(end=end):
                done = subprocess.run(["bash", "-c", f"""
set -eu
build() {{ echo 'FROM {IMAGE}' | docker build --quiet "$@" -; }}
build --label built=outside
. {SOURCE}
build
build --label {leftovers.KEPT}
{end}
"""], env=self.environment, capture_output=True, text=True)
                outside, own, kept = images = done.stdout.split()
                self.addCleanup(subprocess.run, ["docker", "image", "rm", "--force", *images], capture_output=True)
                subprocess.run(["bash", "-c", f". {SOURCE}"], env=self.environment, check=True)
                self.assertEqual({image: exists("images", image) for image in images}, {outside: True, own: False, kept: True})

    def test_images_that_another_run_removes_during_a_cleanup_do_not_stop_it(self):
        ended = f"{leftovers.LABEL}={leftovers.here()}.{os.getpid()}.1.{int(time.time())}"
        run_docker = leftovers.output

        def docker(*arguments, **options):
            return subprocess.run(["docker", *arguments], check=True, capture_output=True, text=True, **options).stdout.strip()

        for removed_by_another in (1, 2):
            with self.subTest(removed_by_another=removed_by_another):
                images = [docker("build", "--quiet", "--label", ended, "-", input=f"FROM {IMAGE}\nENV BUILT={name}\n") for name in "ab"]
                network = docker("network", "create", "--label", ended, f"leftovers-{os.getpid()}-{removed_by_another}")

                def after_another_run(*command, **options):
                    if command[1:3] == ("image", "inspect"):
                        subprocess.run(["docker", "image", "rm", "--force", *images[:removed_by_another]], capture_output=True)
                    return run_docker(*command, **options)

                with mock.patch.object(leftovers, "output", after_another_run):
                    leftovers.remove(leftovers.ended, self.environment["TMPDIR"])
                self.assertEqual(self.left({"images": images, "networks": [network]}), {"images": [], "networks": []})

    def test_a_run_inside_another_belongs_to_the_outer_one(self):
        inner = f"{leftovers.shlex.join(RUNS['Python'])} </dev/null"
        outer = self.start(["bash", "-c", f". {SOURCE}\n{inner} || exit\necho ended\ncat"])
        made = self.made_by(outer)
        self.assertEqual(outer.stdout.readline(), "ended\n")
        self.assertEqual(self.left(made), made)
        outer.stdin.close()
        outer.wait()
        self.assertEqual(self.left(made), self.nothing)


class ProcessTests(RunCase):
    # Begins a run, starts a process of it, says that process's id and waits.
    run_with_a_process = [sys.executable, "-c", f"""
import os, subprocess, sys
sys.path.insert(0, {str(PACKAGE)!r})
import leftovers
leftovers.begin()
silent = {{"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}}
print(subprocess.Popen(["tail", "-f", os.environ["TMPDIR"] + "/owner"], **silent).pid, flush=True)
sys.stdin.read()
"""]

    def folder_of_a_run(self):
        return pathlib.Path(tempfile.mkdtemp(prefix=leftovers.PREFIX, dir=self.environment["TMPDIR"]))

    @staticmethod
    def write_owner(folder, start):
        (folder / "owner").write_text(f"{leftovers.here()}.{os.getpid()}.{start}.{int(time.time())}")

    def test_a_child_that_a_test_forks_does_not_end_its_parents_run(self):
        done = subprocess.run([sys.executable, "-c", f"""
import os, sys
sys.path.insert(0, {str(PACKAGE)!r})
import leftovers
leftovers.begin()
child = os.fork()
if child == 0:
    sys.exit(0)
os.waitpid(child, 0)
print(os.path.isdir(os.environ["TMPDIR"]))
"""], env=self.environment, capture_output=True, text=True, check=True)
        self.assertEqual(done.stdout, "True\n")

    def test_only_a_process_that_has_certainly_ended_counts_as_ended(self):
        """Every process state, seen from the same place and from another one, on each side of a day."""
        going = self.start(["cat"])
        gone = self.start(["true"])
        gone.wait()
        zombie = subprocess.Popen(["true"])
        self.addCleanup(zombie.wait)
        while self.state(zombie.pid) != "Z":
            time.sleep(0.01)
        platforms = ["linux", "darwin"] if sys.platform == "linux" else [sys.platform]
        for platform in platforms:
            # ps answers on Linux as it does on macOS, except that only macOS has the boot's id in sysctl.
            with mock.patch.object(sys, "platform", platform), mock.patch.object(leftovers, "here", lambda: "here"):
                start = leftovers.started(going.pid)
                processes = {"going": (going.pid, start), "reused": (going.pid, "1"), "gone": (gone.pid, start),
                             "zombie": (zombie.pid, start)}
                for place, state, days in itertools.product(("here", "elsewhere"), processes, (0, 0.9, 1.1)):
                    with self.subTest(platform=platform, place=place, state=state, days=days):
                        pid, began = processes[state]
                        owner = f"{place}.{pid}.{began}.{int(time.time() - days * leftovers.DAY)}"
                        expected = state != "going" if place == "here" else days > 1
                        self.assertEqual(leftovers.ended(owner), expected)
        for owner in ("", "someone-else", "here.1.2"):
            self.assertFalse(leftovers.ended(owner))

    @staticmethod
    def state(pid):
        return subprocess.run(["ps", "-o", "state=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()[:1]

    def test_only_a_process_that_names_a_path_in_the_folder_of_an_ended_run_is_stopped(self):
        ended = self.folder_of_a_run()
        going = ended.with_name(f"{ended.name}2")
        going.mkdir()
        self.write_owner(ended, "1")
        self.write_owner(going, leftovers.started(os.getpid()))
        arguments = {f"{ended}/config": False, f"--socket={ended}": False, f"{going}/config": True, ended.name: True}
        processes = {argument: self.start([sys.executable, "-c", "import sys; sys.stdin.read()", argument]) for argument in arguments}
        leftovers.remove(leftovers.ended, self.environment["TMPDIR"])
        self.assertEqual({argument: process.poll() is None for argument, process in processes.items()}, arguments)

    def test_a_run_that_ends_or_begins_stops_no_process_of_a_run_still_going(self):
        going, ending = self.start(self.run_with_a_process), self.start(self.run_with_a_process)
        used, own = (int(process.stdout.readline()) for process in (going, ending))
        ending.stdin.close()
        self.assertEqual(ending.wait(), 0)
        self.assertIsNone(leftovers.started(own))
        self.start(self.run_with_a_process).stdout.readline()
        self.assertIsNotNone(leftovers.started(used))

    def test_a_shell_that_names_the_folder_of_an_ended_run_is_not_stopped_under_a_run_started_from_it(self):
        ended = self.folder_of_a_run()
        # The shell waits for the run rather than becoming it, because it has another command after it.
        from_a_shell = ["sh", "-c", '"$@"; exit $?', f"{ended}/notes", *self.run_with_a_process]
        going = self.start(from_a_shell)
        going.stdout.readline()
        # Only now, or the first run would have removed the folder already and the second would look for nothing.
        self.write_owner(ended, "1")
        beginning = self.start(from_a_shell)
        beginning.stdout.readline()
        self.assertFalse(ended.exists())
        for shell in (going, beginning):
            shell.stdin.close()
            self.assertEqual(shell.wait(), 0)

    def test_a_folder_whose_run_was_killed_before_it_wrote_its_owner_goes_after_a_day(self):
        for days, stays in ((0.9, True), (1.1, False)):
            folder = self.folder_of_a_run()
            os.utime(folder, (time.time() - days * leftovers.DAY,) * 2)
            leftovers.remove(leftovers.ended, self.environment["TMPDIR"])
            self.assertEqual(folder.exists(), stays)


if __name__ == "__main__":
    unittest.main()
