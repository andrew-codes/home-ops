# The C++ tools Unreal Engine 5.8 and 5.9 build projects with: Visual Studio 2022 Build Tools with
# MSVC 14.44, the Windows 11 SDK and the .NET Framework SDK. deploy.yml prepends this file to the
# scripts that install and check them; it only defines functions.

# Unreal Engine 5.9 refuses MSVC 14.51 and 14.44 before 14.44.35211. The compiler component is
# the one pinned to 14.44: VC.Tools.x86.x64 follows the newest compiler.
$CppToolsComponents = @(
  'Microsoft.VisualStudio.Component.VC.14.44.17.14.x86.x64'
  'Microsoft.VisualStudio.Component.Windows11SDK.26100'
  'Microsoft.Net.Component.4.8.SDK'
)
$CppToolsOldestCompiler = [version]'14.44.35211'

# The exit codes Microsoft documents for the installer that say what to do about a failure:
# https://learn.microsoft.com/visualstudio/install/use-command-line-parameters-to-install-visual-studio#error-codes
$CppToolsExitCodes = @{
  740 = 'it needs an administrator'
  1001 = 'the Visual Studio Installer is already running on windows-dev'
  1003 = 'Visual Studio is in use on windows-dev'
  1602 = 'it was cancelled'
  1618 = 'another installation is running on windows-dev'
  5003 = 'it could not download the Visual Studio Installer'
  5004 = 'it was cancelled'
  5007 = 'windows-dev does not meet its requirements'
  8006 = 'Visual Studio processes are running on windows-dev'
  -1073720687 = 'it could not reach the download server'
  -1073741510 = 'it was stopped before it finished'
}

function Get-BuildTools {
  # The Build Tools 2022 instance, or nothing. -all also lists one whose install did not finish.
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  if (-not (Test-Path $vswhere)) { return }
  $found = & $vswhere -all -products Microsoft.VisualStudio.Product.BuildTools -version '[17.0,18.0)' -sort -format json |
    Out-String | ConvertFrom-Json
  $found | Select-Object -First 1
}

function Get-CompilerVersion {
  # The newest 14.44 compiler in a Build Tools folder, or nothing. The version is the one in
  # cl.exe, which Unreal reads too: the folder it is in stays named 14.44.35207 after an update.
  param([string]$BuildTools)
  Get-Item (Join-Path $BuildTools 'VC\Tools\MSVC\*\bin\Hostx64\x64\cl.exe') -ErrorAction SilentlyContinue |
    ForEach-Object { $_.VersionInfo.ProductVersion -as [version] } |
    Where-Object { $_.Major -eq 14 -and $_.Minor -eq 44 } |
    Sort-Object -Descending | Select-Object -First 1
}

function Test-KitFile {
  # True when a registry value names a folder that holds every one of $Files.
  param([string]$Key, [string]$Value, [string[]]$Files)
  # Unreal looks in the 32-bit registry view.
  $root = (Get-ItemProperty "HKLM:\SOFTWARE\WOW6432Node\Microsoft\$Key" -ErrorAction SilentlyContinue).$Value
  [bool]$root -and -not ($Files | Where-Object { -not (Test-Path (Join-Path $root $_)) })
}

function Get-CppToolsState {
  # What is missing, in words, and whether Visual Studio waits for a restart. Reads only.
  $missing = @()
  $tools = Get-BuildTools
  $version = $tools.installationVersion -as [version]
  if (-not $version) {
    $missing += 'Visual Studio 2022 Build Tools 17.14'
  } elseif ($version -lt [version]'17.14') {
    $missing += "Visual Studio 2022 Build Tools 17.14 (found $version)"
  } elseif (-not $tools.isComplete -and -not $tools.isRebootRequired) {
    $missing += "Visual Studio 2022 Build Tools 17.14 (the install of $version did not finish)"
  }
  $compiler = if ($version) { Get-CompilerVersion $tools.installationPath }
  if (-not $compiler) {
    $missing += "MSVC $CppToolsOldestCompiler or a later 14.44"
  } elseif ($compiler -lt $CppToolsOldestCompiler) {
    $missing += "MSVC $CppToolsOldestCompiler or a later 14.44 (found $compiler)"
  }
  $sdk = 'Include\10.0.26100.0\um\windows.h', 'Include\10.0.26100.0\ucrt\corecrt.h',
    'Lib\10.0.26100.0\um\x64\kernel32.lib', 'Lib\10.0.26100.0\ucrt\x64\ucrt.lib', 'bin\10.0.26100.0\x64\rc.exe'
  if (-not (Test-KitFile 'Windows Kits\Installed Roots' 'KitsRoot10' $sdk)) {
    $missing += 'the Windows 11 SDK 10.0.26100'
  }
  $netfx = 'Include\um\mscoree.h', 'Lib\um\x64\mscoree.lib'
  if (-not (Test-KitFile 'Microsoft SDKs\NETFXSDK\4.8' 'KitsInstallationFolder' $netfx)) {
    $missing += 'the .NET Framework 4.8 SDK'
  }
  [pscustomobject]@{
    Missing = $missing
    Restart = [bool]$tools.isRebootRequired
    Found = "Visual Studio 2022 Build Tools $version with MSVC $compiler, the Windows 11 SDK 10.0.26100 and the .NET Framework 4.8 SDK"
  }
}

