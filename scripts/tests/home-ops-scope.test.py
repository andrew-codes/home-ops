import importlib.machinery
import importlib.util
import io
import itertools
import random
import string
import subprocess
import sys
from pathlib import Path
import unittest
from unittest import mock


loader = importlib.machinery.SourceFileLoader(
    "home_ops_scope", str(Path(__file__).resolve().parents[1] / "bin/with-home-ops-secrets")
)
spec = importlib.util.spec_from_loader(loader.name, loader)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ScopeTest(unittest.TestCase):
    def test_requested_exactly_home_ops_and_agents(self):
        allowed = [("home-ops", "agents"), ("agents", "home-ops")]
        for size in range(4):
            for names in itertools.product(("home-ops", "agents", "Private", ""), repeat=size):
                with self.subTest(names=names):
                    vaults = [{"name": name} for name in names]
                    self.assertEqual(module.allowed_vaults(vaults), names in allowed)

    def test_malformed_vault_data_is_not_authorized(self):
        for vaults in (None, {}, [None], [{"name": None}], [{"other": "home-ops"}]):
            with self.subTest(vaults=vaults):
                self.assertFalse(module.allowed_vaults(vaults))

    def test_requested_token_never_reaches_child_environment(self):
        randomizer = random.Random(157)
        for _ in range(300):
            marker = "token-" + "".join(randomizer.choices(string.ascii_letters, k=20))
            name = "OTHER_" + "".join(randomizer.choices(string.ascii_uppercase, k=8))
            result = module.child_environment({"PATH": "/usr/bin:/bin",
                                               "OP_SERVICE_ACCOUNT_TOKEN": marker,
                                               name: marker})
            self.assertNotIn(marker, result.values())
            self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", result)
            self.assertNotIn(name, result)

    def test_approved_agent_cleanup_waits_for_socket_removal(self):
        key = io.TextIOWrapper(io.BytesIO(b"disposable-ssh-key"))
        completed = subprocess.CompletedProcess([], 0)
        with mock.patch.object(sys, "stdin", key), \
             mock.patch.object(module.subprocess, "run", return_value=completed), \
             mock.patch.object(module.Path, "exists", side_effect=[True, True, False, False]), \
             mock.patch.object(module.time, "sleep"), \
             mock.patch.dict(module.os.environ, {"SSH_AUTH_SOCK": "/tmp/disposable-agent.sock"}):
            self.assertEqual(module.run_agent("/usr/bin/node"), 0)

    def test_requested_no_token_in_downstream_children(self):
        token = "disposable-token-marker"
        env = module.child_environment({"PATH": "/usr/bin:/bin", "OP_SERVICE_ACCOUNT_TOKEN": token,
                                        "UNRELATED_SECRET": "disposable-item-marker"})
        child = subprocess.run(
            [sys.executable, "-c", "import os; print('OP_SERVICE_ACCOUNT_TOKEN' in os.environ, 'UNRELATED_SECRET' in os.environ)"],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertEqual(child.stdout, "False False\n")
        self.assertNotIn(token, str(env))


if __name__ == "__main__":
    unittest.main()
