## Purpose

Defines what the backup-storage provisioning scripts in `scripts/azure/` create in Azure, how they grant access to it, and how they behave when run again.

## ADDED Requirements

### Requirement: The scripts SHALL create a private Cool-tier backup container
`New-BackupStorage.ps1` SHALL create, when missing, a resource group, a StorageV2 storage account on the Cool access tier, and a blob container with public access off. The account SHALL require HTTPS, SHALL require TLS 1.2 or later, and SHALL disallow anonymous blob access.

#### Scenario: Empty subscription
- **WHEN** the script runs in a subscription with no matching resources
- **THEN** it creates the resource group, the storage account (StorageV2, Cool, HTTPS only, minimum TLS 1.2, anonymous access disabled) and a private container

#### Scenario: Invalid names
- **WHEN** `-AccountName` is not 3-24 lowercase letters and digits, or `-ContainerName` is not a valid container name
- **THEN** the script stops with an error before changing anything

#### Scenario: Name taken elsewhere
- **WHEN** the account name is not in the resource group and is not available globally
- **THEN** the script stops with an error that says to pass a different `-AccountName`

### Requirement: Access SHALL be keyless by default
Unless `-EnableConnectionString` is given, the storage account SHALL have shared-key access disabled. Access SHALL be granted with the `Storage Blob Data Contributor` role scoped to the backup container only.

#### Scenario: Managed identity
- **WHEN** `-ManagedIdentityPrincipalId` is given one or more object IDs
- **THEN** each is assigned `Storage Blob Data Contributor` at the container's scope, as a service principal

#### Scenario: Developer access
- **WHEN** `-GrantCurrentUser` is given
- **THEN** the signed-in user, or service principal, is assigned the same role at the same scope

#### Scenario: Value that is not an object ID
- **WHEN** a `-ManagedIdentityPrincipalId` value is not a GUID
- **THEN** the script stops with an error before changing anything

#### Scenario: Nobody granted
- **WHEN** no identity is given and `-EnableConnectionString` is not set
- **THEN** the script warns that nothing will be able to use the container, and still creates it

### Requirement: The connection-string fallback SHALL be opt-in and SHALL stay off disk
With `-EnableConnectionString`, the account SHALL keep shared-key access enabled and the script SHALL return the account connection string in its result. The connection string SHALL NOT be written to `-OutputFile`.

#### Scenario: Fallback requested with an output file
- **WHEN** the script runs with `-EnableConnectionString -OutputFile out.json`
- **THEN** the returned object has `AuthMode` `connection-string` and a `ConnectionString`
- **AND** `out.json` has no `ConnectionString` field

### Requirement: A rerun SHALL converge without duplicating anything
Running the scripts again with the same arguments SHALL reuse the existing resource group, account and container, SHALL reapply the account's security settings, and SHALL NOT create a role assignment that already exists. The default account name SHALL be derived from the subscription ID and resource group, so a rerun without `-AccountName` finds the same account.

#### Scenario: Second run
- **WHEN** the script runs twice with the same arguments
- **THEN** the second run creates nothing, reports each resource as existing, and reports each role as already assigned

#### Scenario: Existing account with a different SKU
- **WHEN** the account exists with a SKU other than `-Sku`
- **THEN** the script leaves the SKU unchanged and warns

### Requirement: `-WhatIf` SHALL change nothing
Every change the scripts make SHALL go through `ShouldProcess`, so `-WhatIf` reports each planned change and makes none.

#### Scenario: What-if run
- **WHEN** `Setup-AzureBackup.ps1 -WhatIf` runs against an empty subscription
- **THEN** it prints a "What if" line for each resource and role assignment it would create
- **AND** no create, update or assignment command is sent to Azure
