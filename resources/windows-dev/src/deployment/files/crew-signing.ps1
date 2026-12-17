# Commit signing for the Infinitary crew on windows-dev. tasks/infinitary.yml prepends this
# file to the script it runs; it only defines functions.
#
# The crew signs with its own key, separate from the user's personal one: git loads
# crew-signing.gitconfig only for repositories under Infinitary's folder in the roaming app
# data, so a repository elsewhere keeps whatever signer devtools set up. The private key comes
# from 1Password (field `crew-signing-key` of the `windows-dev` item); the GitHub signing-key
# registration therefore survives a rebuild.

$CrewKeyField = 'windows-dev/crew-signing-key'
$CrewKeyName = 'infinitary_crew_signing_ed25519'
# The principal git checks a signature against; it is the committer address Infinitary falls
# back to, and the allowed-signers file is only read for local verification.
$CrewPrincipal = 'infinitary@localhost'
$CrewBlockBegin = '# home-ops begin: Infinitary crew commit signing'
$CrewBlockEnd = '# home-ops end: Infinitary crew commit signing'

function ConvertTo-GitPath { param([string]$Path) $Path.Replace('\', '/') }

function Set-FileText {
  # Writes UTF-8 without a BOM and with LF endings, which git and ssh-keygen both read.
  # Returns whether the content changed.
  param([string]$Path, [string]$Text)
  $Text = $Text.Replace("`r`n", "`n")
  if ((Test-Path -LiteralPath $Path) -and ([IO.File]::ReadAllText($Path) -ceq $Text)) { return $false }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
  [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false)))
  return $true
}

function Protect-PrivateKey {
  # ssh-keygen refuses a private key other users can read. Keeps SYSTEM, the administrators
  # and the user.
  param([string]$Path)
  $null = & icacls.exe $Path /inheritance:r /grant:r "$($env:USERNAME):F" 'SYSTEM:F' 'Administrators:F'
  if ($LASTEXITCODE -ne 0) { throw "icacls could not restrict $Path" }
}

function Get-PublicKeyOf {
  # The public half of a private key file, in the one-line form the .pub file and the
  # allowed-signers file carry.
  param([string]$SshKeygen, [string]$Path)
  # Windows PowerShell turns a native command's stderr line into a terminating error under
  # 'Stop', before the exit code is read, and the message would not name the field.
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $line = & $SshKeygen -y -f $Path 2>$null } finally { $ErrorActionPreference = $previous }
  if ($LASTEXITCODE -ne 0 -or -not $line) { throw "ssh-keygen could not read the private key; check the field $CrewKeyField of the 1Password item" }
  ($line -join '').Trim()
}

function Update-GitConfigLocal {
  # Puts the include last in ~/.gitconfig.local, in a marked block that is replaced on every
  # run. Last, because git applies the include where it stands: a signer or key that devtools
  # or `git config --file` adds later must land above it. The two sections are kept above the
  # block, outside it, so that such lines are in the user's part of the file and survive the
  # next run; they are added only when missing.
  param([string]$Path, [string]$Block)
  $text = ''
  if (Test-Path -LiteralPath $Path) { $text = [IO.File]::ReadAllText($Path).Replace("`r`n", "`n") }
  $pattern = '(?ms)^' + [regex]::Escape($CrewBlockBegin) + '\n.*?^' + [regex]::Escape($CrewBlockEnd) + '\n?'
  $rest = [regex]::Replace($text, $pattern, '')
  if ($rest -and -not $rest.EndsWith("`n")) { $rest += "`n" }
  foreach ($section in '[user]', '[gpg "ssh"]') {
    if ($rest -notmatch ('(?m)^' + [regex]::Escape($section) + '[ \t]*$')) { $rest += "$section`n" }
  }
  Set-FileText $Path ($rest + $Block)
}

function Install-CrewSigning {
  # Returns $true when something changed. Nothing is printed: $PrivateKey is a secret.
  param(
    [string]$PrivateKey,
    [string]$UserHome,
    [string]$AppData,
    [string]$SshKeygen
  )
  $privatePath = Join-Path $UserHome ".ssh\$CrewKeyName"
  $publicPath = "$privatePath.pub"
  $crewDir = Join-Path $UserHome '.config\infinitary'
  $changed = $false

  $keyText = ($PrivateKey.Replace("`r`n", "`n").Trim()) + "`n"
  # The new key is read by ssh-keygen in a protected temporary file before it replaces the
  # key in place: a badly pasted field must not destroy the key that works.
  $current = $null
  if (Test-Path -LiteralPath $privatePath) { $current = [IO.File]::ReadAllText($privatePath) }
  if ($current -ceq $keyText) {
    $publicKey = Get-PublicKeyOf $SshKeygen $privatePath
  } else {
    $pending = "$privatePath.new"
    try {
      $null = Set-FileText $pending $keyText
      Protect-PrivateKey $pending
      $publicKey = Get-PublicKeyOf $SshKeygen $pending
      Move-Item -LiteralPath $pending -Destination $privatePath -Force
      $changed = $true
    } finally {
      if (Test-Path -LiteralPath $pending) { Remove-Item -LiteralPath $pending -Force }
    }
  }
  if (Set-FileText $publicPath "$publicKey`n") { $changed = $true }

  $signersPath = Join-Path $crewDir 'crew-allowed-signers'
  if (Set-FileText $signersPath "$CrewPrincipal namespaces=`"git`" $publicKey`n") { $changed = $true }

  $crewConfig = Join-Path $crewDir 'crew-signing.gitconfig'
  $config = @(
    '[user]'
    "`tsigningKey = $(ConvertTo-GitPath $publicPath)"
    '[gpg "ssh"]'
    "`tprogram = $(ConvertTo-GitPath $SshKeygen)"
    "`tallowedSignersFile = $(ConvertTo-GitPath $signersPath)"
  ) -join "`n"
  if (Set-FileText $crewConfig "$config`n") { $changed = $true }

  $block = @(
    $CrewBlockBegin
    "[includeIf `"gitdir/i:$(ConvertTo-GitPath $AppData)/infinitary/`"]"
    "`tpath = $(ConvertTo-GitPath $crewConfig)"
    $CrewBlockEnd
  ) -join "`n"
  if (Update-GitConfigLocal (Join-Path $UserHome '.gitconfig.local') "$block`n") { $changed = $true }
  return $changed
}
