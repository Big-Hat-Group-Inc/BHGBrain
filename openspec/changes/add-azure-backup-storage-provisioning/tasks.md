## 1. Shared module

- [x] 1.1 Add `scripts/azure/common/AzBackupStorage.psm1` with `Invoke-Az` (stdout and stderr kept apart, throws on failure), sign-in context, signed-in principal lookup, name validation, the deterministic default account name, container scope, and role-assignment lookup. Verify: the module parses and PSScriptAnalyzer reports no warnings other than `PSAvoidUsingWriteHost`, which the Foundry scripts share.

## 2. Scripts

- [x] 2.1 Add `Install-Prerequisites.ps1`: PowerShell 5.1+ check, Azure CLI check, `-Install` through winget or Homebrew, Linux instructions. Verify: it reports the found `az` version.
- [x] 2.2 Add `Connect-AzureSubscription.ps1`: reuse an existing sign-in, `az login` otherwise (`-TenantId`, `-UseDeviceCode`, `-Force`), select `-SubscriptionId`. Verify: an existing sign-in is reused without a prompt.
- [x] 2.3 Add `New-BackupStorage.ps1`: provider registration, resource group, StorageV2 Cool account (HTTPS only, TLS 1.2, no anonymous access, shared key off unless `-EnableConnectionString`), soft delete, private container through `container-rm`, container-scoped role assignments, result object, `-OutputFile` without the connection string. Every change goes through `ShouldProcess`. Verify: the scenarios in 3.x.
- [x] 2.4 Add `Setup-AzureBackup.ps1` running 2.1 to 2.3, granting the signed-in user when no other access is requested, and passing `-WhatIf` through. Verify: 3.1 and 3.2.

## 3. Verification against a stub `az`

The stub records every call and simulates resources appearing as they are created.

- [x] 3.1 `Setup-AzureBackup.ps1 -WhatIf` on an empty subscription prints a "What if" line per change and sends no create, update or assignment command. Verify: the stub's call log has no mutating calls.
- [x] 3.2 A real run with a managed identity and `-GrantCurrentUser` creates the group, account, soft delete, container, and one assignment per principal at container scope. Verify: the call log and the `-OutputFile` JSON.
- [x] 3.3 A second identical run creates nothing and reports both roles as already assigned. Verify: the only mutating calls are the settings `update`s.
- [x] 3.4 `-EnableConnectionString -SoftDeleteRetentionDays 0` creates the account with shared key on, disables soft delete, and returns a connection string. Verify: `AuthMode` is `connection-string`.
- [x] 3.5 An invalid account name, a container name with `--`, and a non-GUID principal each stop before any change. Verify: no mutating calls logged.
- [x] 3.6 Check every `az` flag used against the Azure CLI reference on Microsoft Learn (`storage account create/update`, `blob-service-properties update`, `container-rm create/show`, `role assignment create/list`). Verify: all flags exist with the values used.

## 4. Docs

- [x] 4.1 Add a "Backup storage" section to `scripts/azure/README.md`: what is created, the scripts, quick start, keyless access and the fallback, output fields, copying a backup by hand, Cool-tier costs, tear down. Nest the existing Foundry sections under their own heading. Verify: both sections render with their own subsections.

## 5. Live check

- [ ] 5.1 Run `Setup-AzureBackup.ps1` against a real subscription, upload a `.bhgb` with `az storage blob upload --auth-mode login`, download it, and restore it with `bhgbrain backup restore`. Verify: the restore reports the expected memory count. Needs an Azure sign-in, which the environment this change was built in does not have.
