# dual-store-mutation-consistency Specification

## Purpose

Defines how SQLite, its full-text projection, and Qdrant remain recoverably consistent across memory mutations, model migration, and reconciliation failures.

## Requirements

### Requirement: Collection deletion SHALL remove the vector-side collection for empty and forced deletes
Deleting a collection SHALL drop its Qdrant collection whether or not the collection holds memories: the non-empty-without-`force` case is refused, and every delete that proceeds (empty, or forced) removes both the SQLite collection row and the Qdrant collection. A Qdrant collection that is already missing SHALL be tolerated as a successful cleanup. The non-empty guard SHALL count every non-archived row in the collection — the exact set the delete removes — including expired and `deletion_pending` rows a live count excludes, so retention-eligible rows are never hard-deleted without `force`.

#### Scenario: Empty collection delete without force
- **WHEN** `collections delete` targets a collection with zero memories and no `force` flag
- **THEN** the SQLite collection row is removed
- **AND** the Qdrant collection is dropped (or a missing collection is treated as already dropped)
- **AND** namespace-wide search no longer fans out to it

#### Scenario: Collection holding only expired or deletion-pending rows
- **WHEN** `collections delete` without `force` targets a collection whose only rows are expired or `deletion_pending`
- **THEN** the delete is refused with a conflict naming the row count
- **AND** no rows or collection records are removed

#### Scenario: Rows appear during an unforced delete
- **WHEN** an unforced `collections delete` passes its emptiness check
- **AND** new rows land in the collection while the Qdrant collection delete is awaited
- **THEN** the delete is refused with a conflict
- **AND** the new rows survive (marked unsynced, since their vectors went away with the Qdrant collection)
- **AND** the SQLite collection row is preserved

#### Scenario: Vector-side cleanup fails for an empty collection
- **WHEN** the Qdrant collection delete fails with a non-not-found error during an empty collection delete
- **THEN** the delete fails visibly
- **AND** the SQLite collection row is preserved so the cleanup can be retried

### Requirement: Stale vector sync flags SHALL have an operator verification path
A product path SHALL re-check memories flagged `vector_synced = 0` against Qdrant and flip the flag — without re-embedding — for rows whose vector exists and matches the SQLite row's checksum and embedding stamp; rows without a confirming vector SHALL remain unsynced for a rebuild pass. The pass SHALL re-read each row after the Qdrant stamp read and confirm only rows whose checksum, embedding stamp and metadata are unchanged (a concurrent write keeps its own marker), and SHALL write the row's current metadata payload before flipping the flag so a payload that drifted without a marker is refreshed rather than hidden. The pass SHALL re-read each row again after the awaited payload write, and any surviving row that changed during that await SHALL have its unsynced marker restored: a concurrent successful vector write can mark the row synced while this pass's older payload overwrites newer Qdrant metadata, and without the restored marker no later pass would repair the stale payload.

#### Scenario: Repair reconcile clears stale flags on a live database
- **WHEN** a live database has memories flagged `vector_synced = 0` whose vectors exist in Qdrant with matching checksum and embedding stamp
- **AND** an operator runs the repair tool with `mode: "reconcile"`
- **THEN** those rows' flags are flipped without calling the embedding provider
- **AND** their current metadata payload is written to the vector point before the flag flips
- **AND** rows whose vectors are missing or drifted are re-embedded from SQLite content in the same run

#### Scenario: A row changes while the verification pass is reading Qdrant
- **WHEN** a row's checksum, embedding stamp, or metadata changes between the pass's snapshot and its post-read re-read
- **THEN** the flag is not flipped for that row
- **AND** the row keeps its unsynced marker for a later pass or the rebuild pass

#### Scenario: A concurrent vector write marks a changed row synced during the payload write
- **WHEN** a concurrent successful vector write commits during the awaited metadata-payload write and marks the row `vector_synced = 1`, so the pass's older payload can overwrite newer Qdrant metadata
- **THEN** the pass does not flip the flag from its stale snapshot
- **AND** the row's unsynced marker is restored so a later pass re-verifies the stamp and repairs the stale payload