function Get-InstallerErrors {
  # The last lines of the installer's error logs since $Since, and where its logs are.
  param([string]$Folder, [datetime]$Since)
  $errors = Get-ChildItem $Folder -Filter 'dd_*_errors.log' -ErrorAction SilentlyContinue |
    Where-Object { $_.Length -gt 0 -and $_.LastWriteTime -ge $Since } |
    ForEach-Object { Get-Content $_.FullName -Tail 20 }
  $said = if ($errors) { "The installer's errors:`n$($errors -join "`n")`n" }
  "${said}Its logs are the dd_*.log files in $Folder on windows-dev."
}

function Get-InstallerRuns {
  # The installer's command lines that bring the missing tools, in order.
  $tools = Get-BuildTools
  # The installer refuses to install over Build Tools older than itself, so they are updated first.
  # It continues an install that did not finish without that.
  if ($tools.isComplete) { "update --installPath `"$($tools.installationPath)`"" }
  ($CppToolsComponents | ForEach-Object { "--add $_" }) -join ' '
}

function Install-CppTools {
  # Runs the installer only when something is missing, so a second deploy changes nothing.
  $state = Get-CppToolsState
  if (-not $state.Missing) {
    $note = if ($state.Restart) { ' Visual Studio waits for a restart to finish its install.' }
    return [pscustomobject]@{ Changed = $false; Restart = $state.Restart; Message = "$($state.Found) are installed.$note" }
  }
  $temp = [IO.Path]::GetTempPath()
  $file = Join-Path $temp 'vs_BuildTools.exe'
  $started = Get-Date
  try {
    # The release channel of Visual Studio 2022, whose last minor version is 17.14.
    Invoke-WebRequest -Uri 'https://aka.ms/vs/17/release/vs_BuildTools.exe' -OutFile $file -UseBasicParsing
    $sig = Get-AuthenticodeSignature -FilePath $file
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {
      throw "The downloaded Visual Studio Build Tools installer is not validly signed by Microsoft (status $($sig.Status))."
    }
    foreach ($run in Get-InstallerRuns) {
      # --quiet accepts Microsoft's license terms; --norestart leaves the reboot to the play.
      $code = (Start-Process -FilePath $file -ArgumentList "$run --quiet --wait --norestart" -Wait -PassThru).ExitCode
      $state = Get-CppToolsState
      if ($code -ne 0 -or -not $state.Missing) { break }
    }
  } finally {
    Remove-Item $file -Force -ErrorAction SilentlyContinue
  }
  $still = if ($state.Missing) { " Still missing: $($state.Missing -join ', ')." }
  # 3010 and 1641 are Windows' "success, reboot required".
  $restart = $state.Restart -or $code -in 1641, 3010
  if ($code -notin 0, 1641, 3010) {
    $why = if ($CppToolsExitCodes.ContainsKey($code)) { ": $($CppToolsExitCodes[$code])" }
    throw "Installing the Visual Studio Build Tools failed (exit code $code$why).$still $(Get-InstallerErrors $temp $started)"
  }
  # What is missing may only wait for the restart, so the check after it decides then.
  if ($state.Missing -and -not $restart) {
    throw "The Visual Studio Build Tools installer ended without an error.$still $(Get-InstallerErrors $temp $started)"
  }
  $note = if ($restart) { " Visual Studio waits for a restart to finish the install.$still" }
  [pscustomobject]@{ Changed = $true; Restart = $restart; Message = "Ran the Visual Studio Build Tools installer.$note" }
}

function Confirm-CppTools {
  # Throws unless every tool is there.
  $state = Get-CppToolsState
  if ($state.Missing) {
    throw "Unreal Engine cannot build C++ projects on windows-dev, missing: $($state.Missing -join ', '). See 'C++ tools' in resources/windows-dev/README.md."
  }
  if ($state.Restart) {
    throw "Visual Studio on windows-dev still waits for a restart to finish its install. See 'C++ tools' in resources/windows-dev/README.md."
  }
  $state.Found
}
