# Adds one restricted key line for one Windows account and leaves every other line as it is.
# The caller sets $account, $line and $marker above this text. The account is an administrator, which
# every account this is used for is. Exit 3 means the machine has no profile for it.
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
if (-not (Test-Path -LiteralPath $file)) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $file) | Out-Null
    [IO.File]::WriteAllText($file, '')
    # sshd ignores the shared file when anyone but SYSTEM and Administrators can write it.
    if ($shared -and $env:OS -eq 'Windows_NT') {
        icacls.exe $file /inheritance:r /grant '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
        if ($LASTEXITCODE -ne 0) { exit 1 }
    }
}
$lines = @([IO.File]::ReadAllLines($file))
$mine = @($lines | Where-Object { @($_.Trim() -split '\s+')[-1] -ceq $marker })
# No early exit: under Ansible it would end the module's script too.
if ($mine.Count -eq 1 -and $mine[0] -ceq $line) {
    'PRESENT'
} else {
    # The new file takes the old one's place whole, so that a write that fails leaves every login as it was.
    # Replace keeps the old file's permissions.
    $new = "$file.firstmate"
    try {
        if ($mine.Count -gt 0) {
            $kept = @($lines | Where-Object { @($_.Trim() -split '\s+')[-1] -cne $marker }) + $line
            [IO.File]::WriteAllLines($new, [string[]]$kept)
        } else {
            $text = [IO.File]::ReadAllText($file)
            $lead = if ($text.Length -gt 0 -and -not $text.EndsWith("`n")) { "`r`n" } else { '' }
            [IO.File]::WriteAllText($new, "$text$lead$line`r`n")
        }
        if (@([IO.File]::ReadAllLines($new)) -cnotcontains $line) { exit 1 }
        [IO.File]::Replace($new, $file, [NullString]::Value)
    } finally {
        if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Force }
    }
    'ADDED'
}
