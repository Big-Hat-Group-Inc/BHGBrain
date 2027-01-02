## Purpose

Defines how an agent or operator sets the retention tier of a stored memory, how that decision holds against the automatic lifecycle and write rules, and how it is shown, recorded and undone.

## ADDED Requirements

### Requirement: Callers SHALL be able to set the tier of a stored memory
The server SHALL offer MCP and REST callers a `tier` tool whose `set` action places a memory, identified by id, in the named tier `T0`, `T1`, `T2` or `T3`, higher or lower than its current one. The call SHALL require a non-empty reason. The memory's expiry, review date and decay eligibility SHALL be those of the new tier, counted from the time of the call. Content, embedding, tags, pin state, read count and last-updated time SHALL NOT change.

#### Scenario: Promote to permanent
- **WHEN** an agent sets a `T2` memory to `T0` with a reason
- **THEN** the memory is `T0` with no expiry and is not eligible for decay
- **AND** the result reports `prior_tier` `T2`, `retention_tier` `T0`, `direction` `promote` and `tier_held` `true`

#### Scenario: Demote to transient
- **WHEN** an agent sets a `T1` memory to `T3` with a reason
- **THEN** the memory is `T3`, expires one `T3` lifetime after the call, and has no review date
- **AND** the result reports `direction` `demote`

#### Scenario: Demotion lowers an old memory in results
- **WHEN** a memory last updated 30 days ago is demoted from `T1` to `T3` with default ranking settings
- **THEN** its score for the same query is lower than before the demotion

#### Scenario: Repeated call
- **WHEN** the same `set` call is made twice
- **THEN** the memory is in the named tier after both calls
- **AND** the second result reports `direction` `unchanged`

#### Scenario: Expired memory not yet removed
- **WHEN** `set` names a memory that has expired and has not been cleaned up
- **THEN** the call succeeds and the memory is returned by reads again

#### Scenario: Demoting a pinned memory
- **WHEN** a pinned memory is set to `T2` or `T3`
- **THEN** the call succeeds
- **AND** the result carries a warning that the pin does not keep the memory from expiring

#### Scenario: Missing reason or unknown tier
- **WHEN** `set` is called without a reason, or with a tier other than `T0` to `T3`
- **THEN** the call fails with `INVALID_INPUT` and the memory does not change

#### Scenario: Archived or deleted memory
- **WHEN** `set` names an id that is archived, deleted or unknown
- **THEN** the call fails with `NOT_FOUND`

### Requirement: A tier that was set SHALL hold until it is set again or released
A memory whose tier was set SHALL be held in that tier. Reads and writes SHALL NOT change the tier of a held memory. Reads SHALL be counted, and reads through `recall` and `search` SHALL extend its expiry under the sliding-window setting, as for other memories.

#### Scenario: Demoted memory with many reads
- **WHEN** a memory with 20 reads is set to `T2` and is then returned by `recall`
- **THEN** it stays `T2`
- **AND** its read count is 21 and its expiry is one `T2` lifetime from the read

#### Scenario: Memory without an override
- **WHEN** a `T2` memory whose tier was never set reaches the promotion threshold
- **THEN** it is promoted to `T1` as before

#### Scenario: Tier named when storing
- **WHEN** a caller stores a new memory with `retention_tier: "T2"` and it reaches the promotion threshold
- **THEN** it is promoted to `T1`, because naming a tier on `remember` does not hold it

#### Scenario: Tier changed by something that does not know about holds
- **WHEN** a memory was held in `T3` and an older version of the server has since promoted it to `T2`
- **THEN** the memory is treated as not held

### Requirement: Automatic writes SHALL NOT replace or delete a held memory
New content SHALL NOT be merged into a held memory and SHALL NOT delete one as a correction. Such content SHALL be evaluated against the other memories and stored as a separate memory if none qualifies. If a held memory would otherwise have been replaced or deleted, the result SHALL name it. This SHALL apply to every caller of the write pipeline and with or without an embedding.

#### Scenario: Similar note and a promoted memory
- **WHEN** content similar enough to merge is stored and the closest memory is held in `T0`
- **THEN** the held memory's content, tier and hold do not change
- **AND** the content is stored as a new memory
- **AND** the result has the held memory's id in `similar_held_id`

#### Scenario: New status and a demoted memory
- **WHEN** content assigned `T2` is stored and the closest memory, in the merge range, is held in `T3`
- **THEN** the held memory stays `T3` and held
- **AND** the new memory is `T2` and not held

#### Scenario: Next note on the same subject
- **WHEN** a second similar note is stored after the one above, within the merge range of both memories
- **THEN** it is merged into the memory that is not held

#### Scenario: Correction of a held memory
- **WHEN** content worded as a correction closely matches a held memory and no other
- **THEN** the held memory is not deleted
- **AND** the correction is stored as a new memory, even if the texts are nearly identical
- **AND** the result names the held memory

#### Scenario: Same text with a requested tier
- **WHEN** a caller stores text identical to a memory held in `T3` with `retention_tier: "T0"`
- **THEN** the operation is `NOOP` and the memory stays `T3` and held
- **AND** the result reports `retention_tier` `T3` and `tier_held` `true`

#### Scenario: Override set while a merge is in progress
- **WHEN** a memory is set to `T3` after a merge has begun to replace its content and before that merge commits
- **THEN** the memory is `T3` and held after the merge
- **AND** the text it had before the merge is kept as a revision

### Requirement: Callers SHALL be able to release an override
The `release` action SHALL remove the hold and SHALL leave the memory in its current tier. The automatic rules SHALL apply again from the next read or write.

