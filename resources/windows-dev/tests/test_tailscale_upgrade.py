"""Exercise the Windows Tailscale upgrade decision without touching the installed client.

The approved Windows deployment plan requires fresh and stale installs, no downgrade or
unnecessary reinstall, and publisher verification. The installer and Windows APIs are stand-ins.
"""

import json
import os
from pathlib import Path
import random
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parent.parent / "src/deployment/files/tailscale.ps1"
PWSH = shutil.which("pwsh")


@unittest.skipUnless(PWSH, "pwsh is not installed")
class TailscaleUpgradeTests(unittest.TestCase):
    def run_cases(self, cases):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "cases.json").write_text(json.dumps(cases))
            harness = root / "harness.ps1"
            harness.write_text(r"""
$ErrorActionPreference = 'Stop'
. $env:SCRIPT
function Get-TailscalePath { Join-Path $env:CASE_ROOT 'installed.exe' }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing) Set-Content $OutFile 'stand-in' }
function Get-AuthenticodeSignature { param($FilePath)
  [pscustomobject]@{ Status = $script:case.signature; SignerCertificate = [pscustomobject]@{ Subject = $script:case.signer } }
}
function Invoke-Tailscale { param([string[]]$Arguments)
  [pscustomobject]@{ ExitCode = 0; StdOut = $script:case.installed; Output = $script:case.installed }
}
function Get-TailscaleMsiVersion { param($File) $script:case.msi }
function Start-Process { param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  $script:invocations += , @($ArgumentList)
  [pscustomobject]@{ ExitCode = 0 }
}
$results = foreach ($case in (Get-Content -Raw (Join-Path $env:CASE_ROOT 'cases.json') | ConvertFrom-Json)) {
  $script:case = $case
  $script:invocations = @()
  $path = Get-TailscalePath
  if ($case.present) { Set-Content $path 'stand-in' } else { Remove-Item $path -Force -ErrorAction SilentlyContinue }
  $errorMessage = ''
  $changed = try { Install-Tailscale } catch { $errorMessage = $_.Exception.Message; $false }
  @{ changed = $changed; invocations = @($script:invocations); error = $errorMessage }
}
ConvertTo-Json -InputObject @($results) -Depth 8 -Compress
""")
            env = dict(os.environ, SCRIPT=str(SCRIPT), CASE_ROOT=str(root), TEMP=tmp, TMP=tmp, TMPDIR=tmp)
            result = subprocess.run([PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                                    capture_output=True, text=True, env=env, timeout=120)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            return json.loads(result.stdout)

    @staticmethod
    def case(installed, msi="1.106.6", present=True, signature="Valid", signer="CN=Tailscale Inc., O=Tailscale Inc."):
        return dict(installed=installed, msi=msi, present=present, signature=signature, signer=signer)

    def test_approved_install_and_skip_paths(self):
        cases = [self.case("", present=False), self.case("1.104.6"), self.case("1.106.6"),
                 self.case("1.106.7"), self.case("1.106.6.0"),
                 self.case("1.104.6", signature="HashMismatch"),
                 self.case("1.104.6", signer="CN=Other, O=Other"), self.case("not-a-version")]
        results = self.run_cases(cases)
        self.assertEqual([r["changed"] for r in results], [True, True, False, False, False, False, False, False])
        self.assertEqual([len(r["invocations"]) for r in results], [1, 1, 0, 0, 0, 0, 0, 0])
        self.assertIn("not validly signed", results[5]["error"])
        self.assertIn("not validly signed", results[6]["error"])
        self.assertIn("Cannot compare", results[7]["error"])
        self.assertIn("TS_NOLAUNCH=1", results[1]["invocations"][0])
        self.assertIn("/qn", results[1]["invocations"][0])
        self.assertIn("/norestart", results[1]["invocations"][0])

    def test_approved_version_order_property(self):
        # Rule: a signed MSI runs only when the installed version is older.
        rng = random.Random(742)
        cases = []
        expected = []
        for _ in range(1000):
            base = tuple(rng.randrange(0, 256) for _ in range(3))
            other = list(base)
            index = rng.randrange(3)
            other[index] = rng.randrange(0, 256)
            other = tuple(other)
            cases.append(self.case(".".join(map(str, base)), ".".join(map(str, other))))
            expected.append(base < other)
        results = self.run_cases(cases)
        self.assertEqual([r["changed"] for r in results], expected)
        self.assertEqual([bool(r["invocations"]) for r in results], expected)


if __name__ == "__main__":
    unittest.main()
