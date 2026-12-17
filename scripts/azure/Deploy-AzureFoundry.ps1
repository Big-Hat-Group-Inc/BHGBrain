#requires -Version 5.1
<#
.SYNOPSIS
    Provision an Azure AI Foundry / Azure OpenAI resource and deploy an embedding
    model for use with BHGBrain's `azure-foundry` embedding provider.

.DESCRIPTION
    Starts from nothing but an Azure subscription and creates, idempotently:
      1. A resource group
      2. A Cognitive Services account (kind OpenAI by default) with a custom
         subdomain == the account name, so the `<name>.openai.azure.com` endpoint
         BHGBrain expects resolves and key-based auth works.
      3. An embedding model deployment whose *deployment name equals the model
         name* (BHGBrain sends the model name in the request body, so the two
         MUST match).

    Optionally also:
      4. Assigns 'Cognitive Services OpenAI User' on the account to a managed
         identity (-ManagedIdentityPrincipalId) so BHGBrain can authenticate
         keyless with a Microsoft Entra token (embedding.azure.auth = "entra").
      5. Deploys a chat model for BHGBrain's chat features (-ChatModel).
      6. Switches the account to Entra-only authentication (-DisableKeyAuth) —
         key auth stops working, so the role assignment must be in place.

    On success it prints the values BHGBrain needs and, unless -SkipBhgBrainConfig
    is given, writes them into your BHGBrain config.json. In the default
    (key) mode it also persists the API key to the AZURE_FOUNDRY_API_KEY user
    environment variable via Set-BhgBrainAzureConfig.ps1; with -DisableKeyAuth
    it instead writes embedding.azure.auth = "entra" and persists no key.

    Requires the Azure CLI (`az`). Install: https://aka.ms/installazurecli

.PARAMETER SubscriptionId
    Subscription to deploy into. Defaults to your currently active az subscription.

.PARAMETER ResourceGroup
    Resource group name. Created if missing. Default: rg-bhgbrain

.PARAMETER Location
    Azure region. Must support the chosen embedding model. Default: eastus
    (text-embedding-3-small/large are widely available in eastus, eastus2,
    westus3, etc. — see the README if creation fails on capacity.)

.PARAMETER AccountName
    Cognitive Services account name AND the global `<name>.openai.azure.com`
    subdomain. Must be globally unique, 2-64 chars, lowercase letters/numbers/
    hyphens. Default: bhgbrain-foundry (change it if taken).

.PARAMETER Kind
    OpenAI (classic Azure OpenAI, guarantees the .openai.azure.com endpoint) or
    AIServices (unified Azure AI Foundry resource). Default: OpenAI

.PARAMETER Model
    Embedding model to deploy. Default: text-embedding-3-small

.PARAMETER ModelVersion
    Model version. Default: 1

.PARAMETER Dimensions
    Embedding dimensions written to BHGBrain config. Auto-selected from the model
    when omitted (small=1536, large=3072, ada-002=1536).

.PARAMETER Capacity
    Deployment capacity in thousands of tokens/min (TPM). Default: 120

.PARAMETER Sku
    Account SKU. Default: S0

.PARAMETER ManagedIdentityPrincipalId
    Object (principal) ID of the managed identity BHGBrain runs as. When
    given, the script assigns 'Cognitive Services OpenAI User' on the account
    so the server can call Foundry keyless (embedding.azure.auth = "entra").
    Idempotent: an existing assignment is reused. Find it with:
    az vm show -n <vm> -g <rg> --query identity.principalId -o tsv   (VM)
    az containerapp show -n <app> -g <rg> --query identity.principalId -o tsv

.PARAMETER ChatModel
    Optional chat model to deploy for BHGBrain's chat features (extraction,
    summarization, rerank, query expansion, entailment, distillation). The
    deployment name equals the model name — point llm.base_url at
    https://<AccountName>.openai.azure.com/openai/v1 and set each feature's
    model to this deployment name.

.PARAMETER ChatModelVersion
    Chat deployment model version. Default: 1

.PARAMETER ChatCapacity
    Chat deployment capacity in thousands of tokens/min (TPM). Default: 120

.PARAMETER DisableKeyAuth
    Switch the account to Microsoft Entra-only authentication
    (disableLocalAuth). Requires the role assignment above to be in place for
    whatever identity calls the endpoint. BHGBrain config is written with
    embedding.azure.auth = "entra" and no key is persisted.

.PARAMETER SkipBhgBrainConfig
    Provision only; do not touch config.json or environment variables.

.EXAMPLE
    ./Deploy-AzureFoundry.ps1 -AccountName bhgbrain-kevin-1 -Location eastus2

