"""Unit tests for src/deploy/files/pve-lxc-cgroup.py. Run with `python3 -m unittest discover -s apps/pve/tests`."""

import importlib.util
import io
import pathlib
import tempfile
import unittest
from contextlib import redirect_stdout

import leftovers

leftovers.begin()

SCRIPT = pathlib.Path(__file__).resolve().parent.parent / "src" / "deploy" / "files" / "pve-lxc-cgroup.py"
spec = importlib.util.spec_from_file_location("pve_lxc_cgroup", SCRIPT)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

BOTH = "arch: amd64\nlxc.cap.drop: \nlxc.cgroup2.devices.allow: a\nlxc.cgroup.devices.allow: a\nmemory: 4096\n"


class Migrate(unittest.TestCase):
    def test_drops_duplicate(self):
        self.assertEqual(
            mod.migrate(BOTH),
            "arch: amd64\nlxc.cap.drop: \nlxc.cgroup2.devices.allow: a\nmemory: 4096\n",
        )

    def test_converts_when_cgroup2_missing(self):
        text = "lxc.cgroup.devices.allow: c 226:0 rwm\nmemory: 1\n"
        self.assertEqual(mod.migrate(text), "lxc.cgroup2.devices.allow: c 226:0 rwm\nmemory: 1\n")

    def test_different_value_is_kept_as_cgroup2(self):
        text = "lxc.cgroup2.devices.allow: a\nlxc.cgroup.devices.allow: c 1:3 rwm\n"
        self.assertEqual(mod.migrate(text), "lxc.cgroup2.devices.allow: a\nlxc.cgroup2.devices.allow: c 1:3 rwm\n")

    def test_idempotent(self):
        once = mod.migrate(BOTH)
        self.assertEqual(mod.migrate(once), once)

    def test_sections_are_independent(self):
        text = "lxc.cgroup2.devices.allow: a\n\n[snap]\nlxc.cgroup.devices.allow: a\nmemory: 1\n"
        self.assertEqual(
            mod.migrate(text),
            "lxc.cgroup2.devices.allow: a\n\n[snap]\nlxc.cgroup2.devices.allow: a\nmemory: 1\n",
        )

    def test_untouched_config_is_identical(self):
        text = "arch: amd64\nlxc.cap.drop: \nlxc.apparmor.profile: unconfined"
        self.assertEqual(mod.migrate(text), text)


class Main(unittest.TestCase):
    def run_main(self, *extra):
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(mod.main(["--conf-dir", self.conf, "--backup-dir", self.backup, *extra]), 0)
        return out.getvalue().splitlines()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.conf = str(pathlib.Path(tmp.name) / "lxc")
        self.backup = str(pathlib.Path(tmp.name) / "backup")
        pathlib.Path(self.conf).mkdir()
        self.old = pathlib.Path(self.conf) / "20144.conf"
        self.old.write_text(BOTH)
        self.clean = pathlib.Path(self.conf) / "20130.conf"
        self.clean.write_text("arch: amd64\n")

    def test_rewrites_backs_up_and_second_run_is_unchanged(self):
        lines = self.run_main()
        self.assertEqual(lines[-1], "changed")
        self.assertNotIn("lxc.cgroup.devices.allow", self.old.read_text())
        self.assertIn("lxc.cgroup2.devices.allow: a", self.old.read_text())
        backups = list(pathlib.Path(self.backup).iterdir())
        self.assertEqual([b.read_text() for b in backups], [BOTH])
        self.assertEqual(self.clean.read_text(), "arch: amd64\n")
        self.assertEqual(self.run_main()[-1], "unchanged")

    def test_check_changes_nothing(self):
        lines = self.run_main("--check")
        self.assertEqual(lines[-1], "changed")
        self.assertEqual(self.old.read_text(), BOTH)
        self.assertFalse(pathlib.Path(self.backup).exists())


if __name__ == "__main__":
    unittest.main()
