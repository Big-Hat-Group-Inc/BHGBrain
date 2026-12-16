#requires -Version 5.1
<#
    Shared helpers for the BHGBrain Azure backup-storage scripts
    (Install-Prerequisites.ps1, Connect-AzureSubscription.ps1,
    New-BackupStorage.ps1, Setup-AzureBackup.ps1).

    Everything here talks to Azure through the Azure CLI (`az`), the same tool
    the Foundry scripts in this folder use, so one install and one `az login`
    serve both. Nothing in this module changes Azure state on its own: the
    scripts decide what to create and wrap each change in ShouldProcess.
#>

Set-StrictMode -Version Latest

# Role the backup identity needs on the container: read, write and delete
# blobs. Granted at container scope, not account scope.
$script:BlobDataContributorRole = 'Storage Blob Data Contributor'

function Write-Step {
    param([Parameter(Mandatory)][string]$Message)
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Test-AzCli {
    <# True when the Azure CLI is on PATH. #>
    return [bool](Get-Command az -ErrorAction SilentlyContinue)
}

function Assert-AzCli {
    if (-not (Test-AzCli)) {
        throw "Azure CLI ('az') not found. Run ./Install-Prerequisites.ps1, or install it from https://aka.ms/installazurecli."
    }
}

function Invoke-Az {
    <#
    .SYNOPSIS
        Run az with the given arguments and return trimmed stdout.
    .DESCRIPTION
        Throws on a non-zero exit unless -AllowFail is given, in which case it
        returns $null. stderr is kept apart from stdout so that az warnings
        never end up inside a value the caller parses.

        The error preference is set to 'Continue' for this function only. On
        Windows PowerShell 5.1 (and PowerShell before 7.2) redirected native
        stderr becomes error records, so under a caller's 'Stop' preference a
        warning or an expected failure (`account show` before sign-in) would
        throw before $LASTEXITCODE and -AllowFail are checked.
    #>
    param(
        [Parameter(Mandatory)][string[]]$Arguments,
        [switch]$AllowFail
    )
    # Local to this function's scope; the caller's preference is untouched.
    $ErrorActionPreference = 'Continue'
    $errFile = [System.IO.Path]::GetTempFileName()
    try {
        $out = & az @Arguments 2>$errFile
        $code = $LASTEXITCODE
        if ($code -ne 0) {
            if ($AllowFail) { return $null }
            $err = (Get-Content -Raw -LiteralPath $errFile -ErrorAction SilentlyContinue)
            throw "az $($Arguments -join ' ') failed (exit $code):`n$err"
        }
        return (($out | Out-String).Trim())
    } finally {
        Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-AzJson {
    <# Run az with `-o json` and return the parsed object, or $null on failure with -AllowFail. #>
    param(
        [Parameter(Mandatory)][string[]]$Arguments,
        [switch]$AllowFail
    )
    $raw = Invoke-Az -Arguments ($Arguments + @('-o', 'json')) -AllowFail:$AllowFail
    if (-not $raw) { return $null }
    return ($raw | ConvertFrom-Json)
}

function Get-AzContext {
    <#
    .SYNOPSIS
        The signed-in az account, or $null when az is not signed in.
    .OUTPUTS
        PSCustomObject with SubscriptionId, SubscriptionName, TenantId, UserName, UserType.
    #>
    $acct = Invoke-AzJson -Arguments @('account', 'show') -AllowFail
    if (-not $acct) { return $null }
    return [PSCustomObject]@{
        SubscriptionId   = $acct.id
        SubscriptionName = $acct.name
        TenantId         = $acct.tenantId
        UserName         = $acct.user.name
        UserType         = $acct.user.type   # 'user' or 'servicePrincipal'
    }
}

function Assert-AzContext {
    $ctx = Get-AzContext
    if (-not $ctx) {
        throw "Not signed in to Azure. Run ./Connect-AzureSubscription.ps1 (or 'az login') and retry."
    }
    return $ctx
}

function Get-SignedInPrincipal {
    <#
    .SYNOPSIS
        Object ID and principal type of whoever az is signed in as.
    .DESCRIPTION
        For a user sign-in this is the user's Entra object ID. For a service
        principal sign-in (`az login --service-principal`) it is the service
        principal's object ID, not its app (client) ID.
    #>
    $ctx = Assert-AzContext
    if ($ctx.UserType -eq 'servicePrincipal') {
        $id = Invoke-Az -Arguments @('ad', 'sp', 'show', '--id', $ctx.UserName, '--query', 'id', '-o', 'tsv')
        return [PSCustomObject]@{ ObjectId = $id; PrincipalType = 'ServicePrincipal'; DisplayName = $ctx.UserName }
    }
    $id = Invoke-Az -Arguments @('ad', 'signed-in-user', 'show', '--query', 'id', '-o', 'tsv')
    return [PSCustomObject]@{ ObjectId = $id; PrincipalType = 'User'; DisplayName = $ctx.UserName }
}

function Test-StorageAccountName {
    <# Azure storage account names: 3-24 characters, lowercase letters and digits only. #>
    param([Parameter(Mandatory)][string]$Name)
    return ($Name -cmatch '^[a-z0-9]{3,24}$')
}

function Test-ContainerName {
    <#
        Blob container names: 3-63 characters, lowercase letters, digits and
        hyphens, starting and ending with a letter or digit, no double hyphens.
    #>
    param([Parameter(Mandatory)][string]$Name)
    return ($Name -cmatch '^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$')
}

function Get-DefaultStorageAccountName {
    <#
    .SYNOPSIS
        A stable default account name for a subscription: 'bhgbrainbak' plus
        the first 8 hex characters of a SHA-256 of the subscription ID and
        resource group.
    .DESCRIPTION
        Storage account names are global, so a fixed default would collide
        between tenants. Hashing keeps the name the same on every rerun in the
        same subscription and resource group, which keeps the scripts
        idempotent without the caller having to remember a name.
    #>
    param(
        [Parameter(Mandatory)][string]$SubscriptionId,
        [Parameter(Mandatory)][string]$ResourceGroup
    )
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$SubscriptionId/$ResourceGroup".ToLowerInvariant()))
    } finally {
        $sha.Dispose()
    }
    $hex = -join ($bytes[0..3] | ForEach-Object { $_.ToString('x2') })
    return "bhgbrainbak$hex"
}

function Get-ContainerScope {
    <# ARM scope string for a blob container, used for role assignments. #>
    param(
        [Parameter(Mandatory)][string]$SubscriptionId,
        [Parameter(Mandatory)][string]$ResourceGroup,
        [Parameter(Mandatory)][string]$AccountName,
        [Parameter(Mandatory)][string]$ContainerName
    )
    return "/subscriptions/$SubscriptionId/resourceGroups/$ResourceGroup/providers/Microsoft.Storage/storageAccounts/$AccountName/blobServices/default/containers/$ContainerName"
}

function Test-RoleAssignment {
    <# True when the principal already holds the role at exactly this scope. #>
    param(
        [Parameter(Mandatory)][string]$ObjectId,
        [Parameter(Mandatory)][string]$Scope,
        [string]$Role = $script:BlobDataContributorRole
    )
    $count = Invoke-Az -Arguments @(
        'role', 'assignment', 'list',
        '--assignee', $ObjectId,
        '--role', $Role,
        '--scope', $Scope,
        '--query', 'length(@)', '-o', 'tsv'
    ) -AllowFail
    return ($count -and [int]$count -gt 0)
}

function Get-BlobDataContributorRole {
    return $script:BlobDataContributorRole
}

Export-ModuleMember -Function @(
    'Write-Step',
    'Test-AzCli',
    'Assert-AzCli',
    'Invoke-Az',
    'Invoke-AzJson',
    'Get-AzContext',
    'Assert-AzContext',
    'Get-SignedInPrincipal',
    'Test-StorageAccountName',
    'Test-ContainerName',
    'Get-DefaultStorageAccountName',
    'Get-ContainerScope',
    'Test-RoleAssignment',
    'Get-BlobDataContributorRole'
)
