## MODIFIED Requirements

### Requirement: Vector payloads SHALL reflect authoritative metadata
Metadata that affects filtering, expiry, retention, access, review, or provenance SHALL converge from SQLite into the corresponding vector payload even when content and embedding values are unchanged. A long-running server SHALL do this without operator action and without creating embeddings.

#### Scenario: Access or lifecycle metadata changes
- **WHEN** a metadata-only operation changes a field used by vector filtering or ranking
- **THEN** the corresponding vector payload is refreshed or marked for a payload refresh

#### Scenario: A memory in use outlives its first expiry
- **WHEN** reading a memory extends its expiry or promotes it to a longer tier
- **AND** the expiry it was written with passes
- **THEN** semantic search and recall still return the memory

#### Scenario: Metadata changes again during a refresh
- **WHEN** a memory is read or edited while its payload is being refreshed
- **THEN** it remains marked and a later refresh sends the newer metadata
- **AND** the refresh does not alter the payload fields that identify the content its vector was made from

#### Scenario: The vector store is unavailable
- **WHEN** a payload refresh cannot reach the vector store
- **THEN** every marker is kept for a later run
- **AND** health reports the failure until a run succeeds

## ADDED Requirements

### Requirement: Vector drift markers SHALL mean vector drift
A memory SHALL be marked and counted as having an unsynchronized vector only when its vector is missing, was made from other content or by another embedding model, or could not be confirmed. Stale payload metadata alone SHALL be tracked separately.

#### Scenario: Memories are read
- **WHEN** memories with a current vector are returned by search or recall
- **THEN** the reported number of unsynchronized vectors does not change

#### Scenario: A refresh finds a missing or foreign vector
- **WHEN** a payload refresh finds no vector for a settled memory, or one made from other content
- **THEN** it leaves that point unchanged and marks the memory as having an unsynchronized vector

#### Scenario: Upgrade from a version that marked reads as drift
- **WHEN** a database from such a version is opened
- **THEN** memories whose vector proves current lose the drift marker without being embedded again
- **AND** memories with real drift keep it
