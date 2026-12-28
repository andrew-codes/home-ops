# -Tools is the folder that holds DXL, the driver download and the update lock. The nightly self-update runs this
# script from there, and the deploy runs its own copy from another folder.
param([string]$Tools)

# Load shared modules
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
. (Join-Path $ScriptDir "logging.ps1")
. (Join-Path $ScriptDir "dxl.ps1")
. (Join-Path $ScriptDir "update-lock.ps1")
if (-not $Tools) { $Tools = $ScriptDir }

function UpdateNVIDIADriver {
    param (
        [Parameter(Mandatory = $false)]
        [switch]$Clean
    )

    # Function to detect NVIDIA GPU or prompt user to select one
    function Get-NvidiaGpuInfo {
        try {
            # Try CIM first
            $CimGpuInfo = Get-CimInstance -ClassName Win32_VideoController | Where-Object { $_.Name -match "NVIDIA" }
            if ($CimGpuInfo) {
                Write-Log "Detected GPU using CIM: $($CimGpuInfo.Name)"
                return @{ Name = $CimGpuInfo.Name; ParentID = $null; Value = $null }
            }

            # If CIM fails, try WMI
            $WmiGpuInfo = Get-WmiObject Win32_VideoController | Where-Object { $_.Name -match "NVIDIA" }
            if ($WmiGpuInfo) {
                Write-Log "Detected GPU using WMI: $($WmiGpuInfo.Name)"
                return @{ Name = $WmiGpuInfo.Name; ParentID = $null; Value = $null }
            }

            # If both fail, try to read GPU name from config file
            Write-Log "Unable to automatically detect an NVIDIA GPU. Checking config file..."

            $ConfigDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
            $ConfigPath = Join-Path $ConfigDir "config.json"

            if (-not (Test-Path $ConfigPath)) {
                Write-Log "Config file not found at $ConfigPath. Please create config.json with your GPU name."
                return $null
            }

            $Config = Get-Content $ConfigPath -Raw | ConvertFrom-Json
            if (-not $Config.gpuName) {
                Write-Log "Config file does not contain 'gpuName' property."
                return $null
            }

            $SelectedGpu = $Config.gpuName
            Write-Log "Using GPU from config file: $SelectedGpu"

            # Fetch list of GPUs from NVIDIA API to get ParentID and Value
            $LookupURL = "https://www.nvidia.com/Download/API/lookupValueSearch.aspx?TypeID=3"
            [xml]$LookupData = Invoke-WebRequest -Uri $LookupURL -UseBasicParsing

            # Fetch the first matching GPU entry
            $SelectedGpuInfo = $LookupData.LookupValueSearch.LookupValues.LookupValue | Where-Object {
                $_.Name -eq $SelectedGpu
            } | Select-Object -First 1

            if ($SelectedGpuInfo) {
                Write-Log "Found GPU in NVIDIA database: $($SelectedGpuInfo.Name)"
                return @{
                    Name     = $SelectedGpuInfo.Name
                    ParentID = $SelectedGpuInfo.ParentID
                    Value    = $SelectedGpuInfo.Value
                }
            }
            else {
                Write-Log "No match found for configured GPU: $SelectedGpu. Check config.json."
                return $null
            }
        }
        catch {
            Write-Log "Error while detecting GPU: $($_.Exception.Message)"
            return $null
        }
    }

    try {
        Write-Log "Starting NVIDIA driver update process..."

        # Check Windows version
        if ([System.Version][Environment]::OSVersion.Version.ToString() -lt [System.Version]"10.0") {
            throw "Your Windows version is unsupported. Upgrade to Windows 10 or higher."
        }

        # Check Windows bitness
        if (-not [Environment]::Is64BitOperatingSystem) {
            throw "Your Windows architecture is x86. x64 is required."
        }

        # Check for NVIDIA GPU
        $NvidiaGpuInfo = Get-NvidiaGpuInfo
        if (-not $NvidiaGpuInfo) {
            throw "No NVIDIA GPU was detected, and config.json did not name one either."
        }

        #Write-Log "GPU: $($NvidiaGpuInfo.Name)"

        # Get current version using nvidia-smi if available
        if (Test-Path -Path "$env:SystemRoot\System32\DriverStore\FileRepository\nv*\nvidia-smi.exe") {
            $nvidiaSmiPath = (Get-ChildItem -Path "$env:SystemRoot\System32\DriverStore\FileRepository\nv*\nvidia-smi.exe" -Recurse -Force)[0].FullName
            $nvidiaSmiOutput = & $nvidiaSmiPath --format=csv,noheader --query-gpu=driver_version 2>&1

            if ($nvidiaSmiOutput -match "NVIDIA-SMI has failed") {
                Write-Verbose -Message "nvidia-smi encountered an issue: $nvidiaSmiOutput"
                $CurrentVersion = "Unknown"
            }
            else {
                $CurrentVersion = $nvidiaSmiOutput.Trim()
            }
        }
        else {
            # nvidia-smi.exe is not in the DriverStore for every driver package,
            # so fall back to the signed display driver Windows has registered.
            # DeviceClass, Manufacturer and DriverVersion are documented
            # properties of Win32_PnPSignedDriver.
            $CurrentDriver = Get-CimInstance -ClassName Win32_PnPSignedDriver -ErrorAction SilentlyContinue |
                Where-Object { $_.DeviceClass -eq 'DISPLAY' -and $_.Manufacturer -match 'NVIDIA' } |
                Select-Object -First 1

            if ($CurrentDriver -and $CurrentDriver.DriverVersion) {
                $ver = $null
                $parsed = [System.Version]::TryParse($CurrentDriver.DriverVersion, [ref]$ver)
                $digits = if ($parsed) { "{0}{1}" -f $ver.Build, $ver.Revision } else { '' }

                # Substring(1) then Insert(3, '.') needs at least four digits,
                # and Build/Revision are -1 when the version has fewer parts.
                if ($parsed -and $ver.Build -ge 0 -and $ver.Revision -ge 0 -and $digits.Length -ge 4) {
                    $CurrentVersion = $digits.Substring(1).Insert(3, '.')
                }
                else {
                    Write-Log "Driver version '$($CurrentDriver.DriverVersion)' could not be parsed into an NVIDIA version. Treating the current version as unknown."
                    $CurrentVersion = "Unknown"
                }
            }
            else {
                Write-Log "CurrentDriver or DriverVersion is undefined. Skipping version processing."
                $CurrentVersion = "Unknown"
            }
        }

        Write-Log "Current Driver Version: $CurrentVersion"

        # Strip "NVIDIA" from the GPU name before checking against NVIDIA DB
        $GPUName = "$($NvidiaGpuInfo.Name)"
        $GPUNameNormalized = $GPUName -replace "^NVIDIA\s+", ""
        #Write-Log "Normalized GPU Name: $GPUNameNormalized"

        # If PSID and PFID are missing, fetch them dynamically
        if (-not $NvidiaGpuInfo.ParentID -or -not $NvidiaGpuInfo.Value) {
            Write-Log "Fetching PSID and PFID from NVIDIA API..."
            $LookupURL = "https://www.nvidia.com/Download/API/lookupValueSearch.aspx?TypeID=3"
            [xml]$LookupData = Invoke-WebRequest -Uri $LookupURL -UseBasicParsing
            $SelectedGpuInfo = $LookupData.LookupValueSearch.LookupValues.LookupValue | Where-Object { $_.Name -eq $NvidiaGpuInfo.Name -or $_.Name -eq $GPUNameNormalized } | Select-Object -First 1
            $NvidiaGpuInfo.ParentID = $SelectedGpuInfo.ParentID
            $NvidiaGpuInfo.Value = $SelectedGpuInfo.Value
        }

        if (-not $NvidiaGpuInfo) {
            throw "Failed to find a matching GPU entry in NVIDIA's database for '$GPUName' or '$GPUNameNormalized'."
        }

        Write-Log "GPU SID: $($NvidiaGpuInfo.ParentID), PFID: $($NvidiaGpuInfo.Value)"

        # Build driver query URL
        $OSID = if ([Environment]::OSVersion.Version.Build -ge 22000) { 135 } else { 57 }
        $URL = "https://www.nvidia.com/Download/processDriver.aspx?psid=$($NvidiaGpuInfo.ParentID)&pfid=$($NvidiaGpuInfo.Value)&osid=$OSID&dtcid=1&dtid=1"

        Write-Log "Fetching driver information..."
        Write-Log "Driver URL: $URL"
        $Response = (Invoke-WebRequest -Uri $URL -UseBasicParsing).Content.Trim()
        Write-Log "Response: $Response"

        # Match either old format (driverResults.aspx/ID/en-us) or new format (drivers/details/ID/)
        if ($Response -match '/details/(\d+)' -or $Response -match '(\d+)/en-us') {
            $downloadID = $Matches[1]
            $AjaxURL = "https://gfwsl.geforce.com/services_toolkit/services/com/nvidia/services/AjaxDriverService.php?func=GetDownloadDetails&downloadID=$downloadID"

            Write-Log "Getting download link..."
            $json = Invoke-RestMethod -Uri $AjaxURL -Method Get

            if ($json.IDS -and $json.IDS[0].downloadInfo.DownloadURL) {
                $DownloadLink = $json.IDS[0].downloadInfo.DownloadURL
                
                # Extract the latest driver version from the JSON response
                if ($DownloadLink -match '(\d{3}\.\d{2})') {
                    $LatestDriverVersion = $Matches[1]
                    Write-Log "Latest Driver Version: $LatestDriverVersion"
                }
                else {
                    Write-Log "Failed to parse the latest driver version from the download link. Proceeding with download..."
                    $LatestDriverVersion = "Unknown"
                }

                if ($CurrentVersion -and $CurrentVersion -ne "Unknown") {

                    # Compare current driver version with the latest version
                    if ($LatestDriverVersion -eq $CurrentVersion) {
                        Write-Log "The latest NVIDIA driver ($LatestDriverVersion) is already installed. No update needed."
                        return
                    }
                    Write-Log "A newer NVIDIA driver ($LatestDriverVersion) is available. Proceeding with the download and installation..."
                }
                else {
                    Write-Log "Current driver version could not be determined. Proceeding with the download and installation of $LatestDriverVersion..."
                }
				
                Write-Log "Download Link: $DownloadLink"

                # Setup folder paths
                $DownloadFolder = Join-Path $Tools 'Temp'
                
                Write-Log "Creating download folder at: $DownloadFolder"
                if (!(Test-Path $DownloadFolder)) {
                    New-Item -ItemType Directory -Path $DownloadFolder | Out-Null
                }
                
                $FileName = Split-Path $DownloadLink -Leaf
                $DestinationPath = Join-Path $DownloadFolder $FileName

                Write-Log "`nChecking if file is already downloaded..."
                try {
                    $response = Invoke-WebRequest -Uri $DownloadLink -Method Head -ErrorAction Stop
                    $remoteFileSize = $response.Headers["Content-Length"] -as [int]
                    $localFileExists = Test-Path -Path $DestinationPath

                    if ($localFileExists) {
                        $localFileSize = (Get-Item $DestinationPath).Length

                        if ($localFileSize -eq $remoteFileSize) {
                            Write-Log "File already exists and matches the expected size. Skipping download."
                            $skipDownload = $true
                        }
                        else {
                            Write-Log "File exists but does not match the expected size. Redownloading..."
                            $skipDownload = $false
                        }
                    }
                    else {
                        Write-Log "File does not exist. Proceeding with download."
                        $skipDownload = $false
                    }
                }
                catch {
                    Write-Log "Error checking file size: $($_.Exception.Message). Proceeding with download."
                    $skipDownload = $false
                }

                # Download the file if needed
                if (-not $skipDownload) {
                    Write-Log "`nDownloading driver to $DestinationPath..."

                    #Download :D
                    Start-BitsTransfer -Source $DownloadLink -Destination $DestinationPath -RetryInterval 60

                    Write-Log "Download complete!"
                }
                else {
                    Write-Log "Using existing file: $DestinationPath"
                }
                
                # Download 7-Zip
                $SevenZipPath = Join-Path $DownloadFolder '7z.exe'
                if (-not (Test-Path $SevenZipPath)) {
                    Write-Log "Downloading 7-Zip..."
                    Start-BitsTransfer -Source "https://www.7-zip.org/a/7zr.exe" -Destination $SevenZipPath
                }

                # Extract
                $ExtractedPath = Join-Path $DownloadFolder 'NVIDIA-Driver-Extracted'
                Write-Log "Extracting to: $ExtractedPath"
                
                if (!(Test-Path $ExtractedPath)) {
                    New-Item -ItemType Directory -Path $ExtractedPath | Out-Null
                }

                $process = Start-Process -FilePath $SevenZipPath -ArgumentList "x -aoa -y `"$DestinationPath`" -o`"$ExtractedPath`"" -Wait -PassThru
                if ($process.ExitCode -eq 0) {
                    Write-Log "Extraction successful!"
                    
                    # Install
                    $InstallArgs = if ($Clean) { "-passive -clean -noeula -nofinish" } else { "-passive -noeula -nofinish" }
                    Write-Log "Installing driver..."

                    $setup = Start-Process -FilePath (Join-Path $ExtractedPath 'setup.exe') `
                        -ArgumentList $InstallArgs -Wait -PassThru

                    # 3010 and 1641 are the documented Windows installer
                    # "success, reboot required" codes; anything else non-zero
                    # is a real failure and must not pass for a green deploy.
                    if ($setup.ExitCode -eq 0) {
                        Write-Log "Installation complete!"
                    }
                    elseif (@(3010, 1641) -contains $setup.ExitCode) {
                        Write-Log "Installation complete; the machine needs a reboot to finish (exit code $($setup.ExitCode))."
                    }
                    else {
                        throw "NVIDIA driver setup failed with exit code: $($setup.ExitCode)"
                    }

                    #
                    # TODO: CLEANUP THE FILES! :D
                    #

                }
                else {
                    throw "Extraction failed with exit code: $($process.ExitCode)"
                }
            }
            else {
                throw "Failed to get download URL from NVIDIA."
            }
        }
        else {
            throw "Failed to parse driver information from NVIDIA's response: $Response"
        }
    }
    catch {
        Write-Log "Error: $($_.Exception.Message)"
        Write-Log "Stack Trace: $($_.ScriptStackTrace)"
        # Rethrow so the caller - the deploy task and the nightly scheduled
        # task alike - sees a non-zero exit rather than a green run that
        # quietly left the driver alone.
        throw
    }
}

# Actually run the update steps. A failure must reach the exit code: this
# script is invoked both by scripts/deploy.yml and by the Update-Gaming-PC
# scheduled task, and neither can tell "up to date" from "blew up" without it.
# The two steps are isolated from each other - one failing must not skip or
# mask the other, matching the Invoke-Step failure-isolation pattern in
# software.ps1 - and the exit code still reflects a real failure in either.
$script:StepFailed = $false

# A deploy and the nightly self-update can reach this at the same time, and two
# driver installs at once break each other.
try {
    $lock = Enter-UpdateLock $Tools
}
catch {
    Write-Log "Nothing was updated: $($_.Exception.Message)"
    exit 1
}

try {
    try {
        UpdateNVIDIADriver -Clean
    }
    catch {
        Write-Log "NVIDIA driver update failed: $($_.Exception.Message)"
        $script:StepFailed = $true
    }

    try {
        Update-DXL -DxlDir (Join-Path $Tools "dxl")
    }
    catch {
        Write-Log "DXL update failed: $($_.Exception.Message)"
        $script:StepFailed = $true
    }
}
finally {
    Exit-UpdateLock $lock
}

if ($script:StepFailed) {
    exit 1
}
exit 0
