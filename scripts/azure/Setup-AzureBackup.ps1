#requires -Version 5.1
<#
.SYNOPSIS
    One-shot setup of Azure Blob Storage for BHGBrain backups: check
    prerequisites, sign in, select a subscription, create the storage.

.DESCRIPTION
    Runs, in order:
      1. Install-Prerequisites.ps1     (checks PowerShell and the Azure CLI)
      2. Connect-AzureSubscription.ps1 (az login, subscription selection)
      3. New-BackupStorage.ps1         (resource group, Cool storage account,
                                        private container, role assignments)

    Safe to rerun: each step reuses what already exists. With -WhatIf, the
    storage step shows its plan and changes nothing; sign-in still happens,
    because the plan depends on what is already in the subscription.

    When neither -ManagedIdentityPrincipalId nor -EnableConnectionString is
    given, the signed-in user is granted access (as with -GrantCurrentUser),
    so a developer can run BHGBrain locally with DefaultAzureCredential.

.PARAMETER SubscriptionId
    Subscription ID or name. Defaults to the active az subscription.

.PARAMETER TenantId
    Entra tenant to sign in to.

.PARAMETER UseDeviceCode
    Sign in with a device code (no browser on this machine).

.PARAMETER InstallPrerequisites
    Install the Azure CLI if it is missing (Windows and macOS).

.PARAMETER ResourceGroup
    Default: rg-bhgbrain

.PARAMETER Location
    Default: eastus

.PARAMETER AccountName
    Storage account name. Default: derived from the subscription and resource
    group (see New-BackupStorage.ps1).

.PARAMETER ContainerName
    Default: bhgbrain-backups

.PARAMETER Sku
    Default: Standard_LRS

.PARAMETER ManagedIdentityPrincipalId
    Object ID(s) of the managed identity that runs BHGBrain in Azure.

.PARAMETER GrantCurrentUser
    Grant the signed-in user access as well as any managed identity.

.PARAMETER EnableConnectionString
    Keep shared-key access on and return a connection string (non-Entra
    runtimes only).

.PARAMETER SoftDeleteRetentionDays
    Default: 14. 0 disables soft delete.

.PARAMETER OutputFile
    Write the resulting configuration (no secrets) to this JSON file.

.EXAMPLE
    ./Setup-AzureBackup.ps1

.EXAMPLE
    ./Setup-AzureBackup.ps1 -SubscriptionId <guid> -ManagedIdentityPrincipalId <guid> -Sku Standard_ZRS -OutputFile ./backup-storage.json
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$SubscriptionId,
    [string]$TenantId,
    [switch]$UseDeviceCode,
    [switch]$InstallPrerequisites,
    [string]$ResourceGroup = 'rg-bhgbrain',
    [string]$Location      = 'eastus',
    [string]$AccountName,
    [string]$ContainerName = 'bhgbrain-backups',
    [ValidateSet('Standard_LRS', 'Standard_ZRS', 'Standard_GRS', 'Standard_RAGRS', 'Standard_GZRS', 'Standard_RAGZRS')]
    [string]$Sku           = 'Standard_LRS',
    [string[]]$ManagedIdentityPrincipalId = @(),
    [switch]$GrantCurrentUser,
    [switch]$EnableConnectionString,
    [ValidateRange(0, 365)]
    [int]$SoftDeleteRetentionDays = 14,
    [string]$OutputFile
)

$ErrorActionPreference = 'Stop'

# 1. Prerequisites
$prereq = & (Join-Path $PSScriptRoot 'Install-Prerequisites.ps1') -Install:$InstallPrerequisites -WhatIf:$WhatIfPreference
if (-not $prereq.Ready) {
    throw "Prerequisites missing (see above). Install the Azure CLI, open a new terminal, and rerun."
}

# 2. Sign in and select the subscription
$connectArgs = @{}
if ($SubscriptionId) { $connectArgs.SubscriptionId = $SubscriptionId }
if ($TenantId)       { $connectArgs.TenantId = $TenantId }
if ($UseDeviceCode)  { $connectArgs.UseDeviceCode = $true }
$null = & (Join-Path $PSScriptRoot 'Connect-AzureSubscription.ps1') @connectArgs

# 3. Storage
$grantMe = $GrantCurrentUser -or (($ManagedIdentityPrincipalId.Count -eq 0) -and -not $EnableConnectionString)
$storageArgs = @{
    ResourceGroup           = $ResourceGroup
    Location                = $Location
    ContainerName           = $ContainerName
    Sku                     = $Sku
    SoftDeleteRetentionDays = $SoftDeleteRetentionDays
    WhatIf                  = $WhatIfPreference
}
if ($AccountName)                            { $storageArgs.AccountName = $AccountName }
if ($ManagedIdentityPrincipalId.Count -gt 0) { $storageArgs.ManagedIdentityPrincipalId = $ManagedIdentityPrincipalId }
if ($grantMe)                                { $storageArgs.GrantCurrentUser = $true }
if ($EnableConnectionString)                 { $storageArgs.EnableConnectionString = $true }
if ($OutputFile)                             { $storageArgs.OutputFile = $OutputFile }

& (Join-Path $PSScriptRoot 'New-BackupStorage.ps1') @storageArgs
