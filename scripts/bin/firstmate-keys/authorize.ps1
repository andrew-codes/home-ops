# Makes the given lines one Windows account's only marked lines and leaves every other line as it is.
# The caller sets $account, $line and $marker above this text. $line holds the wanted lines, one for an install
# and any number to put back what was there; empty takes the marked lines out. With $mode = 'read', nothing is
# written and each marked line is printed after WAS. The account is an administrator, which every account this
# is used for is. Exit 3 means the machine has no profile for it.
$ErrorActionPreference = 'Stop'
$config = Join-Path $env:ProgramData 'ssh/sshd_config'
# sshd reads administrators' keys from one shared file only while its config has this block.
$shared = (Test-Path -LiteralPath $config) -and
    [bool](Select-String -LiteralPath $config -Pattern '^\s*Match\s+Group\s+administrators' -Quiet)
if ($shared) {
    $file = Join-Path $env:ProgramData 'ssh/administrators_authorized_keys'
} else {
    $userFolder = Join-Path (Split-Path -Parent $env:PUBLIC) $account
    if (-not (Test-Path -LiteralPath $userFolder)) { exit 3 }
    $file = Join-Path $userFolder '.ssh/authorized_keys'
}
if ($mode -cne 'read' -and -not (Test-Path -LiteralPath $file)) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $file) | Out-Null
    [IO.File]::WriteAllText($file, '')
    # sshd ignores the shared file when anyone but SYSTEM and Administrators can write it.
    if ($shared -and $env:OS -eq 'Windows_NT') {
        icacls.exe $file /inheritance:r /grant '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
        if ($LASTEXITCODE -ne 0) { exit 1 }
    }
}
function Test-Marked($entry) { @($entry.Trim() -split '\s+')[-1] -ceq $marker }
$lines = @(if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllLines($file) })
$mine = @($lines | Where-Object { Test-Marked $_ })
$wanted = @($line -split "`r?`n" | Where-Object { $_ })
# No early exit: under Ansible it would end the module's script too.
if ($mode -ceq 'read') {
    $mine | ForEach-Object { "WAS $_" }
    'READ'
} elseif ($mine.Count -eq $wanted.Count -and ($mine -join "`n") -ceq ($wanted -join "`n")) {
    'PRESENT'
} else {
    # The new file takes the old one's place whole, so that a write that fails leaves every login as it was.
    # Replace keeps the old file's permissions.
    # One per process: a write sent again after a lost answer can run beside the first.
    $new = "$file.firstmate-$PID"
    try {
        if ($mine.Count -gt 0) {
            $kept = @($lines | Where-Object { -not (Test-Marked $_) }) + $wanted
            [IO.File]::WriteAllLines($new, [string[]]$kept)
        } else {
            $text = [IO.File]::ReadAllText($file)
            $lead = if ($text.Length -gt 0 -and -not $text.EndsWith("`n")) { "`r`n" } else { '' }
            [IO.File]::WriteAllText($new, "$text$lead$($wanted -join "`r`n")`r`n")
        }
        $written = @([IO.File]::ReadAllLines($new) | Where-Object { Test-Marked $_ })
        if (($written -join "`n") -cne ($wanted -join "`n")) { exit 1 }
        [IO.File]::Replace($new, $file, [NullString]::Value)
    } finally {
        if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Force }
    }
    'ADDED'
}
