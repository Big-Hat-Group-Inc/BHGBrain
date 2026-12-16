#requires -Version 5.1
<#
.SYNOPSIS
    Create the Azure Blob Storage account and private container that BHGBrain
    backups (.bhgb files) will be copied to, and grant access to it.

.DESCRIPTION
    Creates, or brings into line when it already exists:
      1. A resource group (default rg-bhgbrain, shared with the Foundry scripts)
      2. A StorageV2 account on the Cool access tier, HTTPS only, minimum
         TLS 1.2, with anonymous blob access disabled. Shared-key access is
         disabled too unless -EnableConnectionString is given.
      3. Blob and container soft delete (default 14 days)
      4. A private blob container (default bhgbrain-backups)
      5. 'Storage Blob Data Contributor' on that container, and only that
         container, for each managed identity in -ManagedIdentityPrincipalId
         and, with -GrantCurrentUser, for whoever az is signed in as.

    Every change is wrapped in ShouldProcess, so -WhatIf shows the plan without
    changing anything. Reads (sign-in, existing resources) still run.

    This script provisions and reports configuration only. BHGBrain does not
    read these values yet: uploading backups to Blob Storage is a follow-up
    change.

.PARAMETER SubscriptionId
    Subscription to use. Defaults to the active az subscription
    (see Connect-AzureSubscription.ps1).

.PARAMETER ResourceGroup
    Resource group. Created if missing. Default: rg-bhgbrain

.PARAMETER Location
    Azure region for a new resource group and account. Default: eastus

.PARAMETER AccountName
    Storage account name: 3-24 lowercase letters and digits, globally unique.
    Defaults to 'bhgbrainbak' plus 8 hex characters derived from the
    subscription ID and resource group, so reruns find the same account.

.PARAMETER ContainerName
    Blob container name. Default: bhgbrain-backups

.PARAMETER Sku
    Redundancy. Default: Standard_LRS. Standard_ZRS or Standard_GRS keep a
    copy outside one datacenter or region.

.PARAMETER ManagedIdentityPrincipalId
    Object (principal) ID of one or more managed identities that run BHGBrain,
    for example a Container App's system-assigned identity. Each is granted
    the data role on the container.

.PARAMETER GrantCurrentUser
    Also grant the data role to the signed-in user or service principal, for
    running BHGBrain locally with DefaultAzureCredential.

.PARAMETER EnableConnectionString
    Keep shared-key access enabled and return the account connection string,
    for a runtime that cannot use Entra ID. Off by default: a connection string
    is a long-lived secret with full account access.

.PARAMETER SoftDeleteRetentionDays
    Days a deleted blob or container stays recoverable. 0 disables soft
    delete. Default: 14

.PARAMETER OutputFile
    Write the resulting configuration to this JSON file. The connection string
    is never written to the file.

.EXAMPLE
    ./New-BackupStorage.ps1 -GrantCurrentUser

.EXAMPLE
    ./New-BackupStorage.ps1 -ManagedIdentityPrincipalId 11111111-2222-3333-4444-555555555555 -Sku Standard_ZRS

.EXAMPLE
    ./New-BackupStorage.ps1 -GrantCurrentUser -WhatIf
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$SubscriptionId,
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
Import-Module (Join-Path $PSScriptRoot 'common/AzBackupStorage.psm1') -Force

# --- preflight -------------------------------------------------------------
Assert-AzCli
if ($SubscriptionId) {
    Write-Step "Selecting subscription $SubscriptionId"
    Invoke-Az -Arguments @('account', 'set', '--subscription', $SubscriptionId) | Out-Null
}
$ctx = Assert-AzContext
$subId = $ctx.SubscriptionId
Write-Host "    Subscription: $($ctx.SubscriptionName) ($subId)"