.EXAMPLE
    ./Deploy-AzureFoundry.ps1 -Model text-embedding-3-large -Dimensions 3072 -SkipBhgBrainConfig

.EXAMPLE
    ./Deploy-AzureFoundry.ps1 -AccountName bhgbrain-xyz -ManagedIdentityPrincipalId <object-id> `
        -ChatModel gpt-4o-mini -DisableKeyAuth
#>
[CmdletBinding()]
param(
    [string]$SubscriptionId,
    [string]$ResourceGroup = 'rg-bhgbrain',
    [string]$Location       = 'eastus',
    [string]$AccountName    = 'bhgbrain-foundry',
    [ValidateSet('OpenAI', 'AIServices')]
    [string]$Kind           = 'OpenAI',
    [string]$Model          = 'text-embedding-3-small',
    [string]$ModelVersion   = '1',
    [int]$Dimensions        = 0,
    [int]$Capacity          = 120,
    [string]$Sku            = 'S0',
    [string]$ManagedIdentityPrincipalId,
    [string]$ChatModel,
    [string]$ChatModelVersion = '1',
    [int]$ChatCapacity        = 120,
    [switch]$DisableKeyAuth,
    [switch]$SkipBhgBrainConfig
)

$ErrorActionPreference = 'Stop'

# --- helpers ---------------------------------------------------------------
function Invoke-Az {
    # Run az, throw on non-zero exit, return trimmed stdout.
    param([Parameter(Mandatory)][string[]]$Args, [switch]$AllowFail)
    $out = & az @Args 2>&1
    if ($LASTEXITCODE -ne 0 -and -not $AllowFail) {
        throw "az $($Args -join ' ') failed:`n$out"
    }
    return ($out | Out-String).Trim()
}

function Write-Step { param([string]$Msg) Write-Host "==> $Msg" -ForegroundColor Cyan }

# --- preflight -------------------------------------------------------------
if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    throw "Azure CLI ('az') not found. Install it from https://aka.ms/installazurecli, then run 'az login'."
}

$AccountName = $AccountName.ToLowerInvariant()
if ($AccountName -notmatch '^[a-z0-9-]{2,64}$') {
    throw "AccountName '$AccountName' is invalid. Use 2-64 lowercase letters, numbers, or hyphens."
}

if ($Dimensions -le 0) {
    $Dimensions = switch ($Model) {
        'text-embedding-3-large' { 3072 }
        'text-embedding-3-small' { 1536 }
        'text-embedding-ada-002' { 1536 }
        default                  { 1536 }
    }
}

if ($ManagedIdentityPrincipalId -and $ManagedIdentityPrincipalId -notmatch '^[0-9a-fA-F-]{36}$') {
    $principalHint = 'az vm show -n <vm> -g <rg> --query identity.principalId -o tsv'
    throw "ManagedIdentityPrincipalId '$ManagedIdentityPrincipalId' is not a GUID. " +
        "Pass the identity's object (principal) ID, e.g. from '$principalHint'."
}

Write-Step "Checking az login"
$acct = Invoke-Az @('account', 'show', '-o', 'json') -AllowFail
if (-not $acct) { throw "Not logged in. Run 'az login' (or 'az login --use-device-code') and retry." }

if ($SubscriptionId) {
    Write-Step "Selecting subscription $SubscriptionId"
    Invoke-Az @('account', 'set', '--subscription', $SubscriptionId) | Out-Null
}
$subName = Invoke-Az @('account', 'show', '--query', 'name', '-o', 'tsv')
$subId   = Invoke-Az @('account', 'show', '--query', 'id', '-o', 'tsv')
Write-Host "    Subscription: $subName ($subId)"

# --- provider registration -------------------------------------------------
Write-Step "Ensuring Microsoft.CognitiveServices provider is registered"
$state = Invoke-Az @('provider', 'show', '--namespace', 'Microsoft.CognitiveServices', '--query', 'registrationState', '-o', 'tsv') -AllowFail
if ($state -ne 'Registered') {
    Invoke-Az @('provider', 'register', '--namespace', 'Microsoft.CognitiveServices', '--wait') | Out-Null
}

# --- resource group --------------------------------------------------------
Write-Step "Resource group '$ResourceGroup' in $Location"
Invoke-Az @('group', 'create', '--name', $ResourceGroup, '--location', $Location, '-o', 'none') | Out-Null

