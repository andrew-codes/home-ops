"""Run by home-ops-packages.test.sh, from a copy of the checkout."""
import importlib.machinery
import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

TREE = Path(__file__).resolve().parents[2]

loader = importlib.machinery.SourceFileLoader("launcher", str(TREE / "scripts/bin/with-home-ops-secrets"))
module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(module)


class Packages(unittest.TestCase):
    # HOO-1147: "Commit the Linux x64 packages the jobs need": without them every Nx target stops at CHECKOUT_COPY.
    def test_requested_the_committed_packages_install_and_run_nx_on_linux(self):
        with tempfile.TemporaryDirectory() as folder:
            env = {"HOME": folder, "PATH": "/usr/local/bin:/usr/bin:/bin"}
            yarn = module.install_packages("/usr/local/bin/node", TREE, folder, env)
            shown = subprocess.run(
                ["/usr/local/bin/node", str(TREE / ".yarn/releases/yarn-4.17.0.cjs"), "nx", "show", "projects"],
                cwd=TREE, env=dict(env, YARN_ENABLE_NETWORK="false", NX_DAEMON="false", **yarn),
                capture_output=True, text=True, timeout=600)
            self.assertEqual(shown.returncode, 0, shown.stdout[-2000:] + shown.stderr[-2000:])
            self.assertIn("unifi", shown.stdout.split())


if __name__ == "__main__":
    unittest.main()