if (-not $AccountName) {
    $AccountName = Get-DefaultStorageAccountName -SubscriptionId $subId -ResourceGroup $ResourceGroup
    Write-Host "    No -AccountName given; using $AccountName"
}
if (-not (Test-StorageAccountName -Name $AccountName)) {
    throw "AccountName '$AccountName' is invalid. Use 3-24 lowercase letters and digits."
}
if (-not (Test-ContainerName -Name $ContainerName)) {
    throw "ContainerName '$ContainerName' is invalid. Use 3-63 lowercase letters, digits and single hyphens, starting and ending with a letter or digit."
}
foreach ($id in $ManagedIdentityPrincipalId) {
    if ($id -notmatch '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') {
        throw "ManagedIdentityPrincipalId '$id' is not a GUID. Pass the identity's object (principal) ID, not its name or client ID."
    }
}

# Resolve every principal before changing anything, so a bad sign-in fails
# the run up front rather than half way through.
$principals = @()
foreach ($id in $ManagedIdentityPrincipalId) {
    $principals += [PSCustomObject]@{ ObjectId = $id.ToLowerInvariant(); PrincipalType = 'ServicePrincipal'; DisplayName = "managed identity $id" }
}
if ($GrantCurrentUser) {
    $me = Get-SignedInPrincipal
    $principals += [PSCustomObject]@{ ObjectId = $me.ObjectId; PrincipalType = $me.PrincipalType; DisplayName = $me.DisplayName }
}
if ($principals.Count -eq 0 -and -not $EnableConnectionString) {
    Write-Warning "No -ManagedIdentityPrincipalId, -GrantCurrentUser or -EnableConnectionString given. The container will be created, but nothing will be able to read or write it until a role is granted."
}

$sharedKey = if ($EnableConnectionString) { 'true' } else { 'false' }
$target = "storage account '$AccountName' in '$ResourceGroup'"

# --- provider and resource group ------------------------------------------
Write-Step "Microsoft.Storage resource provider"
$state = Invoke-Az -Arguments @('provider', 'show', '--namespace', 'Microsoft.Storage', '--query', 'registrationState', '-o', 'tsv') -AllowFail
if ($state -ne 'Registered') {
    if ($PSCmdlet.ShouldProcess('Microsoft.Storage', 'Register resource provider')) {
        Invoke-Az -Arguments @('provider', 'register', '--namespace', 'Microsoft.Storage', '--wait') | Out-Null
    }
} else {
    Write-Host "    Registered."
}

Write-Step "Resource group '$ResourceGroup'"
$rgExists = (Invoke-Az -Arguments @('group', 'exists', '--name', $ResourceGroup)) -eq 'true'
if (-not $rgExists) {
    if ($PSCmdlet.ShouldProcess($ResourceGroup, "Create resource group in $Location")) {
        Invoke-Az -Arguments @('group', 'create', '--name', $ResourceGroup, '--location', $Location, '--tags', 'app=bhgbrain', '-o', 'none') | Out-Null
        Write-Host "    Created."
    }
} else {
    Write-Host "    Exists - reusing."
}

