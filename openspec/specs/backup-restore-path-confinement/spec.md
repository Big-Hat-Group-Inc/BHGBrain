# backup-restore-path-confinement Specification

## Purpose

Defines which backup files a restore may read, so that an MCP or REST caller can only restore from the server's own backups directory while the operator's command line keeps full access.

## Requirements

### Requirement: An MCP or REST caller SHALL restore only from the backups directory
When `backup` with `action: "restore"` is called over MCP or REST, the server SHALL accept the `path` only if it resolves, after following `..` segments and symbolic links, to a regular file inside the server's backups directory. Otherwise it SHALL refuse the call with `INVALID_INPUT` and SHALL NOT open the file.

#### Scenario: File name from the backup list
- **WHEN** a caller restores using a bare file name that exists in the backups directory
- **THEN** the restore proceeds

#### Scenario: Full path returned by backup create
- **WHEN** a caller restores using the full path that `backup create` returned
- **THEN** the restore proceeds

#### Scenario: Path outside the backups directory
- **WHEN** a caller restores using a path in another directory
- **THEN** the call fails with `INVALID_INPUT`
- **AND** the stores are unchanged

#### Scenario: Traversal out of the backups directory
- **WHEN** a caller restores using a path that starts inside the backups directory and uses `..` to leave it
- **THEN** the call fails with `INVALID_INPUT`

#### Scenario: Link that points outside
- **WHEN** the backups directory contains a symbolic link to a file elsewhere and a caller restores using the link's name
- **THEN** the call fails with `INVALID_INPUT`

#### Scenario: File name that begins with two dots
- **WHEN** the backups directory contains a backup whose file name begins with `..` and a caller restores using that name
- **THEN** the restore proceeds

#### Scenario: Not a regular file
- **WHEN** a caller restores using the name of a directory inside the backups directory
- **THEN** the call fails with `INVALID_INPUT` and nothing is read

### Requirement: A refused path SHALL NOT reveal whether it exists
The refusal for a path outside the backups directory SHALL be identical whether or not a file exists at that path.

#### Scenario: Existing and missing outside paths
- **WHEN** a caller restores using an outside path that exists, and then an outside path that does not
- **THEN** both calls fail with the same error code and the same message

#### Scenario: Missing file inside the backups directory
- **WHEN** a caller restores using a file name that is not in the backups directory
- **THEN** the call fails with `INVALID_INPUT` and a message that the backup file was not found

### Requirement: The operator CLI SHALL restore from any path
The `backup restore` command of the command-line tool SHALL accept a backup file at any path the process can read, and SHALL report failures the way it does today.

#### Scenario: Restore from a file copied from elsewhere
- **WHEN** the operator runs the CLI restore command with a valid backup file outside the backups directory
- **THEN** the restore proceeds

#### Scenario: CLI restore of a missing file
- **WHEN** the operator runs the CLI restore command with a path that does not exist
- **THEN** the command prints the error and exits with a failure code, without an unhandled exception

### Requirement: A caller SHALL NOT be able to claim the CLI's access
Which kind of caller a tool call comes from SHALL be decided by the server's own transport code. Nothing in a tool's input SHALL change it, and a call whose origin is not stated SHALL be treated as an MCP call.

#### Scenario: Tool input tries to widen access
- **WHEN** an MCP or REST caller adds any extra field to the `backup` tool input
- **THEN** the call is refused by input validation and no restore runs

#### Scenario: Call with no stated origin
- **WHEN** a restore with an outside path reaches the tool handler with no caller stated
- **THEN** the call fails with `INVALID_INPUT`
