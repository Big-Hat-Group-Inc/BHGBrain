# Azure setup scripts for BHGBrain

Two independent sets of PowerShell scripts, both driven by the Azure CLI:

- [Azure AI Foundry](#azure-ai-foundry-setup) — embeddings for the `azure-foundry` provider.
- [Backup storage](#backup-storage-azure-blob-cool-tier) — a Cool-tier Blob Storage container for `.bhgb` backups.

## Azure AI Foundry setup

These scripts provision an Azure AI Foundry / Azure OpenAI resource from scratch
and point BHGBrain at it via the `azure-foundry` embedding provider. You only
need an Azure subscription to start.

### What gets created

| Step | Resource |
| ---- | -------- |
| 1 | Resource group (default `rg-bhgbrain`) |
| 2 | Cognitive Services account (kind `OpenAI`) with a custom subdomain == the account name, exposing `https://<name>.openai.azure.com` |
| 3 | An embedding model deployment whose **deployment name equals the model name** |
| 4 | *(optional, `-ManagedIdentityPrincipalId`)* `Cognitive Services OpenAI User` on the account for that identity |
| 5 | *(optional, `-ChatModel`)* a chat model deployment, also name == model |
| 6 | *(optional, `-DisableKeyAuth`)* key authentication switched off — Entra tokens only |

> **Why deployment name == model name:** BHGBrain's Azure provider
> (`src/embedding/azure-foundry.ts`) calls
> `https://<resource_name>.openai.azure.com/openai/v1/embeddings` and sends the
> model name in the request body. Azure routes that to the deployment of the same
> name, so the two must match. The scripts enforce this for you.

### Prerequisites

- **Azure CLI** — install from <https://aka.ms/installazurecli>, then:
  ```powershell
  az login            # or: az login --use-device-code
  ```
- Run the scripts from PowerShell (5.1 or 7+).

### Quick start

```powershell
cd scripts/azure

# Provision + deploy + configure BHGBrain in one shot.
# AccountName must be GLOBALLY UNIQUE (it becomes <name>.openai.azure.com).
./Deploy-AzureFoundry.ps1 -AccountName bhgbrain-<something-unique> -Location eastus
```

This will:
1. Create the resource group, account, and `text-embedding-3-small` deployment.
2. Print the endpoint, resource name, and dimensions.
3. Set `embedding.provider = azure-foundry` (and model/dimensions/`azure.resource_name`)
   in your `config.json` at `%LOCALAPPDATA%\BHGBrain\config.json`.
4. Persist the key to the `AZURE_FOUNDRY_API_KEY` user environment variable.

Then restart BHGBrain. Verify embeddings work:

```powershell
bhgbrain health
```

### Common options

```powershell
# Larger model (3072 dims)
./Deploy-AzureFoundry.ps1 -AccountName bhgbrain-xyz -Model text-embedding-3-large -Dimensions 3072

# Provision only, don't touch BHGBrain config
./Deploy-AzureFoundry.ps1 -AccountName bhgbrain-xyz -SkipBhgBrainConfig

# Use the unified Azure AI Foundry (AIServices) resource kind instead of classic OpenAI
./Deploy-AzureFoundry.ps1 -AccountName bhgbrain-xyz -Kind AIServices

# A specific subscription / region / capacity (TPM in thousands)
./Deploy-AzureFoundry.ps1 -AccountName bhgbrain-xyz -SubscriptionId <guid> -Location eastus2 -Capacity 240
```

### Keyless with a managed identity (Microsoft Entra)

Instead of storing an API key, BHGBrain can call Foundry with a token from a
managed identity (`embedding.azure.auth = "entra"`, no key env var at all).
One provisioning run sets everything up:

```powershell
./Deploy-AzureFoundry.ps1 -AccountName bhgbrain-xyz `
    -ManagedIdentityPrincipalId <identity-object-id> `
    -ChatModel gpt-4o-mini `
    -DisableKeyAuth
```

This:

1. Assigns `Cognitive Services OpenAI User` on the account to the identity
   (idempotent; rerun-safe). The object (principal) ID is the identity's, not
   its client/app ID: `az vm show -n <vm> -g <rg> --query identity.principalId -o tsv`
   for a VM, `az containerapp show ...` for a Container App.
2. Optionally deploys a chat model (`-ChatModel`, deployment name == model
   name) for the chat features via `llm.base_url`.
3. With `-DisableKeyAuth`, patches the account to `disableLocalAuth` — after
   this, keys no longer work at all, so run it only with the role assignment
   in place (or grant the role separately afterwards).
4. Writes `embedding.azure.auth: "entra"` into `config.json` and persists no
   key. The script prints the `llm.base_url` / `llm.auth` values for the chat
   features; set a user-assigned identity's client ID with the `entra.client_id`
   config key (system-assigned is the default).

New role assignments take a few minutes to take effect; a 401/403 right after
setup usually just means "wait". For a user-assigned identity, also set
`entra.client_id` in `config.json`.

### Configure an existing deployment

If you already have an Azure account + deployment and only want to update BHGBrain:

```powershell
./Set-BhgBrainAzureConfig.ps1 -ResourceName <account-name> -Model text-embedding-3-small -Dimensions 1536 -ApiKey <key>

# ...or keyless, with the managed identity holding 'Cognitive Services OpenAI User':
./Set-BhgBrainAzureConfig.ps1 -ResourceName <account-name> -Model text-embedding-3-small -Dimensions 1536 -AuthMode entra
```

It backs up `config.json` to `config.json.bak` before editing.

### Tear down

```powershell
# Delete just the account (soft-delete) and purge so the name is reusable now
./Remove-AzureFoundry.ps1 -AccountName bhgbrain-xyz -Purge

# Or remove the whole resource group
./Remove-AzureFoundry.ps1 -DeleteResourceGroup
```

Teardown does **not** revert `config.json` — restore the `.bak` or set
`embedding.provider` back to `openai`.

### Dimension constraints (enforced by BHGBrain's Zod schema)

| Model | Max dimensions |
| ----- | -------------- |
| `text-embedding-3-small` | 1536 |
| `text-embedding-3-large` | 3072 |
| `text-embedding-ada-002` | 1536 (exactly) |

### Troubleshooting

- **`InvalidResourceName` / name taken** — the account name is a *global*
  subdomain. Pick a more unique `-AccountName`.
- **Model/capacity not available in region** — try `-Location eastus2`,
  `westus3`, or another region; or lower `-Capacity`. Check availability with
  `az cognitiveservices model list --location <region> -o table`.
- **`Missing environment variable: AZURE_FOUNDRY_API_KEY`** at BHGBrain startup —
  open a new terminal (the user env var isn't visible to already-running shells),
  or re-run with the key in the current session.
- **`401/403` from the endpoint** — the account needs a custom subdomain for
  key auth; the scripts set `--custom-domain <name>` automatically. If you made
  the account by hand without one, recreate it. With `embedding.azure.auth =
  "entra"`, a 401/403 means the identity lacks `Cognitive Services OpenAI User`
  on the account (or the assignment hasn't propagated yet — wait a few minutes),
  or `entra.scope` was overridden to a scope the resource doesn't accept.

## Backup storage (Azure Blob, Cool tier)

These scripts create an off-box home for BHGBrain backups: a Cool-tier storage
account with one private container, reachable with Entra ID instead of a key.

> **Provisioning only.** BHGBrain does not upload backups to Blob Storage yet.
> `bhgbrain backup create` still writes `.bhgb` files to `<data_dir>/backups/`.
> Wiring the upload into `BackupService` is a separate follow-up change. Until
> then, copy a backup by hand (see [Copy a backup by hand](#copy-a-backup-by-hand)).

### What gets created

| Step | Resource |
| ---- | -------- |
| 1 | Resource group (default `rg-bhgbrain`, shared with the Foundry scripts) |
| 2 | Storage account: StorageV2, **Cool** access tier, `Standard_LRS` by default, HTTPS only, minimum TLS 1.2, anonymous blob access off, shared-key access off |
| 3 | Blob and container soft delete, 14 days by default |
| 4 | Private container (default `bhgbrain-backups`) |
| 5 | `Storage Blob Data Contributor` **on that container only** for each managed identity you pass, and for you with `-GrantCurrentUser` |

The default account name is `bhgbrainbak` plus 8 hex characters derived from
the subscription ID and resource group, so it is globally unique and the same on
every rerun. Pass `-AccountName` to choose your own (3-24 lowercase letters and
digits).

### Scripts

| Script | Does |
| ------ | ---- |
| `Setup-AzureBackup.ps1` | Runs the three below in order. Start here. |
| `Install-Prerequisites.ps1` | Checks PowerShell and the Azure CLI. `-Install` installs the CLI with winget (Windows) or Homebrew (macOS); on Linux it prints the instructions. |
| `Connect-AzureSubscription.ps1` | `az login` if needed (`-UseDeviceCode`, `-TenantId`), then selects `-SubscriptionId`. |
| `New-BackupStorage.ps1` | Creates or updates everything in the table above. |
| `common/AzBackupStorage.psm1` | Shared helpers. |

All of them run on PowerShell 5.1 or 7+, and all are safe to rerun: existing
resources are reused, the account's security settings are reapplied, and
existing role assignments are left as they are. `-WhatIf` on
`Setup-AzureBackup.ps1` or `New-BackupStorage.ps1` prints the plan and changes
nothing (it still signs in, because the plan depends on what already exists).

### Quick start

```powershell
cd scripts/azure

# See what would happen
./Setup-AzureBackup.ps1 -WhatIf

# Developer machine: create the storage and grant yourself access
./Setup-AzureBackup.ps1

# Server: grant the managed identity that runs BHGBrain (its object/principal ID),
# keep a copy in another zone, and save the result
./Setup-AzureBackup.ps1 -ManagedIdentityPrincipalId <object-id> -Sku Standard_ZRS -OutputFile ./backup-storage.json
```

With neither `-ManagedIdentityPrincipalId` nor `-EnableConnectionString`,
`Setup-AzureBackup.ps1` grants access to the signed-in user. `New-BackupStorage.ps1`
on its own grants only what you ask for, and warns when that is nothing.

Find a Container App's system-assigned identity with
`az containerapp show -n <app> -g <rg> --query identity.principalId -o tsv`, or a
VM's with `az vm show -n <vm> -g <rg> --query identity.principalId -o tsv`.

### Access: keyless by default

The account is created with **shared-key access disabled**. Code reaches it
with Entra ID (`DefaultAzureCredential` in the Azure SDK, `--auth-mode login`
in the CLI), using whichever identity holds the role. There is no key to store
or rotate, and no Key Vault is involved.

For a runtime that cannot use Entra ID, `-EnableConnectionString` keeps shared-key
access on and returns the account connection string in the result object. It
is a long-lived secret with full access to the **whole account**, not just the
container, so prefer a managed identity. `-OutputFile` never writes it to disk.

New role assignments can take a few minutes to take effect. A `403
AuthorizationPermissionMismatch` straight after setup usually just means "wait".

### Output

`New-BackupStorage.ps1` (and so `Setup-AzureBackup.ps1`) returns an object, and
with `-OutputFile` writes it as JSON:

| Field | Example |
| ----- | ------- |
| `AccountName` | `bhgbrainbak1a2b3c4d` |
| `ContainerName` | `bhgbrain-backups` |
| `BlobEndpoint` | `https://bhgbrainbak1a2b3c4d.blob.core.windows.net/` |
| `ContainerUrl` | `https://bhgbrainbak1a2b3c4d.blob.core.windows.net/bhgbrain-backups` |
| `AuthMode` | `entra` or `connection-string` |
| `RoleScope` | the container's resource ID |
| `GrantedPrincipalIds` | object IDs holding the role |
| `ConnectionString` | only with `-EnableConnectionString`; never written to `-OutputFile` |

These are the values the follow-up change will read. BHGBrain ignores them today.

### Copy a backup by hand

```powershell
bhgbrain backup create
az storage blob upload --auth-mode login `
  --account-name <account> --container-name bhgbrain-backups `
  --file <data_dir>/backups/<file>.bhgb --name <file>.bhgb
```

To restore, download the blob into `<data_dir>/backups/` and run
`bhgbrain backup restore <path>`.

### Costs and options

- **Cool tier** costs less to store and more to read than Hot, and bills a
  minimum of **30 days** per blob: deleting or overwriting a backup sooner still
  costs 30 days. That suits backups, which are written often and read rarely.
- **Redundancy**: `-Sku Standard_ZRS` (three zones) or `Standard_GRS` (second
  region) for more durability. The scripts do not change the SKU of an existing
  account; they warn instead.
- **Soft delete**: `-SoftDeleteRetentionDays 0` turns it off; any value from 1
  to 365 sets the window.
- **Retention** of old backups in the container (a lifecycle policy) is part of
  the follow-up change, not these scripts.

### Tear down

```powershell
az storage account delete -n <account> -g rg-bhgbrain --yes
# or, if nothing else lives there:
az group delete -n rg-bhgbrain --yes
```

`rg-bhgbrain` is also the default group for the Foundry account. Delete the
whole group only if you mean to remove both.