# --- storage account -------------------------------------------------------
Write-Step "Storage account '$AccountName' (StorageV2, $Sku, Cool)"
$account = Invoke-AzJson -Arguments @('storage', 'account', 'show', '--name', $AccountName, '--resource-group', $ResourceGroup) -AllowFail
if (-not $account) {
    $check = Invoke-AzJson -Arguments @('storage', 'account', 'check-name', '--name', $AccountName)
    if (-not $check.nameAvailable) {
        throw "Storage account name '$AccountName' is not available ($($check.reason)): $($check.message) Pass a different -AccountName."
    }
    if ($PSCmdlet.ShouldProcess($target, "Create (StorageV2, $Sku, Cool, HTTPS only, TLS 1.2, no public access, shared key $sharedKey)")) {
        Invoke-Az -Arguments @(
            'storage', 'account', 'create',
            '--name', $AccountName,
            '--resource-group', $ResourceGroup,
            '--location', $Location,
            '--kind', 'StorageV2',
            '--sku', $Sku,
            '--access-tier', 'Cool',
            '--https-only', 'true',
            '--min-tls-version', 'TLS1_2',
            '--allow-blob-public-access', 'false',
            '--allow-shared-key-access', $sharedKey,
            '--tags', 'app=bhgbrain', 'purpose=backups',
            '-o', 'none'
        ) | Out-Null
        Write-Host "    Created."
    }
} else {
    if ($account.kind -ne 'StorageV2') {
        throw "Storage account '$AccountName' exists but is kind '$($account.kind)', not StorageV2. Pass a different -AccountName."
    }
    # Bring an existing account back to the required settings. `update` is
    # idempotent, so this is safe to run on every invocation. Redundancy (SKU)
    # is left alone: changing it on a live account can mean a migration.
    if ($account.sku.name -ne $Sku) {
        Write-Warning "Account SKU is $($account.sku.name), not $Sku. Leaving it unchanged; change redundancy in the portal if you need to."
    }
    if ($PSCmdlet.ShouldProcess($target, "Enforce Cool tier, HTTPS only, TLS 1.2, no public access, shared key $sharedKey")) {
        Invoke-Az -Arguments @(
            'storage', 'account', 'update',
            '--name', $AccountName,
            '--resource-group', $ResourceGroup,
            '--access-tier', 'Cool',
            '--https-only', 'true',
            '--min-tls-version', 'TLS1_2',
            '--allow-blob-public-access', 'false',
            '--allow-shared-key-access', $sharedKey,
            '-o', 'none'
        ) | Out-Null
        Write-Host "    Exists - settings enforced."
    }
}

# --- soft delete -----------------------------------------------------------
if ($SoftDeleteRetentionDays -gt 0) {
    Write-Step "Blob and container soft delete ($SoftDeleteRetentionDays days)"
    $softArgs = @(
        '--enable-delete-retention', 'true', '--delete-retention-days', "$SoftDeleteRetentionDays",
        '--enable-container-delete-retention', 'true', '--container-delete-retention-days', "$SoftDeleteRetentionDays"
    )
    $softAction = "Enable blob and container soft delete for $SoftDeleteRetentionDays days"
} else {
    Write-Step "Blob and container soft delete (disabled)"
    $softArgs = @('--enable-delete-retention', 'false', '--enable-container-delete-retention', 'false')
    $softAction = 'Disable blob and container soft delete'
}
if ($PSCmdlet.ShouldProcess($target, $softAction)) {
    Invoke-Az -Arguments (@(
        'storage', 'account', 'blob-service-properties', 'update',
        '--account-name', $AccountName,
        '--resource-group', $ResourceGroup
    ) + $softArgs + @('-o', 'none')) | Out-Null
}

# --- container -------------------------------------------------------------
# container-rm goes through Azure Resource Manager, so it works with shared
# keys disabled and before any data-plane role has propagated.
Write-Step "Container '$ContainerName'"
$container = Invoke-AzJson -Arguments @('storage', 'container-rm', 'show', '--storage-account', $AccountName, '--resource-group', $ResourceGroup, '--name', $ContainerName) -AllowFail
if (-not $container) {
    if ($PSCmdlet.ShouldProcess("container '$ContainerName' in '$AccountName'", 'Create (private)')) {
        Invoke-Az -Arguments @(
            'storage', 'container-rm', 'create',
            '--storage-account', $AccountName,
            '--resource-group', $ResourceGroup,
            '--name', $ContainerName,
            '--public-access', 'off',
            '-o', 'none'
        ) | Out-Null
        Write-Host "    Created."
    }
} else {
    if ($container.publicAccess -and $container.publicAccess -ne 'None') {
        Write-Warning "Container '$ContainerName' has public access '$($container.publicAccess)'. The account setting blocks it, but you may want to set it to off."
    }
    Write-Host "    Exists - reusing."
}

