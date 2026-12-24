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
function Get-TailscaleStatus { [pscustomobject]@{ BackendState = 'Running'; Self = [pscustomobject]@{ ID = 'node-id-1' } } }
function Start-Process { param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  $script:invocations += , @($ArgumentList)
  [pscustomobject]@{ ExitCode = $script:case.rc }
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
    def case(installed, msi="1.106.6", present=True, signature="Valid", signer="CN=Tailscale Inc., O=Tailscale Inc.", rc=0):
        return dict(installed=installed, msi=msi, present=present, signature=signature, signer=signer, rc=rc)

    def test_approved_install_and_skip_paths(self):
        cases = [self.case("", present=False), self.case("1.104.6"), self.case("1.106.6"),
                 self.case("1.106.7"), self.case("1.106.6.0"),
                 self.case("1.104.6", signature="HashMismatch"),
                 self.case("1.104.6", signer="CN=Other, O=Tailscale Inc. Impostor"), self.case("not-a-version"),
                 self.case("1.104.6", rc=3010), self.case("1.104.6", rc=1641)]
        results = self.run_cases(cases)
        self.assertEqual([r["changed"] for r in results], [True, True, False, False, False, False, False, False, False, False])
        self.assertEqual([len(r["invocations"]) for r in results], [1, 1, 0, 0, 0, 0, 0, 0, 1, 1])
        self.assertIn("not validly signed", results[5]["error"])
        self.assertIn("not validly signed", results[6]["error"])
        self.assertIn("Cannot compare", results[7]["error"])
        self.assertIn("requires a restart", results[8]["error"])
        self.assertIn("restart was initiated", results[9]["error"])
        self.assertNotEqual(results[0]["invocations"][0][1], results[1]["invocations"][0][1])
        self.assertNotEqual(results[0]["invocations"][0][-1], results[1]["invocations"][0][-1])
        self.assertIn("TS_NOLAUNCH=1", results[1]["invocations"][0])
        self.assertIn("/qn", results[1]["invocations"][0])
        self.assertIn("/norestart", results[1]["invocations"][0])

    def test_joined_upgrade_never_rejoins_a_lost_or_replaced_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            harness = root / "joined.ps1"
            harness.write_text(r"""
$ErrorActionPreference = 'Stop'
. $env:SCRIPT
function Get-TailscalePath { Join-Path $env:CASE_ROOT 'installed.exe' }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing) Set-Content $OutFile 'stand-in' }
function Get-AuthenticodeSignature { param($FilePath)
  [pscustomobject]@{ Status = 'Valid'; SignerCertificate = [pscustomobject]@{ Subject = 'CN=Tailscale Inc., O=Tailscale Inc.' } }
}
function Get-TailscaleMsiVersion { param($File) '1.106.6' }
function Start-Process { param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru) [pscustomobject]@{ ExitCode = 0 } }
function Limit-TailnetInbound { $false }
function Get-TailscaleStatus {
  $script:reads++
  if ($script:reads -eq 1) { return [pscustomobject]@{ BackendState = 'Running'; Self = @{ ID = 'old-node' } } }
  $id = if ($script:reads -ge 3 -and $script:finalId) { $script:finalId } else { $script:id }
  return [pscustomobject]@{ BackendState = $script:state; HaveNodeKey = $false; Self = @{ ID = $id; DNSName = 'windows-dev.example.ts.net.' } }
}
function Invoke-Tailscale { param([string[]]$Arguments)
  if ($Arguments[0] -eq 'version') { return [pscustomobject]@{ ExitCode = 0; StdOut = '1.104.6' } }
  $script:calls += $Arguments[0]
  if ($Arguments[0] -eq 'up') { $script:state = 'Running'; $script:upArgs = @($Arguments) }
  [pscustomobject]@{ ExitCode = 0; Output = '' }
}
Set-Content (Get-TailscalePath) 'stand-in'
$results = foreach ($case in @(@('Running', 'old-node', ''), @('NeedsLogin', '', ''), @('Running', 'new-node', ''), @('Running', 'old-node', 'new-node'), @('Stopped', 'old-node', ''))) {
  $script:reads = 0; $script:calls = @(); $script:upArgs = @(); $script:state = $case[0]; $script:id = $case[1]; $script:finalId = $case[2]
  $errorMessage = ''
  try { $null = Connect-Tailnet -AuthKey 'unused' -Hostname 'windows-dev' } catch { $errorMessage = $_.Exception.Message }
  @{ calls = @($script:calls); upArgs = @($script:upArgs); error = $errorMessage }
}
ConvertTo-Json -InputObject @($results) -Depth 6 -Compress
""")
            env = dict(os.environ, SCRIPT=str(SCRIPT), CASE_ROOT=str(root), TEMP=tmp, TMP=tmp, TMPDIR=tmp)
            done = subprocess.run([PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                                  capture_output=True, text=True, env=env, timeout=120)
            self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            results = json.loads(done.stdout)
            self.assertEqual(results[0]["calls"], ["set"])
            self.assertEqual(results[0]["error"], "")
            for result in results[1:3]:
                self.assertEqual(result["calls"], [])
                self.assertIn("lost or replaced its signed-in node identity", result["error"])
            self.assertEqual(results[3]["calls"], ["set"])
            self.assertIn("lost or replaced its signed-in node identity", results[3]["error"])
            self.assertEqual(results[4]["calls"], ["set", "up"])
            self.assertEqual(results[4]["upArgs"], ["up", "--timeout=60s", "--unattended", "--accept-routes=false", "--hostname=windows-dev"])
            self.assertEqual(results[4]["error"], "")

    def test_stopped_joined_client_waits_for_its_network_map_without_starting(self):
        with tempfile.TemporaryDirectory() as tmp:
            harness = Path(tmp) / "status.ps1"
            harness.write_text(r"""
$ErrorActionPreference = 'Stop'
. $env:SCRIPT
$script:reads = 0; $script:up = @()
function Start-Sleep { param($Seconds) }
function Invoke-TailscaleUp { param([string[]]$Arguments, [string]$Secret) $script:up = @($Arguments) }
function Invoke-Tailscale { param([string[]]$Arguments)
  $script:reads++
  $state = 'Stopped'
  $id = if ($script:reads -ge 3) { 'node-id-1' } else { '' }
  $status = @{ BackendState = $state; HaveNodeKey = $true; Self = @{ ID = $id } }
  [pscustomobject]@{ ExitCode = 0; StdOut = ($status | ConvertTo-Json -Compress); Output = '' }
}
$status = Get-TailscaleStatus -RequireIdentity
@{ id = $status.Self.ID; reads = $script:reads; up = $script:up } | ConvertTo-Json -Compress
""")
            done = subprocess.run([PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                                  capture_output=True, text=True, env=dict(os.environ, SCRIPT=str(SCRIPT)), timeout=120)
            self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            result = json.loads(done.stdout)
            self.assertEqual(result["id"], "node-id-1")
            self.assertEqual(result["reads"], 3)
            self.assertEqual(result["up"], [])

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