#### Scenario: Release after a demotion
- **WHEN** a held `T2` memory with 20 reads is released and then returned by `recall`
- **THEN** the release leaves it `T2`
- **AND** the read promotes it to `T1`

#### Scenario: Release without a hold
- **WHEN** `release` names a memory that is not held
- **THEN** the call succeeds, the memory does not change and no audit entry is written

### Requirement: Distillation SHALL NOT consume held memories
Scheduled distillation SHALL NOT use a held memory as a source, SHALL NOT archive one, and SHALL NOT archive its sources on the strength of a match with one.

#### Scenario: Held memory in a qualifying cluster
- **WHEN** distillation runs over a group of similar episodic memories, one of which is held
- **THEN** the held memory is left active and unchanged
- **AND** the others are distilled only if enough remain to form a cluster

#### Scenario: Override set during a run
- **WHEN** a memory is held after distillation has selected it and before its sources are archived
- **THEN** it is not archived

#### Scenario: Distilled text resembles a held memory
- **WHEN** the distilled text is in the merge range of a held memory
- **THEN** the held memory does not change and the distilled text is stored separately

### Requirement: Cleanup SHALL treat a held memory by its tier
Cleanup SHALL apply the same expiry, archive-before-delete and tier rules to held memories as to others.

#### Scenario: Demoted memory expires
- **WHEN** a memory held in `T3` passes its expiry
- **THEN** cleanup archives its summary and deletes it

#### Scenario: Demoted foundational memory before its expiry
- **WHEN** cleanup runs the day after a `T0` memory was set to `T3`
- **THEN** the memory is not deleted

### Requirement: Overrides SHALL be visible to agents
Every memory returned by `recall` and `search`, linked neighbors included, and every member listed by `consolidate` SHALL show whether it is held. Reading one memory by its resource address SHALL show when the tier was set, the tier before the first hold, the reason, and the origin when the caller gave one.

#### Scenario: Held memory in recall results
- **WHEN** `recall` with `follow_links` returns a held memory, a linked memory that is held, and one that is not held
- **THEN** the first two have `tier_held` `true` and the third does not

#### Scenario: Inspect an override
- **WHEN** a client reads `memory://{id}` for a memory set from `T1` to `T3`
- **THEN** the response includes the time, the previous tier `T1`, the reason and any origin given

#### Scenario: Choosing a consolidation target
- **WHEN** `consolidate` lists a cluster that contains a held memory
- **THEN** each member shows its tier and whether it is held

### Requirement: Overrides SHALL be audited
Each `set`, and each `release` of a held memory, SHALL write an audit entry with the memory id, prior tier, new tier, client, time and reason, in the same transaction as the change. Operations SHALL be `PROMOTE`, `DEMOTE`, `HOLD` when the tier did not change, and `RELEASE`.

#### Scenario: Demotion in the audit log
- **WHEN** an agent sets a `T1` memory to `T3` and an operator runs `bhgbrain audit`
- **THEN** there is a `DEMOTE` entry showing `T1`, `T3`, the client and the reason

#### Scenario: Audit entry cannot be written
- **WHEN** writing the audit entry fails
- **THEN** the call fails and the memory keeps its previous tier and hold

### Requirement: Overrides SHALL reach the vector store and survive recovery
An override SHALL succeed when the vector store is unavailable, and the vector metadata SHALL be refreshed to match once it is available. Backup, restore and recovery from the vector store SHALL keep holds. After a restore, the vector metadata of every active memory SHALL be brought in line with the restored data without creating embeddings.

#### Scenario: Vector store unavailable
- **WHEN** a memory is set to `T0` while the vector store is down
- **THEN** the call succeeds and the memory is `T0`
- **AND** its vector metadata shows no expiry after the vector store returns and the refresh runs

#### Scenario: Demotion undone by a restore
- **WHEN** a `T0` memory is set to `T3` after a backup and that backup is then restored
- **THEN** the memory is `T0`
- **AND** semantic recall still returns it after the date on which the `T3` lifetime would have ended

#### Scenario: Restore keeps a hold
- **WHEN** a backup that contains a held memory is restored
- **THEN** the memory is held in the same tier with the same reason

#### Scenario: Backup from before this feature
- **WHEN** a backup made by a version without overrides is restored
- **THEN** the restore succeeds and no memory is held

### Requirement: The command line SHALL use the same override behavior
`bhgbrain tier set` and `bhgbrain tier release` SHALL have the same effect on the memory, the audit log and the vector metadata as the `tier` tool. `bhgbrain tier show` SHALL show the override.

#### Scenario: Operator sets a tier
- **WHEN** an operator runs `bhgbrain tier set <id> T2` on a memory with 20 reads while the server runs, and the memory is then returned by `recall`
- **THEN** it stays `T2`
- **AND** the audit log has an entry for the change

#### Scenario: Invalid tier on the command line
- **WHEN** an operator runs `bhgbrain tier set <id> T9`
- **THEN** the command reports the valid tiers, exits with an error and changes nothing

### Requirement: The server SHALL tell models when to override
The `tier` tool description SHALL state that the tool overrides automatic retention, that `T0` is for memories the user wants kept permanently, that a demoted memory is deleted once its lifetime passes without a `recall` or `search` hit, and that a released memory may be promoted again. The server instructions SHALL name the tool and say when to use it. The `remember` description SHALL say what `similar_held_id` means.

#### Scenario: Client connects
- **WHEN** a client reads the server instructions and lists tools
- **THEN** the instructions name `tier`
- **AND** the `tier` description covers permanence, eventual deletion and release