# --- role assignments ------------------------------------------------------
$role  = Get-BlobDataContributorRole
$scope = Get-ContainerScope -SubscriptionId $subId -ResourceGroup $ResourceGroup -AccountName $AccountName -ContainerName $ContainerName
$granted = @()
$newlyGranted = 0
if ($principals.Count -gt 0) {
    Write-Step "Granting '$role' on the container"
}
foreach ($p in $principals) {
    if (Test-RoleAssignment -ObjectId $p.ObjectId -Scope $scope -Role $role) {
        Write-Host "    $($p.DisplayName): already assigned."
        $granted += $p.ObjectId
        continue
    }
    if ($PSCmdlet.ShouldProcess($p.DisplayName, "Assign '$role' on container '$ContainerName'")) {
        Invoke-Az -Arguments @(
            'role', 'assignment', 'create',
            '--assignee-object-id', $p.ObjectId,
            '--assignee-principal-type', $p.PrincipalType,
            '--role', $role,
            '--scope', $scope,
            '-o', 'none'
        ) | Out-Null
        Write-Host "    $($p.DisplayName): assigned."
        $granted += $p.ObjectId
        $newlyGranted++
    }
}
if ($newlyGranted -gt 0) {
    Write-Host "    New role assignments can take a few minutes to take effect." -ForegroundColor Yellow
}

# --- outputs ---------------------------------------------------------------
$blobEndpoint = "https://$AccountName.blob.core.windows.net/"
$live = Invoke-AzJson -Arguments @('storage', 'account', 'show', '--name', $AccountName, '--resource-group', $ResourceGroup) -AllowFail
if ($live -and $live.primaryEndpoints.blob) { $blobEndpoint = $live.primaryEndpoints.blob }
$containerUrl = $blobEndpoint.TrimEnd('/') + '/' + $ContainerName

$connectionString = $null
if ($EnableConnectionString -and $live) {
    if ($PSCmdlet.ShouldProcess($target, 'Read the account connection string')) {
        $connectionString = Invoke-Az -Arguments @('storage', 'account', 'show-connection-string', '--name', $AccountName, '--resource-group', $ResourceGroup, '--query', 'connectionString', '-o', 'tsv')
    }
}

$result = [PSCustomObject]@{
    SubscriptionId          = $subId
    ResourceGroup           = $ResourceGroup
    Location                = $(if ($live) { $live.primaryLocation } else { $Location })
    AccountName             = $AccountName
    Sku                     = $(if ($live) { $live.sku.name } else { $Sku })
    AccessTier              = 'Cool'
    ContainerName           = $ContainerName
    BlobEndpoint            = $blobEndpoint
    ContainerUrl            = $containerUrl
    AuthMode                = $(if ($EnableConnectionString) { 'connection-string' } else { 'entra' })
    Role                    = $role
    RoleScope               = $scope
    GrantedPrincipalIds     = $granted
    SoftDeleteRetentionDays = $SoftDeleteRetentionDays
    ConnectionString        = $connectionString
}

if ($OutputFile) {
    if ($PSCmdlet.ShouldProcess($OutputFile, 'Write configuration JSON (without connection string)')) {
        $result | Select-Object -Property * -ExcludeProperty ConnectionString |
            ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $OutputFile -Encoding UTF8
        Write-Host "    Wrote $OutputFile"
    }
}

Write-Host ""
if ($WhatIfPreference) {
    Write-Host "What-if run: nothing was changed." -ForegroundColor Yellow
} else {
    Write-Host "Backup storage ready." -ForegroundColor Green
}
Write-Host "  Account:        $AccountName ($($result.Sku), Cool)"
Write-Host "  Container URL:  $containerUrl"
Write-Host "  Access:         $($result.AuthMode)"
Write-Host ""
Write-Host "BHGBrain does not upload backups to Blob Storage yet; that is a follow-up change." -ForegroundColor Yellow
Write-Host "Until then you can copy a backup by hand (needs the data role, or the connection string):"
Write-Host "  az storage blob upload --auth-mode login --account-name $AccountName --container-name $ContainerName --file <path-to.bhgb> --name <name.bhgb>"
Write-Host ""

$result
