## Purpose

Defines whether operator actions that replace or rewrite stored data are offered to MCP and REST callers, so a deployment can keep them to the command line.

## ADDED Requirements

### Requirement: Operator actions SHALL be withheld from MCP and REST callers unless enabled
When `security.expose_admin_tools` is `false` or absent, the server SHALL NOT offer `repair` to MCP or REST callers, and SHALL refuse `action: "restore"` on `backup` from them. When the setting is `true`, `repair` and every `backup` action SHALL be available to them.

#### Scenario: Setting absent
- **WHEN** the server starts with no `security.expose_admin_tools` setting and an MCP client lists tools
- **THEN** `repair` is not in the list
- **AND** the listed `backup` tool offers `create` and `list` and does not offer `restore`

#### Scenario: Call to a withheld tool over MCP
- **WHEN** operator actions are withheld and an MCP client calls `repair`
- **THEN** the response is the same protocol error as for an unknown tool

#### Scenario: Backup restore refused
- **WHEN** operator actions are withheld and an MCP client calls `backup` with `action: "restore"`
- **THEN** the call fails with `INVALID_INPUT` and a message that this is an operator action on this server
- **AND** nothing is restored

#### Scenario: Call over REST
- **WHEN** operator actions are withheld and a caller posts to `/tool/repair`
- **THEN** the response is an `INVALID_INPUT` error

#### Scenario: Call over stdio
- **WHEN** operator actions are withheld and a stdio MCP client calls `backup` with `action: "restore"`
- **THEN** the call fails with `INVALID_INPUT`

#### Scenario: Setting enabled
- **WHEN** `security.expose_admin_tools` is `true`
- **THEN** `repair` is in the tool list and `backup` accepts `create`, `restore` and `list` from MCP and REST callers

### Requirement: Backup create and list SHALL stay available to MCP and REST callers
The server SHALL accept `action: "create"` and `action: "list"` on `backup` from MCP and REST callers whatever the value of `security.expose_admin_tools`.

#### Scenario: Session takes a backup with operator actions withheld
- **WHEN** operator actions are withheld and an MCP client calls `backup` with `action: "create"`
- **THEN** a backup is created and its path is returned

#### Scenario: Backup list with operator actions withheld
- **WHEN** operator actions are withheld and an MCP client calls `backup` with `action: "list"`
- **THEN** the result is the list of backups

#### Scenario: Backup create over REST
- **WHEN** operator actions are withheld and a caller posts `action: "create"` to `/tool/backup`
- **THEN** a backup is created

### Requirement: The command line SHALL keep every operator action
The command-line tool SHALL run backup create, backup restore and repair regardless of `security.expose_admin_tools`.

#### Scenario: Operator restores with operator actions withheld
- **WHEN** operator actions are withheld and the operator runs the CLI restore command with a valid backup
- **THEN** the restore proceeds

#### Scenario: Operator re-embeds with operator actions withheld
- **WHEN** operator actions are withheld and the operator runs the CLI repair command in re-embed mode
- **THEN** the re-embed runs

### Requirement: Scheduled backups SHALL NOT depend on the setting
Backups the server creates on its own schedule SHALL run whatever the value of `security.expose_admin_tools`.

#### Scenario: Scheduled backup with operator actions withheld
- **WHEN** operator actions are withheld and a scheduled backup is due
- **THEN** the backup is created