# --- account ---------------------------------------------------------------
Write-Step "Cognitive Services account '$AccountName' (kind=$Kind, sku=$Sku)"
$exists = Invoke-Az @('cognitiveservices', 'account', 'show', '--name', $AccountName, '--resource-group', $ResourceGroup, '-o', 'json') -AllowFail
if (-not $exists) {
    Invoke-Az @(
        'cognitiveservices', 'account', 'create',
        '--name', $AccountName,
        '--resource-group', $ResourceGroup,
        '--location', $Location,
        '--kind', $Kind,
        '--sku', $Sku,
        '--custom-domain', $AccountName,
        '--yes', '-o', 'none'
    ) | Out-Null
    Write-Host "    Created."
} else {
    Write-Host "    Already exists - reusing."
}

# --- model deployment ------------------------------------------------------
# Deployment name MUST equal the model name for BHGBrain.
function Ensure-Deployment {
    param(
        [Parameter(Mandatory)][string]$DeploymentName,
        [Parameter(Mandatory)][string]$Version,
        [Parameter(Mandatory)][int]$TpmCapacity
    )
    $depExists = Invoke-Az @(
        'cognitiveservices', 'account', 'deployment', 'show',
        '--name', $AccountName, '--resource-group', $ResourceGroup,
        '--deployment-name', $DeploymentName, '-o', 'json'
    ) -AllowFail
    if (-not $depExists) {
        Invoke-Az @(
            'cognitiveservices', 'account', 'deployment', 'create',
            '--name', $AccountName,
            '--resource-group', $ResourceGroup,
            '--deployment-name', $DeploymentName,
            '--model-name', $DeploymentName,
            '--model-version', $Version,
            '--model-format', 'OpenAI',
            '--sku-name', 'Standard',
            '--sku-capacity', "$TpmCapacity",
            '-o', 'none'
        ) | Out-Null
        Write-Host "    Deployed."
    } else {
        Write-Host "    Already exists - reusing."
    }
}

Write-Step "Deploying model '$Model' (version $ModelVersion, capacity ${Capacity}K TPM)"
Ensure-Deployment -DeploymentName $Model -Version $ModelVersion -TpmCapacity $Capacity

if ($ChatModel) {
    Write-Step "Deploying chat model '$ChatModel' (version $ChatModelVersion, capacity ${ChatCapacity}K TPM)"
    Ensure-Deployment -DeploymentName $ChatModel -Version $ChatModelVersion -TpmCapacity $ChatCapacity
}

# --- access ----------------------------------------------------------------
$accountScope = "/subscriptions/$subId/resourceGroups/$ResourceGroup/providers/Microsoft.CognitiveServices/accounts/$AccountName"

if ($ManagedIdentityPrincipalId) {
    Write-Step "Assigning 'Cognitive Services OpenAI User' to identity $ManagedIdentityPrincipalId"
    # The lookup must succeed and parse before we trust it: a failed lookup
    # (e.g. a transient ARM error) must never read as "already assigned",
    # or -DisableKeyAuth below could cut off the only working credential.
    # stdout only, so az warnings on stderr cannot break the JSON parse.
    $lookupArgs = @(
        'role', 'assignment', 'list',
        '--scope', $accountScope,
        '--assignee-object-id', $ManagedIdentityPrincipalId,
        '--role', 'Cognitive Services OpenAI User',
        '-o', 'json'
    )
    $lookupOut = & az @lookupArgs 2>$null
    if ($LASTEXITCODE -ne 0) {
        throw "Role-assignment lookup failed (az $($lookupArgs -join ' ') exited $LASTEXITCODE). " +
            "Stopping before changing access; rerun once the lookup succeeds."
    }
    try {
        $assignments = @(($lookupOut | Out-String) | ConvertFrom-Json -ErrorAction Stop)
    } catch {
        throw "Role-assignment lookup returned output that is not valid JSON; stopping before changing access.`n$lookupOut"
    }
    if (@($assignments | Where-Object { $_ -and $_.id }).Count -gt 0) {
        Write-Host "    Already assigned - reusing."
    } else {
        Invoke-Az @(
            'role', 'assignment', 'create',
            '--assignee-object-id', $ManagedIdentityPrincipalId,
            '--assignee-principal-type', 'ServicePrincipal',
            '--role', 'Cognitive Services OpenAI User',
            '--scope', $accountScope
        ) | Out-Null
        Write-Host "    Assigned. New role assignments can take a few minutes to take effect."
    }
} elseif ($DisableKeyAuth) {
    Write-Host "    WARNING: -DisableKeyAuth without -ManagedIdentityPrincipalId: make sure SOME identity" -ForegroundColor Yellow
    Write-Host "    holds 'Cognitive Services OpenAI User' on the account or every call will 401/403." -ForegroundColor Yellow
}

