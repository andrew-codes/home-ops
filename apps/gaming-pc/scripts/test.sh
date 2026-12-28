#!/usr/bin/env bash
# Tests for the pieces of this app that run without the gaming PC: the PowerShell
# FPS summariser, the OhmGraphite config, the drive health metrics, the games drive
# (storage.ps1, against fake Storage cmdlets), the Steam library file edit, the VS Code and MoonDeck
# Buddy removals, the Rubylight install and Apollo removal, the FanControl profiles, and whose scripts a
# deploy and the nightly update leave in developer/tools, one at a time (need pwsh),
# the WinNUT-Client step and its Ansible tasks (need pwsh and ansible-playbook), and the vmalert-tool
# unit tests for the alert rules (need docker and yq). All of them are on the pull request runners.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Begin the run before the PowerShell tests make their fixtures, so a killed run's folders are found.
. "$root/../../packages/test-leftovers/leftovers.sh"

# .NET keeps one startup profile per user. Every pwsh reads it before it runs a script and writes it when it ends.
# A damaged one can abort each start with code 134. Many that end side by side, as in install.test.ps1, are a likely
# way to damage it. .NET uses no profile on a computer with fewer processors than this hexadecimal number.
export DOTNET_MultiCoreJitMinNumCpus=7FFFFFFF

pwsh -NoProfile -File "$root/tests/fps-summary.test.ps1"
pwsh -NoProfile -File "$root/tests/ohmgraphite-config.test.ps1"
pwsh -NoProfile -File "$root/tests/drive-health.test.ps1"
pwsh -NoProfile -File "$root/tests/storage.test.ps1"
pwsh -NoProfile -File "$root/tests/steam-library.test.ps1"
pwsh -NoProfile -File "$root/tests/software-vscode.test.ps1"
pwsh -NoProfile -File "$root/tests/software-moondeck.test.ps1"
pwsh -NoProfile -File "$root/tests/software-rubylight.test.ps1"
pwsh -NoProfile -File "$root/tests/software-tailscale.test.ps1"
pwsh -NoProfile -File "$root/tests/fancontrol.test.ps1"
pwsh -NoProfile -File "$root/tests/authorized-keys.test.ps1"
pwsh -NoProfile -File "$root/tests/install.test.ps1"
pwsh -NoProfile -File "$root/tests/nut-client.test.ps1"

vmrule="$root/../../deployments/production/alerting/gaming-pc-vmrules.yaml"
# Keep in step with the VictoriaMetrics version in deployments/base/metrics/vmsingle.yaml.
image="victoriametrics/vmalert-tool:v1.156.0"

work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"

# The rules live in a VMRule, which vmalert-tool cannot read, so the rule groups
# are extracted into a plain rules file first.
yq '{"groups": .spec.groups}' "$vmrule" >"$work/gaming-pc-rules.yaml"
cp "$root/tests/gaming-pc-rules.test.yaml" "$work/"

docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/gaming-pc-rules.test.yaml
