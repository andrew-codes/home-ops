function Get-OpPath {
  # OpenSSH can keep an older PATH after WinGet or win_path adds a native command.
  [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
    [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Get-OpVersion {
  param([string]$Executable)
  if (-not $Executable) {
    $env:Path = Get-OpPath
    $Executable = (Get-Command op.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  }
  if ($Executable) {
    $version = (& $Executable --version | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $version) { $version }
  }
}

function Install-OpFromArchive {
  param([string]$Directory, [string]$Url, [string]$Sha256)
  $stage = Join-Path $env:TEMP ('windows-dev-op-' + [Guid]::NewGuid())
  $archive = Join-Path $stage 'op.zip'
  $null = New-Item -Path $stage -ItemType Directory
  try {
    Invoke-WebRequest -Uri $url -OutFile $archive -UseBasicParsing
    if ((Get-FileHash -Path $archive -Algorithm SHA256).Hash -ne $sha256) {
      throw 'The 1Password CLI archive did not match its pinned SHA-256.'
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $stage
    $null = New-Item -Path $Directory -ItemType Directory -Force
    Move-Item -LiteralPath (Join-Path $stage 'op.exe') -Destination $Directory -Force
  } finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
  }
}
