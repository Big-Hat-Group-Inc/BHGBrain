#requires -Version 5.1
<#
.SYNOPSIS
    Sign in to Azure with the Azure CLI and select the subscription the
    BHGBrain backup storage goes into.

.DESCRIPTION
    Reuses an existing `az` sign-in when there is one (and it is for the
    requested tenant), otherwise runs `az login`. Then selects -SubscriptionId
    if given, or keeps the active subscription.

    Returns the selected context: subscription ID and name, tenant, and who is
    signed in.

.PARAMETER SubscriptionId
    Subscription ID or name to select. Defaults to the active subscription.

.PARAMETER TenantId
    Entra tenant to sign in to. Forces a new sign-in when the current one is
    for a different tenant.

.PARAMETER UseDeviceCode
    Sign in with a device code, for a machine with no browser (SSH, containers).

.PARAMETER Force
    Sign in again even when already signed in.

.EXAMPLE
    ./Connect-AzureSubscription.ps1 -SubscriptionId 00000000-0000-0000-0000-000000000000

.EXAMPLE
    ./Connect-AzureSubscription.ps1 -UseDeviceCode
#>
[CmdletBinding()]
param(
    [string]$SubscriptionId,
    [string]$TenantId,
    [switch]$UseDeviceCode,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'common/AzBackupStorage.psm1') -Force

Assert-AzCli

Write-Step "Checking Azure sign-in"
$ctx = Get-AzContext
$needLogin = $Force -or (-not $ctx) -or ($TenantId -and $ctx.TenantId -ne $TenantId)

if ($needLogin) {
    $loginArgs = @('login', '-o', 'none')
    if ($TenantId)      { $loginArgs += @('--tenant', $TenantId) }
    if ($UseDeviceCode) { $loginArgs += '--use-device-code' }
    Write-Host "    Running az $($loginArgs -join ' ')"
    # Run az login directly so its browser and device-code prompts reach the
    # console; Invoke-Az would capture them.
    & az @loginArgs
    if ($LASTEXITCODE -ne 0) { throw "az login failed (exit $LASTEXITCODE)." }
} else {
    Write-Host "    Already signed in as $($ctx.UserName)."
}

if ($SubscriptionId) {
    Write-Step "Selecting subscription $SubscriptionId"
    Invoke-Az -Arguments @('account', 'set', '--subscription', $SubscriptionId) | Out-Null
}

$ctx = Assert-AzContext
Write-Host "    Subscription: $($ctx.SubscriptionName) ($($ctx.SubscriptionId))"
Write-Host "    Tenant:       $($ctx.TenantId)"
Write-Host "    Signed in as: $($ctx.UserName) ($($ctx.UserType))"

$ctx
