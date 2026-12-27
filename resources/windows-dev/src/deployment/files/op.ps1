function Find-Op {
  # OpenSSH can keep an older PATH after WinGet or win_path adds a native command.
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
    [Environment]::GetEnvironmentVariable('Path', 'User')
  Get-Command op.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Install-OpFromArchive {
  param([string]$Directory)
  # The official x64 ZIP and SHA-256 from the AgileBits.1Password.CLI WinGet manifest.
  $url = 'https://cache.agilebits.com/dist/1P/op2/pkg/v2.44.0/op_windows_amd64_v2.44.0.zip'
  $sha256 = 'CDE9DC31E5F0807B1190B852F6C3A82856D2FDBC439637440DC4883C8A598AA3'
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
    Move-Item -LiteralPath (Join-Path $stage 'op.exe') -Destination $Directory
  } finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
  }
}