if ($DisableKeyAuth) {
    # `az cognitiveservices account update` cannot set disableLocalAuth; the
    # documented route is a direct PATCH on the account resource.
    Write-Step "Disabling key authentication (properties.disableLocalAuth = true)"
    Invoke-Az @(
        'rest', '--method', 'patch',
        '--url', "https://management.azure.com$accountScope`?api-version=2023-05-01",
        '--body', '{"properties": {"disableLocalAuth": true}}'
    ) | Out-Null
    Write-Host "    Key authentication disabled; Microsoft Entra tokens only."
}

# --- retrieve outputs ------------------------------------------------------
Write-Step "Retrieving endpoint"
$endpoint = Invoke-Az @('cognitiveservices', 'account', 'show', '--name', $AccountName, '--resource-group', $ResourceGroup, '--query', 'properties.endpoint', '-o', 'tsv')
$openaiHost = "https://$AccountName.openai.azure.com"
$apiKey = $null
if (-not $DisableKeyAuth) {
    $apiKey = Invoke-Az @('cognitiveservices', 'account', 'keys', 'list', '--name', $AccountName, '--resource-group', $ResourceGroup, '--query', 'key1', '-o', 'tsv')
}

Write-Host ""
Write-Host "Provisioning complete." -ForegroundColor Green
Write-Host "  resource_name (BHGBrain): $AccountName"
Write-Host "  OpenAI endpoint:          $openaiHost/openai/v1/embeddings"
Write-Host "  Account endpoint:         $endpoint"
Write-Host "  Model / deployment:       $Model"
Write-Host "  Dimensions:               $Dimensions"
if ($ChatModel) {
    Write-Host "  Chat model / deployment:  $ChatModel"
}
if ($DisableKeyAuth) {
    Write-Host "  Key authentication:       disabled (Microsoft Entra only)"
}
Write-Host ""

if ($ChatModel -or $DisableKeyAuth) {
    Write-Host "Chat features against this resource need config.json entries:"
    Write-Host "  llm.base_url = $openaiHost/openai/v1"
    if ($DisableKeyAuth) {
        Write-Host '  llm.auth     = "entra"   (no API keys are read for any chat feature)'
    } else {
        Write-Host '  llm.auth     = "api-key" (default; per-feature API keys still apply)'
    }
    if ($ChatModel) {
        Write-Host "  each feature's model must equal the deployment name: $ChatModel"
    }
    Write-Host '  entra.scope defaults to https://cognitiveservices.azure.com/.default (override via entra.scope).'
    Write-Host ""
}

# --- configure BHGBrain ----------------------------------------------------
if ($SkipBhgBrainConfig) {
    Write-Host "Skipping BHGBrain config (--SkipBhgBrainConfig)." -ForegroundColor Yellow
    if ($DisableKeyAuth) {
        Write-Host "To finish manually, set embedding.azure.auth = \"entra\" in config.json and run Set-BhgBrainAzureConfig.ps1:" -ForegroundColor Yellow
        Write-Host "  ./Set-BhgBrainAzureConfig.ps1 -ResourceName $AccountName -Model $Model -Dimensions $Dimensions -AuthMode entra" -ForegroundColor Yellow
    } else {
        Write-Host "To finish manually, set AZURE_FOUNDRY_API_KEY and run Set-BhgBrainAzureConfig.ps1:" -ForegroundColor Yellow
        Write-Host "  ./Set-BhgBrainAzureConfig.ps1 -ResourceName $AccountName -Model $Model -Dimensions $Dimensions -ApiKey <key>"
    }
} else {
    $configScript = Join-Path $PSScriptRoot 'Set-BhgBrainAzureConfig.ps1'
    if ($DisableKeyAuth) {
        Write-Step "Configuring BHGBrain (config.json with embedding.azure.auth = entra; no key persisted)"
        & $configScript -ResourceName $AccountName -Model $Model -Dimensions $Dimensions -AuthMode entra
    } else {
        Write-Step "Configuring BHGBrain (config.json + AZURE_FOUNDRY_API_KEY)"
        & $configScript -ResourceName $AccountName -Model $Model -Dimensions $Dimensions -ApiKey $apiKey
    }
}

# Return a structured object for scripted callers.
[PSCustomObject]@{
    ResourceName  = $AccountName
    ResourceGroup = $ResourceGroup
    Location      = $Location
    Kind          = $Kind
    Endpoint      = $openaiHost
    Model         = $Model
    Dimensions    = $Dimensions
    ChatModel     = $ChatModel
    ApiKey        = $apiKey
    AuthMode      = if ($DisableKeyAuth) { 'entra' } else { 'api-key' }
    KeyAuthDisabled = [bool]$DisableKeyAuth
    OpenAiUserRoleAssigned = [bool]$ManagedIdentityPrincipalId
}
