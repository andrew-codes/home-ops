# Tests for the key step of the paste block that scripts/pre-deploy.ts prints for the
# gaming PC. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/authorized-keys.test.ps1
# The step is cut out of the TypeScript template (unescaping its backticks and
# backslashes) and run against a temporary ProgramData. A key the file already holds is
# left alone, a missing one is appended, and a comment with an apostrophe or non-ASCII
# text arrives unchanged as UTF-8 without a byte order mark.

$ErrorActionPreference = 'Stop'

$script:Failures = 0
function Assert-Equal {
    param($Expected, $Actual, [string]$What)
    if ($Expected -ne $Actual) {
        Write-Host "FAIL $What`n  expected: $Expected`n  actual:   $Actual"
        $script:Failures++
    }
    else {
        Write-Host "ok   $What"
    }
}

$source = Get-Content -Raw -Path (Join-Path $PSScriptRoot '..' 'scripts' 'pre-deploy.ts')
$start = $source.IndexOf('$adminKeys = ')
$end = $source.IndexOf('icacls $adminKeys')
if ($start -lt 0 -or $end -lt $start) { throw 'The key step is not in pre-deploy.ts.' }
$step = $source.Substring($start, $end - $start).Replace('\\', '\').Replace('\`', '`')

$utf8 = New-Object System.Text.UTF8Encoding $false
$first = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto Andrew's Mac: main"
$second = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERKEYOTHERKEYOTHERKEYOTHERKEYOTHERKEY0 Ändrew 日本 `$(id)"

function Invoke-Step([string[]]$Keys, [string]$Existing) {
    $root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid())
    New-Item -ItemType Directory -Path (Join-Path $root 'ssh') -Force | Out-Null
    $env:ProgramData = $root
    $file = Join-Path $root 'ssh' 'administrators_authorized_keys'
    if ($Existing) { [IO.File]::WriteAllBytes($file, $utf8.GetBytes($Existing)) }
    Invoke-Expression ('$keys = $Keys; ' + $step.Replace('\ssh\', '/ssh/').Replace('$env:ProgramData\', '$env:ProgramData/'))
    $bytes = [IO.File]::ReadAllBytes($file)
    Remove-Item -Recurse -Force $root
    return , $bytes
}

$bytes = Invoke-Step @($first, $second) $null
Assert-Equal "$first`r`n$second`r`n" $utf8.GetString($bytes) 'a new file holds every key, comments intact'
Assert-Equal 'False' ([string]($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB)) 'the file has no byte order mark'

$bytes = Invoke-Step @($first, $second) "$second`r`nssh-rsa AAAA unrelated"
Assert-Equal "$second`r`nssh-rsa AAAA unrelated`r`n$first`r`n" $utf8.GetString($bytes) 'existing keys stay, only the missing key is appended, a missing final newline is added'

$bytes = Invoke-Step @($first, $second) "$first`r`n$second`r`n"
Assert-Equal "$first`r`n$second`r`n" $utf8.GetString($bytes) 'a complete file is left as it is, so a re-run adds nothing'

$blob = $first.Split(' ')[1]
$commented = "# $first`r`n"
$bytes = Invoke-Step @($first) $commented
Assert-Equal "$commented$first`r`n" $utf8.GetString($bytes) 'a commented-out key is not authorized, so the key is appended'

$quoting = "ssh-rsa AAAA note: ssh-ed25519 $blob copied`r`n"
$bytes = Invoke-Step @($first) $quoting
Assert-Equal "$quoting$first`r`n" $utf8.GetString($bytes) 'a key quoted in another key comment is not authorized, so the key is appended'

$lookalike = "ssh-ed25519 $($blob.ToLowerInvariant()) lookalike`r`n"
$bytes = Invoke-Step @($first) $lookalike
Assert-Equal "$lookalike$first`r`n" $utf8.GetString($bytes) 'a key whose data differs only in letter case is not the same key'

$bytes = Invoke-Step @("  $first  ") $null
Assert-Equal "$first`r`n" $utf8.GetString($bytes) 'surrounding spaces of a configured key are trimmed'

if ($script:Failures -gt 0) { Write-Host "$script:Failures failed"; exit 1 }
Write-Host 'all passed'
