## Context

`scripts/azure/` already holds the Azure AI Foundry scripts (`Deploy-AzureFoundry.ps1` and friends). They use the Azure CLI, run on PowerShell 5.1 or 7+, default to resource group `rg-bhgbrain`, and print `==> step` lines. Backups are `.bhgb` files from `BackupService.create()`, written to `<data_dir>/backups/`.

## Goals / Non-Goals

**Goals:** a repeatable, rerunnable way to create a private, low-cost, keyless Blob container for backups, and to grant exactly the identities that need it.

**Non-Goals:** any change to BHGBrain itself; lifecycle or retention rules in the container; Qdrant snapshots; Key Vault.

## Decisions

### 1. Azure CLI, not the Az PowerShell module
The original BIG-302 plan named the Az module and PowerShell 7+. The Foundry scripts, which landed on `main` first, use the Azure CLI and allow 5.1. Using the CLI here means one install and one `az login` for everything in the folder, and the helpers follow the same pattern. Rejected: Az module (a second toolchain and sign-in next to the CLI).

### 2. Container-scoped data role
`Storage Blob Data Contributor` is assigned at the container's resource ID, not the account or resource group. A backup identity needs to read, write and delete blobs in one container and nothing else.

### 3. Shared-key access off unless asked for
With shared keys off, the only way in is Entra ID, so there is no secret to leak or rotate. `-EnableConnectionString` turns shared keys on and returns the connection string. That string grants the whole account, so it is never written to `-OutputFile`.

### 4. Container through Resource Manager
The container is created and read with `az storage container-rm`, which goes through Azure Resource Manager. `az storage container` would need a data-plane credential: a shared key (disabled) or a data role that may not have propagated yet on a first run.

### 5. Deterministic default account name
Storage account names are global. The default is `bhgbrainbak` plus the first 8 hex characters of SHA-256(`<subscription-id>/<resource-group>`), so it is unlikely to collide across tenants and is the same on every rerun. Rejected: a random suffix (a rerun would create a second account), a fixed name (collides).

### 6. Rerunnable, with settings reapplied
An existing account is reused, and `az storage account update` reapplies Cool tier, HTTPS only, TLS 1.2, no anonymous access, and the shared-key setting on every run. The SKU is not changed on an existing account, because a redundancy change can mean a migration. The script warns instead. Existing role assignments are detected and skipped.

### 7. Soft delete on by default
Blob and container soft delete (14 days by default, `-SoftDeleteRetentionDays 0` to disable) cover an accidental delete of a backup or of the whole container. It costs nothing when nothing is deleted.

### 8. `-WhatIf` everywhere that changes something
Every change goes through `ShouldProcess`. Reads still run, so the plan reflects what already exists.

## Risks / Trade-offs

- **Role propagation delay.** A new assignment can take minutes to apply. The script says so, and the README notes that an immediate `403` usually means "wait".
- **Cool-tier 30-day minimum.** Deleting a backup within 30 days still bills 30 days. Acceptable for backups, and documented.
- **Not run against a live subscription in this change.** The scripts were parse-checked, run through PSScriptAnalyzer, and run end to end against a stub `az` that records calls. The `az` flags were checked against the Azure CLI reference. A first live run is a task in `tasks.md`.
