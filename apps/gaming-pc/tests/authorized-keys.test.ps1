# Tests for the key step of the gaming PC bootstrap. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/authorized-keys.test.ps1
# The step ships twice: in the paste block that scripts/pre-deploy.ts prints, and in
# the README for a machine set up by hand. Both are cut out (from the key list through
# the icacls line, unescaping the TypeScript template) and run against a temporary
# ProgramData. A key the file already holds is left alone, a missing one is appended,
# and a comment with an apostrophe or non-ASCII text arrives unchanged as UTF-8
# without a byte order mark. icacls needs Windows, so a function records its
# arguments instead; the ACL line is the shipped text.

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

function Get-Step([string]$Text) {
    $start = $Text.IndexOf('$keys = ')
    $marker = $Text.IndexOf("/grant 'SYSTEM:F'", $start)
    if ($start -lt 0 -or $marker -lt $start) { throw 'The key step is not in the block.' }
    $end = $Text.IndexOf("`n", $marker)
    if ($end -lt 0) { $end = $Text.Length }
    return $Text.Substring($start, $end - $start).TrimEnd('`')
}

# pre-deploy.ts: the real generated block for the keys under test, from the same
# function the app calls. README: the text a person pastes by hand, where the
# base64 of the key list is a placeholder to fill in.
$yarn = (Get-ChildItem (Join-Path $PSScriptRoot '..' '..' '..' '.yarn' 'releases' 'yarn-*.cjs'))[0].FullName
$helper = Join-Path $PSScriptRoot 'helpers' 'print-windows-block.js'
function Get-GeneratedBlock([string[]]$Keys) {
    $env:KEYS_JSON = ConvertTo-Json -InputObject @($Keys) -Compress
    $block = & node $yarn node $helper | Out-String
    if ($LASTEXITCODE -ne 0) { throw 'Could not generate the block from pre-deploy.ts.' }
    return $block
}
$readme = Get-Step (Get-Content -Raw -Path (Join-Path $PSScriptRoot '..' 'README.md'))
$sources = @('pre-deploy.ts', 'README fallback')

$utf8 = New-Object System.Text.UTF8Encoding $false
$first = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto Andrew's Mac: main"
$second = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERKEYOTHERKEYOTHERKEYOTHERKEYOTHERKEY0 Ändrew 日本 `$(id)"

$script:Acl = $null
function icacls { $script:Acl = ($args -join ' ') }

function Invoke-Step([string[]]$Keys, [string]$Existing) {
    $root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid())
    New-Item -ItemType Directory -Path (Join-Path $root 'ssh') -Force | Out-Null
    $env:ProgramData = $root
    $file = Join-Path $root 'ssh' 'administrators_authorized_keys'
    if ($Existing) { [IO.File]::WriteAllBytes($file, $utf8.GetBytes($Existing)) }
    if ($script:Source -eq 'pre-deploy.ts') {
        $text = Get-Step (Get-GeneratedBlock $Keys)
    }
    else {
        $encoded = [Convert]::ToBase64String($utf8.GetBytes(($Keys -join "`n")))
        $text = [regex]::Replace($readme, "FromBase64String\('[^']*'\)", "FromBase64String('$encoded')")
    }
    $script:Acl = $null
    Invoke-Expression ($text.Replace('\ssh\', '/ssh/').Replace('$env:ProgramData\', '$env:ProgramData/'))
    # The rewrite above joins with '/', so on Windows the shipped path is the temp root
    # (backslashes) followed by '/ssh/...'; Join-Path would give backslashes throughout.
    $script:AclFile = "$root/ssh/administrators_authorized_keys"
    $bytes = [IO.File]::ReadAllBytes($file)
    Remove-Item -Recurse -Force $root
    return , $bytes
}

foreach ($name in $sources) {
    $script:Source = $name
    Write-Host "== $name"

    $bytes = Invoke-Step @($first, $second) $null
    Assert-Equal "$first`r`n$second`r`n" $utf8.GetString($bytes) 'a new file holds every key, comments intact'
    Assert-Equal 'False' ([string]($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB)) 'the file has no byte order mark'
    Assert-Equal "$script:AclFile /inheritance:r /grant Administrators:F /grant SYSTEM:F" $script:Acl 'the ACL step runs after the keys with the unchanged grants'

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
}

if ($script:Failures -gt 0) { Write-Host "$script:Failures failed"; exit 1 }
Write-Host 'all passed'
