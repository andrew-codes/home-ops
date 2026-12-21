"""CI runs this project's Python tests in parts (ci_parts.py); no test may fall between them.

The rule is the task's: every test, new ones included, runs in exactly one part, found by
discovery rather than by a list. Run with `python3 -m unittest discover -s tests` from
resources/firstmate-vm.
"""

import json
import pathlib
import re
import unittest

import ci_parts

APP = pathlib.Path(__file__).resolve().parent.parent
SOURCE_TESTS = sorted(
    f"{path.stem}.{cls}.{name}"
    for path in (APP / "tests").glob("test_*.py")
    for cls, body in re.findall(r"^class (\w+)\(.*?\):\n(.*?)(?=^class |\Z)", path.read_text(), re.M | re.S)
    for name in re.findall(r"^    def (test_\w+)", body, re.M)
)


class CiPartsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.found = ci_parts.discover()

    def ids_in_parts(self, found, parts, processes):
        return [i for part in range(parts) for ids in ci_parts.part_processes(found, part, parts, processes) for i in ids]

    def test_discovery_finds_every_test_in_the_source_files(self):
        self.assertEqual(sorted(i for i, _ in self.found), SOURCE_TESTS)

    def test_every_discovered_test_runs_in_exactly_one_part(self):
        for parts, processes in [(1, 1), (4, 4), (4, 1), (3, 5), (7, 2)]:
            with self.subTest(parts=parts, processes=processes):
                self.assertEqual(sorted(self.ids_in_parts(self.found, parts, processes)),
                                 sorted(i for i, _ in self.found))

    def test_a_test_added_later_runs_in_exactly_one_part(self):
        added = [("test_new.NewTests.test_one", "test_new.NewTests.test_one"),
                 ("test_new.Imaged.test_a", "test_new.Imaged"),
                 ("test_new.Imaged.test_b", "test_new.Imaged")]
        found = self.found + added
        ran = self.ids_in_parts(found, 4, 4)
        for test_id, _ in added:
            self.assertEqual(ran.count(test_id), 1, test_id)
        self.assertEqual(sorted(ran), sorted(i for i, _ in found))

    def test_a_class_with_set_up_class_stays_in_one_process(self):
        # Its image is built once per process that runs it, up to ten minutes each.
        classes = {unit for _, unit in self.found if unit.count(".") == 1}
        self.assertTrue(classes, "no class with setUpClass found")
        buckets = ci_parts.assign(self.found, 16)
        for unit in classes:
            holders = [b for b, ids in enumerate(buckets) if any(i.startswith(unit + ".") for i in ids)]
            self.assertEqual(len(holders), 1, unit)

    def test_the_project_test_target_is_discovery_plus_the_commands_ci_runs_beside_the_parts(self):
        targets = json.loads((APP / "project.json").read_text())["targets"]
        discovery = "python3 -m unittest discover -s tests"
        self.assertEqual([c for c in targets["test"]["options"]["commands"] if c != discovery],
                         targets["test/not-python"]["options"]["commands"])
        self.assertIn(discovery, targets["test"]["options"]["commands"])


if __name__ == "__main__":
    unittest.main()
