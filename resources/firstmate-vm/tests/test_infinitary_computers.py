"""Checks src/deployment/files/infinitary-computers, its timer and the Infinitary computers dashboard.

The user's words: "I want a grafana dashboard to communicate details of all infinitary instances
connected to firstmate. Some things I want to know: metrics, like CPU, memory, storage usage;
Projects per node, tasks per node". The approved plan adds four rules that hold in every case, so
each is checked over every case up to a bound:

1. A figure the app does not give is not sent, and never sent as 0.
2. Each started, unfinished task counts once, on one computer.
3. The sender makes the three reads and no other request.
4. No task title, key, person's activity, process name or address is sent.

The readings in fixtures/infinitary-computers.json are real ones the app recorded, with made-up
names and ids. The device list and task board there follow the types of Infinitary 0.8.21's source.
The dashboard's own saved queries run against what the sender pushed to a VictoriaMetrics of the
cluster's version, through a Grafana of its chart's version (skipped without docker).

Run with `python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import contextlib
import copy
import http.server
import importlib.machinery
import importlib.util
import io
import itertools
import json
import os
import pathlib
import re
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
from unittest import mock

import leftovers
from test_otel_collector import Stack, docker_usable

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
SCRIPT = APP / "src" / "deployment" / "files" / "infinitary-computers"
DASHBOARD = APP.parent.parent / "deployments" / "base" / "grafana" / "dashboards" / "infinitary-computers.json"
SAVED = json.loads((APP / "tests" / "fixtures" / "infinitary-computers.json").read_text())
STUDIO, WINDOWS, TRAVEL = (f"{n * 8}-{n * 4}-4{n * 3}-8{n * 3}-{n * 12}" for n in "123")
RESOURCES, DEVICES, BOARD = "inf:computers:resources", "inf:devices:list", "inf:tasks:board"
READS = [f"api {RESOURCES} --json", f"api {RESOURCES} --json",
         f"api {DEVICES} --json", f'api {BOARD} {{"closed":false}} --json']

# A stand-in for infinitary-axi: logs the call, refuses the arguments Infinitary 0.8.21 refuses
# (argumentsOf in its src/core/axi/commandDoor.ts counts none for a request whose contract is a
# union, as computers' load is), then answers from a file named after the channel.
AXI = """#!/bin/sh
echo "$*" >> "$STANDIN/calls"
case "$2 $#" in
    "inf:computers:resources 3" | "inf:devices:list 3") ;;
    "inf:tasks:board 3") ;;
    "inf:tasks:board 4")
        case "$3" in
            '{"closed":false}' | '{"closed":true}') ;;
            *) echo "error: $2: argument 1: not {closed: boolean}" ; exit 1 ;;
        esac ;;
    *) echo "error: $2 takes 0 arguments, $(($# - 3)) given" ; exit 1 ;;
esac
[ -f "$STANDIN/$2" ] || { echo "error: Infinitary is not open" ; exit 1 ; }
cat "$STANDIN/$2"
"""


def load():
    loader = importlib.machinery.SourceFileLoader("infinitary_computers", str(SCRIPT))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("infinitary_computers", loader))
    loader.exec_module(module)
    return module


def answers(**states):
    """The three answers, with every computer as last read in reach unless `states` says otherwise."""
    readings = [copy.deepcopy(SAVED["readings"][name][states.get(name.replace("-", "_"), "fresh")])
                for name in ("firstmate", "studio-laptop", "windows-box", "travel-laptop")]
    devices = copy.deepcopy(SAVED["devices"])
    for device in devices:
        if states.get(device["name"].replace("-", "_")) == "unknown":
            device["inReach"] = False
    return {RESOURCES: {"computers": readings}, DEVICES: devices, BOARD: copy.deepcopy(SAVED["board"])}


def samples(lines):
    """Pushed lines as {(name, ((label, value), ...)): value}; a series sent twice is an error."""
    found = {}
    for text in lines:
        name, labels, value = re.fullmatch(r"(\w+)(?:\{(.*)\})? (\S+) \d+", text).groups()
        key = (name, tuple(sorted(re.findall(r'(\w+)="((?:[^"\\]|\\.)*)"', labels or ""))))
        if key in found:
            raise AssertionError(f"sent twice: {text}")
        found[key] = float(value)
    return found


def figures(found, computer):
    """One computer's series other than tasks, as {name without its prefix: value}."""
    return {name.removeprefix("infinitary_computer_"): value for (name, labels), value in found.items()
            if dict(labels).get("computer") == computer and name != "infinitary_computer_tasks"}


