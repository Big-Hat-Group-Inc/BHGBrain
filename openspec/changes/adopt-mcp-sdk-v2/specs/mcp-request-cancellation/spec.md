## Purpose

Defines what a long-running tool call does when its client disconnects or cancels, and when it reports progress, so that abandoned work stops and a waiting client can tell a slow call from a stalled one.

## ADDED Requirements

### Requirement: A disconnected or cancelled long-running call SHALL stop at its next safe point
When the client of an in-flight `import`, `repair` (either mode), `consolidate` or `backup` create call disconnects or cancels the request, the server SHALL stop the work at the next point where stored data is consistent. It SHALL NOT stop between the two halves of a write that spans both stores. Work already committed SHALL remain committed.

#### Scenario: Client disconnects during a large import
- **WHEN** a client starts an `import` of many memories over HTTP and closes the connection partway
- **THEN** the server stops importing after the batch it is working on
- **AND** every memory imported before the stop is readable and searchable

#### Scenario: Client disconnects during a re-embed
- **WHEN** a client starts `repair` in re-embed mode and closes the connection partway
- **THEN** the server stops after the current batch
- **AND** a later `repair` in re-embed mode completes the rest

#### Scenario: Client disconnects during a recovery from the vector store
- **WHEN** a client starts `repair` in its default mode and closes the connection partway
- **THEN** the server stops after the page it is working on
- **AND** every memory recovered before the stop is present

#### Scenario: Restore is past the point of no return
- **WHEN** a client disconnects during a `backup` restore after activation has started
- **THEN** the restore completes

#### Scenario: Short tools
- **WHEN** a client disconnects during a `recall`
- **THEN** the call may run to completion, and its result is discarded

### Requirement: A stopped call SHALL be recorded
The server SHALL log each call stopped by a disconnect or cancellation, with the tool name, how long it ran and how much work it completed.

#### Scenario: Operator reviews an interrupted import
- **WHEN** an `import` is stopped by a disconnect
- **THEN** a log event names the tool and the number of memories imported before the stop

### Requirement: Long-running tools SHALL report progress when asked
When a request for `import` or `repair` carries a progress token, the server SHALL send progress notifications on that request's response as work completes, with a value that only increases. When the request carries no progress token, the server SHALL send none.

#### Scenario: Import with a progress token
- **WHEN** a client calls `import` with a progress token
- **THEN** the client receives progress notifications before the final result
- **AND** each notification's progress value is greater than the one before

#### Scenario: Recovery whose total is not known
- **WHEN** a client calls `repair` in its default mode with a progress token
- **THEN** the client receives progress notifications that carry a count completed and no total

#### Scenario: Call without a progress token
- **WHEN** a client calls `import` without a progress token
- **THEN** the client receives only the final result
