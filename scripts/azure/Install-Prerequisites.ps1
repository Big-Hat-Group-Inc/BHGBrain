#requires -Version 5.1
<#
.SYNOPSIS
    Check for, and optionally install, what the BHGBrain backup-storage scripts
    need: PowerShell 5.1 or later and the Azure CLI.

.DESCRIPTION
    Reports the PowerShell version and whether the Azure CLI (`az`) is on PATH.
    When `az` is missing and -Install is given, installs it with the platform's
    package manager:
      - Windows: winget (Microsoft.AzureCLI)
      - macOS:   Homebrew (azure-cli)
    On Linux it prints the distribution-specific instructions instead, because
    those installs need root and differ by distribution.

    Returns an object describing what was found, so Setup-AzureBackup.ps1 can
    stop early when something is missing.

.PARAMETER Install
    Install the Azure CLI when it is missing (Windows and macOS only).

.EXAMPLE
    ./Install-Prerequisites.ps1

.EXAMPLE
    ./Install-Prerequisites.ps1 -Install
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [switch]$Install
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'common/AzBackupStorage.psm1') -Force

$minPs = [Version]'5.1'
$psVersion = $PSVersionTable.PSVersion
Write-Step "PowerShell $psVersion"
if ($psVersion -lt $minPs) {
    throw "PowerShell $minPs or later is required (found $psVersion)."
}

$onWindows = ($PSVersionTable.PSEdition -eq 'Desktop') -or ((Get-Variable -Name IsWindows -ErrorAction SilentlyContinue) -and $IsWindows)
$onMac     = [bool]((Get-Variable -Name IsMacOS -ErrorAction SilentlyContinue) -and $IsMacOS)

Write-Step "Azure CLI"
if (-not (Test-AzCli)) {
    if (-not $Install) {
        Write-Host "    Not found. Re-run with -Install, or install it from https://aka.ms/installazurecli." -ForegroundColor Yellow
    } elseif ($onWindows) {
        if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
            throw "winget not found. Install the Azure CLI from https://aka.ms/installazurecli."
        }
        if ($PSCmdlet.ShouldProcess('Azure CLI', 'winget install Microsoft.AzureCLI')) {
            & winget install --exact --id Microsoft.AzureCLI --accept-source-agreements --accept-package-agreements
            if ($LASTEXITCODE -ne 0) { throw "winget install Microsoft.AzureCLI failed (exit $LASTEXITCODE)." }
            Write-Host "    Installed. Open a new terminal so 'az' is on PATH, then rerun." -ForegroundColor Yellow
        }
    } elseif ($onMac) {
        if (-not (Get-Command brew -ErrorAction SilentlyContinue)) {
            throw "Homebrew not found. Install the Azure CLI from https://aka.ms/installazurecli."
        }
        if ($PSCmdlet.ShouldProcess('Azure CLI', 'brew install azure-cli')) {
            & brew install azure-cli
            if ($LASTEXITCODE -ne 0) { throw "brew install azure-cli failed (exit $LASTEXITCODE)." }
        }
    } else {
        Write-Host "    Not installed automatically on Linux (needs root, differs by distribution)." -ForegroundColor Yellow
        Write-Host "    Debian/Ubuntu: curl -sL https://aka.ms/InstallAzureCLIDeb | sudo bash"
        Write-Host "    Other:         https://learn.microsoft.com/cli/azure/install-azure-cli-linux"
    }
}

$azVersion = $null
if (Test-AzCli) {
    $azVersion = Invoke-Az -Arguments @('version', '--query', '"azure-cli"', '-o', 'tsv') -AllowFail
    Write-Host "    Found az $azVersion"
}

[PSCustomObject]@{
    PowerShellVersion = $psVersion.ToString()
    AzCliInstalled    = (Test-AzCli)
    AzCliVersion      = $azVersion
    Ready             = (Test-AzCli)
}