def tasks(found, computer):
    return {(dict(labels).get("project"), dict(labels)["state"]): value for (name, labels), value in found.items()
            if name == "infinitary_computer_tasks" and dict(labels)["computer"] == computer}


class StandIn:
    def __init__(self, cleanup):
        directory = tempfile.TemporaryDirectory()
        cleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        (self.root / "infinitary-axi").write_text(AXI)
        (self.root / "infinitary-axi").chmod(0o755)
        self.env = {"PATH": f"{self.root}:{os.environ['PATH']}", "STANDIN": str(self.root)}

    def say(self, given):
        for channel in (RESOURCES, DEVICES, BOARD):
            path = self.root / channel
            if channel in given:
                path.write_text(json.dumps({"channel": channel, "value": given[channel]}))
            else:
                path.unlink(missing_ok=True)

    def calls(self):
        return (self.root / "calls").read_text().splitlines()


class SenderTests(unittest.TestCase):
    def setUp(self):
        self.module = load()
        self.standin = StandIn(self.addCleanup)
        patched = mock.patch.dict(os.environ, self.standin.env)
        patched.start()
        self.addCleanup(patched.stop)
        self.waits = []

    def collect(self, given, now=1798206450.0):
        self.standin.say(given)
        lines, problems = self.module.collect(wait=self.waits.append, now=lambda: now)
        return samples(lines), problems

    def test_every_computer_in_reach_is_sent_with_its_saved_figures(self):
        found, problems = self.collect(answers())
        self.assertEqual(problems, [])
        first = figures(found, "firstmate")
        self.assertAlmostEqual(first.pop("cpu_used_ratio"), 0.2507, places=4)
        self.assertEqual(first, {
            "cpus": 32, "memory_total_bytes": 29996109824, "memory_used_bytes": 10802393088,
            "disk_total_bytes": 518933680128, "disk_used_bytes": 464761155584,
            "in_reach": 1, "last_seen_timestamp_seconds": 1798206450,
        })
        studio = figures(found, "studio-laptop")
        self.assertEqual((studio["cpus"], studio["memory_used_bytes"], studio["disk_used_bytes"]),
                         (18, 53671706624, 978737926 * 1000 + 144))
        self.assertIn(("infinitary_computer_in_reach", (("computer", "studio-laptop"), ("computer_id", STUDIO))), found)
        # A phone controls the first mate and runs no work.
        self.assertEqual(figures(found, "pocket-phone"), {})
        self.assertEqual(found[("infinitary_computers_last_success_timestamp_seconds", ())], 1798206450)
        self.assertEqual(tasks(found, "firstmate"), {
            ("home-ops", "working"): 1, ("home-ops", "waiting"): 1, ("Scratch", "working"): 0, ("Scratch", "waiting"): 1})
        self.assertEqual(tasks(found, "studio-laptop"), {("home-ops", "working"): 1, ("home-ops", "waiting"): 1})
        self.assertEqual(tasks(found, "windows-box"), {("Scratch", "working"): 0, ("Scratch", "waiting"): 1})
        self.assertEqual(tasks(found, "travel-laptop"), {(None, "working"): 0, (None, "waiting"): 0})
        # The app forgets a reading after 10 seconds.
        self.assertEqual(self.waits, [5])

    def test_a_computer_out_of_reach_sends_when_it_was_seen_and_its_tasks_but_no_load(self):
        found, problems = self.collect(answers(travel_laptop="unknown", studio_laptop="unknown"))
        self.assertEqual(problems, [])
        self.assertEqual(figures(found, "travel-laptop"), {"in_reach": 0, "last_seen_timestamp_seconds": 1798055106.047})
        self.assertEqual(tasks(found, "studio-laptop"), {("home-ops", "working"): 1, ("home-ops", "waiting"): 1})

    def test_a_new_computer_and_a_renamed_one_keep_their_ids(self):
        given = answers()
        computers = given[RESOURCES]["computers"]
        new = "55555555-5555-4555-8555-555555555555"
        computers.append({"computerId": new, "label": 'build "box" \\ 2', "reading": computers[2]["reading"]})
        given[DEVICES].append({**given[DEVICES][1], "id": new, "name": 'build "box" \\ 2'})
        computers[2]["label"] = "games-box"
        found, problems = self.collect(given)
        self.assertEqual(problems, [])
        self.assertEqual(figures(found, "games-box")["cpus"], 16)
        self.assertEqual(figures(found, "windows-box"), {})
        self.assertEqual(tasks(found, 'build \\"box\\" \\\\ 2'), {(None, "working"): 0, (None, "waiting"): 0})
        self.assertIn(("infinitary_computer_in_reach", (("computer", "games-box"), ("computer_id", WINDOWS))), found)

    def test_a_task_on_a_computer_that_was_removed_still_counts(self):
        given = answers()
        given[BOARD]["tasks"][4].update(executionDeviceId="gone", place={"name": "old-laptop", "where": ""})
        found, _ = self.collect(given)
        self.assertEqual(tasks(found, "old-laptop"), {("Scratch", "working"): 0, ("Scratch", "waiting"): 1})

    def test_a_read_that_fails_leaves_out_its_figures_and_the_success_time(self):
        for channel, gone in ((DEVICES, "infinitary_computer_in_reach"), (BOARD, "infinitary_computer_tasks")):
            with self.subTest(channel):
                given = answers()
                del given[channel]
                found, problems = self.collect(given)
                self.assertEqual(problems, [f"{channel}: error: Infinitary is not open"])
                names = {name for name, _ in found}
                self.assertNotIn(gone, names)
                self.assertNotIn("infinitary_computers_last_success_timestamp_seconds", names)
                self.assertIn("infinitary_computer_cpus", names)
        given = answers()
        del given[RESOURCES]
        self.assertEqual(self.collect(given), ({}, [f"{RESOURCES}: error: Infinitary is not open"]))

    def test_an_answer_of_another_shape_fails_the_run_and_sends_no_success_time(self):
        def renamed(channel, change):
            given = answers()
            change(given[channel])
            return given

        cases = {
            "a device without inReach": renamed(DEVICES, lambda a: a[0].pop("inReach")),
            "a computer missing from the devices": renamed(DEVICES, lambda a: a.pop(0)),
            "a task status of another name": renamed(BOARD, lambda a: a["tasks"][0].update(status="started")),
            "a crewmate's task that does not say where it runs": renamed(BOARD, lambda a: a["tasks"][2].pop("executionDeviceId")),
            "a board without tasks": renamed(BOARD, lambda a: a.pop("tasks")),
            "a reading status of another name": renamed(RESOURCES, lambda a: a["computers"][0]["reading"].update(status="ok")),
        }
        for name, given in cases.items():
            with self.subTest(name):
                found, problems = self.collect(given)
                self.assertEqual(len(problems), 1, problems)
                self.assertIn("unexpected answer", problems[0])
                self.assertNotIn("sentinel", problems[0])
                self.assertNotIn(("infinitary_computers_last_success_timestamp_seconds", ()), found)

    def test_the_program_pushes_what_it_read_and_exits_by_how_it_went(self):
        pushed = []

        class Receiver(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                pushed.append((self.path, self.rfile.read(int(self.headers["content-length"])).decode()))
                self.send_response(204)
                self.end_headers()

            def log_message(self, *_):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Receiver)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/api/v1/import/prometheus"

        def run():
            return subprocess.run([str(SCRIPT), "--push", url], capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)

        self.standin.say(answers())
        done = run()
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        self.assertEqual(self.standin.calls(), READS)
        [(path, body)] = pushed
        self.assertEqual(path, "/api/v1/import/prometheus")
        self.assertIn('infinitary_computer_cpus{computer="windows-box",computer_id="%s"} 16 ' % WINDOWS, body)

        given = answers()
        del given[BOARD]
        self.standin.say(given)
        done = run()
        self.assertEqual((done.returncode, done.stderr), (1, f"error: {BOARD}: error: Infinitary is not open\n"))
        self.assertEqual(len(pushed), 2)

    def test_a_store_that_is_down_fails_the_run(self):
        self.standin.say(answers())
        done = subprocess.run([str(SCRIPT), "--push", "http://127.0.0.1:9/"], capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
        self.assertEqual(done.returncode, 1)
        self.assertIn("error: could not push:", done.stderr)


class RuleTests(unittest.TestCase):
    """The plan's four rules, each over every case up to its bound, on the sender's own code.

    `ask` is replaced inside the loaded script, so these run thousands of cases without a process each."""

    def setUp(self):
        self.module = load()

    def collect(self, given):
        """What the script collects when each read answers as `given` says, and the reads it made.
        A channel's answer is taken in order when it is a list of one per call, and None fails it."""
        made, left = [], {channel: list(value) for channel, value in given.items()}

        def ask(request):
            made.append(request)
            answer = left[request[0]].pop(0)
            if answer is None:
                raise self.module.ReadFailed(request[0])
            return answer

        with mock.patch.object(self.module, "ask", ask):
            lines, problems = self.module.collect(wait=lambda _: None, now=lambda: 1798206450.0)
        return lines, problems, made

    def test_no_figure_is_sent_that_the_app_did_not_give(self):
        """Every mix of a computer's figures being there or not: reading fresh or not, used memory, each
        kind of disk list, the device in reach or not, and its last seen."""
        fresh = SAVED["readings"]["windows-box"]["fresh"]["reading"]
        startup = fresh["disks"][0]
        named = {"name": "data", "freeBytes": 1, "totalBytes": 2}
        count = 0
        for status, used, disks, in_reach, seen in itertools.product(
                ("fresh", "unknown"), (True, False), (None, [], [named], [startup], [named, startup]), (True, False), (True, False)):
            count += 1
            reading = copy.deepcopy(fresh) if status == "fresh" else {"status": "unknown", "reason": "stale"}
            if status == "fresh":
                del reading["disks"], reading["memoryUsedBytes"]
                reading.update({"memoryUsedBytes": 7} if used else {})
                reading.update({} if disks is None else {"disks": disks})
            device = {"id": WINDOWS, "inReach": in_reach, **({"seenAt": 5000} if seen else {})}
            view = {"computers": [{"computerId": WINDOWS, "label": "windows-box", "reading": reading}]}
            lines, problems, _ = self.collect({RESOURCES: [view, view], DEVICES: [[device]], BOARD: [None]})
            expected = {"in_reach"}
            if in_reach or seen:
                expected.add("last_seen_timestamp_seconds")
            if status == "fresh":
                expected |= {"cpu_used_ratio", "cpus", "memory_total_bytes"}
                if used:
                    expected.add("memory_used_bytes")
                if disks and startup in disks:
                    expected |= {"disk_total_bytes", "disk_used_bytes"}
            self.assertEqual(set(figures(samples(lines), "windows-box")), expected, (status, used, disks, in_reach, seen))
        self.assertEqual(count, 80)

    def test_each_started_unfinished_task_counts_once_on_its_own_computer(self):
        """Every board of up to two tasks: each status, each activity, a crewmate's task or another, two
        projects, on the first mate's computer, a paired one or a removed one."""
        given = answers()
        view = given[RESOURCES]
        kinds = []
        for status, activity, kind, project, where in itertools.product(
                ("open", "active", "done", "dropped"), ("starting", "running", "idle", "interrupted", None),
                ("work", "decision"), ("p-home", "p-scratch"), (None, STUDIO, "gone")):
            # Only a crewmate's task runs elsewhere.
            if kind != "work" and where is not None:
                continue
            task = {"kind": kind, "status": status, "activity": activity, "projectId": project}
            if kind == "work":
                task["executionDeviceId"] = where
            if where:
                task["place"] = {"name": "studio-laptop" if where == STUDIO else "old-laptop", "where": ""}
            kinds.append((task, where or "firstmate"))
        boards = 0
        for size in (0, 1, 2):
            for chosen in itertools.combinations_with_replacement(kinds, size):
                boards += 1
                board = {"projects": given[BOARD]["projects"], "tasks": [task for task, _ in chosen]}
                lines, problems, _ = self.collect({RESOURCES: [view, view], DEVICES: [given[DEVICES]], BOARD: [board]})
                self.assertEqual(problems, [])
                expected, counted = {}, {}
                for task, ident in chosen:
                    if task["status"] == "active":
                        state = "working" if task["activity"] in ("starting", "running") else "waiting"
                        key = (ident, {"p-home": "home-ops", "p-scratch": "Scratch"}[task["projectId"]], state)
                        expected[key] = expected.get(key, 0) + 1
                for (name, labels), value in samples(lines).items():
                    if name == "infinitary_computer_tasks" and value:
                        label = dict(labels)
                        counted[(label["computer_id"], label["project"], label["state"])] = value
                self.assertEqual(counted, expected, board)
        self.assertGreater(boards, 10000)

    def test_only_the_three_reads_are_made_whatever_they_answer(self):
        """Every way the four calls can go: answered, failed, or answered with another shape."""
        allowed = {(RESOURCES,), (DEVICES,), (BOARD, '{"closed":false}')}
        given = answers()
        choices = [(given[channel], None, {"other": "shape"}) for channel in (RESOURCES, RESOURCES, DEVICES, BOARD)]
        count = 0
        for first, second, devices, board in itertools.product(*choices):
            count += 1
            lines, problems, made = self.collect({RESOURCES: [first, second], DEVICES: [devices], BOARD: [board]})
            self.assertLessEqual(set(made), allowed)
            self.assertLessEqual(len(made), 4)
            complete = (first, second, devices, board) == tuple(choice[0] for choice in choices)
            stamped = any(text.startswith("infinitary_computers_last_success") for text in lines)
            self.assertEqual((stamped, not problems), (complete, complete), made)
        self.assertEqual(count, 81)

    def test_only_names_of_computers_and_projects_and_numbers_leave(self):
        """Every mix of in reach and not, and of each read failing, with a marked word in each field that
        must stay behind: titles, keys, summaries, assignees, users, addresses and processes."""
        for states in itertools.product(("fresh", "unknown"), repeat=2):
            given = answers(studio_laptop=states[0], travel_laptop=states[1])
            for computer in given[RESOURCES]["computers"]:
                if computer["reading"]["status"] == "fresh":
                    computer["reading"]["observation"]["processes"] = {
                        "status": "sampled", "processCount": 1, "tasks": [{"taskId": "sentinel-task", "processCount": 1, "residentBytes": 1}]}
                    computer["load"] = {"status": "fresh", "runs": [{"command": "sentinel-command"}]}
            for gone in (None, DEVICES, BOARD):
                lines, problems, _ = self.collect({channel: [None if channel == gone else given[channel]] * 2 for channel in given})
                body = "\n".join(lines + problems).lower()
                self.assertIn("studio-laptop", body)
                self.assertNotIn("sentinel", body)
                for name, labels in samples(lines):
                    self.assertLessEqual({label for label, _ in labels}, {"computer", "computer_id", "project", "state"}, name)


@unittest.skipUnless(docker_usable(), "docker is not available")
class DashboardTests(unittest.TestCase):
    """Half an hour of the sender's own pushes, one a minute, then the dashboard's saved queries.

    In the last five minutes the travel laptop is out of reach, windows-box is renamed games-box, a
    new computer has joined, and the studio laptop's two tasks moved from home-ops to Scratch."""

    NEW = "55555555-5555-4555-8555-555555555555"

    @classmethod
    def setUpClass(cls):
        cls.stack = Stack(collector=False)
        cls.addClassCleanup(cls.stack.close)
        cls.stack.start_grafana()
        module = load()
        cls.end = int(time.time())
        standin = StandIn(cls.addClassCleanup)
        for minute in range(30, -1, -1):
            later = minute < 5
            given = answers(**({"travel_laptop": "unknown"} if later else {}))
            if later:
                computers = given[RESOURCES]["computers"]
                computers[2]["label"] = "games-box"
                computers.append({"computerId": cls.NEW, "label": "new-box", "reading": computers[2]["reading"]})
                given[DEVICES].append({**given[DEVICES][1], "id": cls.NEW, "name": "new-box"})
                for task in given[BOARD]["tasks"][2:4]:
                    task["projectId"] = "p-scratch"
            standin.say(given)
            with mock.patch.dict(os.environ, standin.env):
                lines, problems = module.collect(wait=lambda _: None, now=lambda: cls.end - minute * 60)
            assert not problems, problems
            module.push(cls.stack.query_url + "/api/v1/import/prometheus", lines)
        # The store indexes new samples a few seconds after it takes them unless told to now.
        urllib.request.urlopen(cls.stack.query_url + "/internal/force_flush", timeout=30).close()
        cls.dashboard = json.loads(DASHBOARD.read_text())
        cls.panels = {panel["title"]: panel for panel in cls.dashboard["panels"] if panel["type"] != "row"}

    def run_panel(self, title, computer=".*", at=None):
        """A panel's saved queries through Grafana, as [[(labels, values)] per query]."""
        at = at or self.end + 1
        targets = [{**target, "datasource": {"type": "prometheus", "uid": "vm"},
                    "expr": target["expr"].replace("$computer", computer),
                    "format": target.get("format", "time_series"), "intervalMs": 60000, "maxDataPoints": 1000}
                   for target in self.panels[title]["targets"]]
        answer = self.stack.grafana("/api/ds/query", {"queries": targets, "from": str((at - 1800) * 1000), "to": str(at * 1000)})
        found = []
        for target in targets:
            series = []
            for frame in answer["results"][target["refId"]]["frames"]:
                fields, values = frame["schema"]["fields"], frame["data"]["values"]
                for index, field in enumerate(fields):
                    if field["type"] == "number":
                        series.append((field.get("labels", {}), values[index]))
            found.append(series)
        return found

    def stat(self, title, **options):
        [series] = self.run_panel(title, **options)
        [(_, [value])] = series
        return value

    def column(self, position, **options):
        series = self.run_panel("Computers", **options)[position]
        return {labels["computer"]: values[-1] for labels, values in series}

    def test_the_numbers_at_the_top(self):
        self.assertEqual(
            [self.stat(title) for title in ("In reach", "Out of reach", "Tasks working", "Tasks waiting", "Projects")],
            [4, 1, 2, 4, 2])
        self.assertLess(self.stat("Last update"), 120)
        self.assertEqual(self.stat("Tasks waiting", computer="studio-laptop"), 1)

    def test_the_computers_table_has_one_current_row_each(self):
        names = {"firstmate", "studio-laptop", "travel-laptop", "games-box", "new-box"}
        reach, seen, cpu, cpus, memory, size, disk, disk_size, projects, working, waiting = (self.column(i) for i in range(11))
        self.assertEqual(reach, {**dict.fromkeys(names, 1), "travel-laptop": 0})
        self.assertEqual(seen["travel-laptop"], 1798055106047)
        self.assertEqual(set(cpu), names - {"travel-laptop"})
        self.assertAlmostEqual(cpu["firstmate"], 25.07, places=2)
        self.assertAlmostEqual(memory["studio-laptop"], 39.05, places=2)
        self.assertAlmostEqual(disk["firstmate"], 89.56, places=2)
        self.assertEqual((cpus["games-box"], size["firstmate"], disk_size["firstmate"]), (16, 29996109824, 518933680128))
        self.assertEqual(projects, {"firstmate": 2, "studio-laptop": 1, "travel-laptop": 0, "games-box": 1, "new-box": 0})
        self.assertEqual(working, {"firstmate": 1, "studio-laptop": 1, "travel-laptop": 0, "games-box": 0, "new-box": 0})
        self.assertEqual(waiting, {"firstmate": 2, "studio-laptop": 1, "travel-laptop": 0, "games-box": 1, "new-box": 0})

    def project_cells(self, **options):
        [series] = self.run_panel("Tasks by project and computer", **options)
        return {(labels.get("project"), labels["computer"]): values[-1] for labels, values in series}

    def test_the_project_table_moves_with_the_tasks(self):
        # One cell of the drawn grid each, working and waiting together. A computer with no task
        # still answers, so that it keeps its column, under the name the panel's filter drops.
        self.assertEqual(self.project_cells(), {("home-ops", "firstmate"): 2, ("Scratch", "firstmate"): 1,
                                                ("Scratch", "studio-laptop"): 2, ("Scratch", "games-box"): 1,
                                                ("__none__", "travel-laptop"): 0, ("__none__", "new-box"): 0})

    def test_the_project_table_keeps_its_rows_when_only_idle_computers_are_picked(self):
        # Review finding on the drawn grid: Grafana builds it only when a series names a row, and
        # shows the raw answer otherwise.
        self.assertEqual(self.project_cells(computer="(travel-laptop|new-box)"),
                         {("__none__", "travel-laptop"): 0, ("__none__", "new-box"): 0})

    def test_over_time_a_line_stops_and_no_task_counts_twice(self):
        [by_computer] = self.run_panel("Tasks by computer")
        counts = {labels["computer"]: values for labels, values in by_computer}
        # The studio laptop's two tasks changed project; every point still shows two.
        self.assertEqual(set(counts["studio-laptop"]), {2})
        self.assertEqual(set(counts["firstmate"]), {3})
        [cpu] = self.run_panel("CPU")
        points = {labels["computer"]: [value for value in values if value is not None] for labels, values in cpu}
        # One point a minute for the minutes it was in reach, and none since.
        self.assertLessEqual(len(points["travel-laptop"]), 27)
        self.assertGreaterEqual(len(points["travel-laptop"]), 25)
        self.assertGreaterEqual(len(points["firstmate"]), 30)
        for title in ("Memory", "Startup disk"):
            [series] = self.run_panel(title)
            self.assertEqual({labels["computer"] for labels, _ in series},
                             {"firstmate", "studio-laptop", "travel-laptop", "windows-box", "games-box", "new-box"}, title)


if __name__ == "__main__":
    unittest.main()
