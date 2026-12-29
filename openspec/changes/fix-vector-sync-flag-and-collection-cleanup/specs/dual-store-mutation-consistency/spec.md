# dual-store-mutation-consistency Specification

## Purpose

Defines how SQLite, its full-text projection, and Qdrant remain recoverably consistent across memory mutations, model migration, and reconciliation failures.

## Requirements

### Requirement: Collection deletion SHALL remove the vector-side collection for empty and forced deletes
Deleting a collection SHALL drop its Qdrant collection whether or not the collection holds memories: the non-empty-without-`force` case is refused, and every delete that proceeds (empty, or forced) removes both the SQLite collection row and the Qdrant collection. A Qdrant collection that is already missing SHALL be tolerated as a successful cleanup.

#### Scenario: Empty collection delete without force
- **WHEN** `collections delete` targets a collection with zero memories and no `force` flag
- **THEN** the SQLite collection row is removed
- **AND** the Qdrant collection is dropped (or a missing collection is treated as already dropped)
- **AND** namespace-wide search no longer fans out to it

#### Scenario: Vector-side cleanup fails for an empty collection
- **WHEN** the Qdrant collection delete fails with a non-not-found error during an empty collection delete
- **THEN** the delete fails visibly
- **AND** the SQLite collection row is preserved so the cleanup can be retried

### Requirement: Stale vector sync flags SHALL have an operator verification path
A product path SHALL re-check memories flagged `vector_synced = 0` against Qdrant and flip the flag — without re-embedding — for rows whose vector exists and matches the SQLite row's checksum and embedding stamp; rows without a confirming vector SHALL remain unsynced for a rebuild pass.

#### Scenario: Repair reconcile clears stale flags on a live database
- **WHEN** a live database has memories flagged `vector_synced = 0` whose vectors exist in Qdrant with matching checksum and embedding stamp
- **AND** an operator runs the repair tool with `mode: "reconcile"`
- **THEN** those rows' flags are flipped without calling the embedding provider
- **AND** rows whose vectors are missing or drifted are re-embedded from SQLite content in the same run
