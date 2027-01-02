## Purpose

Defines when new text may replace an existing memory and which retention tier the memory has afterward, so that storing one memory cannot silently shorten the life of a more important one or overwrite it on a weak match.

## ADDED Requirements

### Requirement: A write SHALL NOT lower the tier of an existing memory
When new content is merged into an existing memory, the memory SHALL have the higher of its current tier and the tier of the new content, where `T0` is the highest and `T3` the lowest. Its expiry, review date and decay eligibility SHALL be those of the resulting tier. This SHALL hold whether or not an embedding was available.

#### Scenario: Operational note merges into a foundational memory
- **WHEN** content assigned `T2` is merged into a `T0` memory
- **THEN** the memory stays `T0` with no expiry
- **AND** its previous content is kept as a revision

#### Scenario: Foundational content merges into an operational memory
- **WHEN** content assigned `T0` is merged into a `T2` memory
- **THEN** the memory becomes `T0` with no expiry
- **AND** the audit log records the change from `T2` to `T0`

#### Scenario: Merge without an embedding
- **WHEN** the embedding provider is unavailable and content assigned `T3` is merged into a `T1` memory
- **THEN** the memory stays `T1`

#### Scenario: Lower tier requested on a merge
- **WHEN** a caller passes `retention_tier: "T3"` and the content is merged into a `T1` memory
- **THEN** the memory stays `T1`
- **AND** the result reports `retention_tier` as `T1`

### Requirement: A correction SHALL keep at least the tier of the memory it replaces
When new content invalidates and replaces an existing memory, the replacement SHALL have the higher of the replaced memory's tier and the tier of the new content.

#### Scenario: Correction of a permanent fact
- **WHEN** content assigned `T2` invalidates and replaces a `T0` memory
- **THEN** the replacement memory is `T0`

### Requirement: Replacing a memory SHALL need the stricter similarity threshold
New content SHALL replace the content of an existing memory, or delete it as a correction, only when their similarity meets the higher of the update thresholds of the new content's tier and of the existing memory's tier. Any allowance for corroborating neighbors SHALL be measured from that higher threshold. Otherwise the new content SHALL be stored as a separate memory and the existing one SHALL NOT change.

#### Scenario: Weak match against a foundational memory
- **WHEN** content assigned `T2` has similarity 0.93 to a `T0` memory and no other close neighbor, with default settings
- **THEN** the content is added as a new memory
- **AND** the `T0` memory is unchanged

#### Scenario: Corroborated weak match
- **WHEN** content assigned `T2` has similarity 0.895 to two `T0` memories, with default settings
- **THEN** the content is added as a new memory
- **AND** both `T0` memories are unchanged

#### Scenario: Weak correction
- **WHEN** content worded as a correction and assigned `T2` has similarity 0.93 to a `T1` memory and no other close neighbor, with default settings
- **THEN** the content is added as a new memory
- **AND** the `T1` memory is not deleted

#### Scenario: Two operational memories
- **WHEN** content assigned `T2` has similarity 0.93 to a `T2` memory, with default settings
- **THEN** it is merged into that memory as before

### Requirement: A requested tier SHALL be honored when the content is already stored
When a `remember` caller supplies `retention_tier` and the content matches a stored memory closely enough that nothing is written, the stored memory SHALL be raised to the requested tier if that tier is higher, without changing its content or embedding. A lower requested tier SHALL NOT be applied. The change SHALL be audited with the prior tier, the new tier and the client.

#### Scenario: Same text stored again with a higher tier
- **WHEN** a caller stores text identical to a `T2` memory with `retention_tier: "T0"`
- **THEN** the operation is `NOOP`
- **AND** the memory is `T0` with no expiry
- **AND** the audit log has a promotion entry with `T2`, `T0` and the client

#### Scenario: Same text stored again with a lower tier
- **WHEN** a caller stores text identical to a `T1` memory with `retention_tier: "T3"`
- **THEN** the memory stays `T1`
- **AND** the result reports `retention_tier` as `T1`

#### Scenario: Same file imported again
- **WHEN** an import supplies its parser's default tier for content already stored in a lower tier
- **THEN** the stored memory's tier does not change

### Requirement: Storing expired content again SHALL renew it
When content matches a stored memory exactly and that memory has expired but has not been removed, the memory SHALL get a new expiry for the lifetime of its resulting tier.

#### Scenario: Text stored again the day after it expired
- **WHEN** a caller stores text identical to a `T2` memory that expired yesterday and is still stored
- **THEN** the memory expires one `T2` lifetime from now and is returned by reads
- **AND** cleanup does not remove it that night

#### Scenario: Text stored again before it expires
- **WHEN** a caller stores text identical to a memory that has not expired, without requesting a tier
- **THEN** its expiry does not change

### Requirement: Tier and history SHALL reflect the memory at commit
The resulting tier, the decision to keep a revision, and the audit entry SHALL be based on the stored memory as it is when the write commits. Vector metadata that no longer matches SHALL be marked for refresh.

#### Scenario: Memory made permanent while a merge is in progress
- **WHEN** a `T2` memory is raised to `T0` after a merge has started and before it commits
- **THEN** the memory is `T0` after the merge
- **AND** the text it had before the merge is kept as a revision
- **AND** its vector metadata is refreshed to match

#### Scenario: Memory demoted while a merge is in progress
- **WHEN** a `T1` memory is set to `T3` after a merge with content assigned `T2` has started and before it commits
- **THEN** the memory is `T2` after the merge

#### Scenario: Command line writes at the same moment
- **WHEN** another process commits a change to the same database while a merge is about to commit
- **THEN** the merge waits for the configured busy timeout and uses the other process's result

### Requirement: Tier changes SHALL be visible
Every `remember` result SHALL include the retention tier of the memory it identifies, as stored after the operation. The command-line audit listing SHALL show the prior tier and new tier of entries that record them, and SHALL offer complete entries as JSON.

#### Scenario: Result of any operation
- **WHEN** `remember` returns a result with operation `ADD`, `UPDATE`, `DELETE` or `NOOP`
- **THEN** the result's `retention_tier` equals the stored tier of the memory with the result's `id`

#### Scenario: Operator lists the audit log
- **WHEN** an operator runs `bhgbrain audit` after a memory was promoted from `T2` to `T1`
- **THEN** the line for that entry shows both tiers
