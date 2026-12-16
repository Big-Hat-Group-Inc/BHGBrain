## Why

BHGBrain backups (`.bhgb` files written by `BackupService`) live only in `<data_dir>/backups/` on the same disk as the database they protect. A lost disk or VM loses the backups with it. There is no Azure Blob Storage integration and no script to create a place to put them.

The work was first done in commit `0ef2dc4` (2026-09-18), which never reached a branch on GitHub and cannot be recovered. This change redoes it.

## What Changes

- New PowerShell scripts in `scripts/azure/` that provision an off-box home for backups:
  - `Setup-AzureBackup.ps1`: runs the three scripts below in order.
  - `Install-Prerequisites.ps1`: checks PowerShell and the Azure CLI, and with `-Install` installs the CLI on Windows (winget) or macOS (Homebrew).
  - `Connect-AzureSubscription.ps1`: `az login` when needed, then selects the subscription.
  - `New-BackupStorage.ps1`: resource group, Cool-tier StorageV2 account, blob and container soft delete, a private container, and `Storage Blob Data Contributor` on that container for the given managed identities and, optionally, the signed-in user.
  - `common/AzBackupStorage.psm1`: shared helpers.
- Access is keyless by default: shared-key access is disabled on the account, and code reaches it with Entra ID (`DefaultAzureCredential`). `-EnableConnectionString` is an opt-in fallback for runtimes without Entra ID. No Key Vault.
- `scripts/azure/README.md` documents both script sets (Foundry and backup storage).

No change to BHGBrain's code, configuration schema, or MCP surface. BHGBrain does not read anything these scripts produce yet.

## Capabilities

### New Capabilities
- `azure-backup-storage-provisioning`: what the backup-storage scripts create, how they grant access, and how they behave on rerun and under `-WhatIf`.

### Modified Capabilities

## Impact

- Affected files: `scripts/azure/*.ps1`, `scripts/azure/common/AzBackupStorage.psm1`, `scripts/azure/README.md`. No `src/` changes, so no version bump.
- Root `README.md` and its four translations are unchanged. They already link to `scripts/azure/README.md`. A user-facing description belongs with the follow-up change that makes BHGBrain upload backups.
- Azure cost: a Cool-tier account costs little when empty. Cool bills each blob for at least 30 days.
- Out of scope, for a follow-up change: uploading and downloading backups in `BackupService` (`@azure/identity`, `@azure/storage-blob`), a lifecycle policy for old backups, and Qdrant snapshot sync.
- Relationship to Azure-native work (`AzureNativeSpec.md`, BIG-1276 to BIG-1283): on the SQLite + Qdrant backend this account is where `.bhgb` files go. On the Azure SQL backend it may also hold logical exports, depending on open question 1 in section 15 of that spec.
- Tracking: Linear BIG-302.
