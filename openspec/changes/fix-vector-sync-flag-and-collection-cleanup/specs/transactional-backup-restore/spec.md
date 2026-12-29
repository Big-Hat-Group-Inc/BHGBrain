# transactional-backup-restore Specification

## Purpose

Defines backup creation and restore as durable, bounded, validated recovery operations that preserve the prior database until replacement and vector reconciliation are known to be safe.

## Requirements

### Requirement: Post-restore vector state SHALL reconcile in both directions
The restored SQLite image SHALL be the source of truth: missing or stale vectors SHALL be rebuilt, and vector-only points SHALL be removed or reported as explicit retryable orphan work before semantic readiness is healthy.

#### Scenario: Restored backup predates vector points
- **WHEN** the vector store contains points absent from the restored SQLite image
- **THEN** those points are pruned or counted as unresolved orphans
- **AND** they cannot appear in recall as non-expiring payload fallbacks

### Requirement: Restore SHALL verify stale vector sync flags before reporting reconciled
When drift detection finds every restored row's checksum present in Qdrant (no drift) but the restored image still has memories flagged `vector_synced = 0` — whatever the vector-only surplus state, so a failed orphan prune never skips the check — restore SHALL re-check those rows against Qdrant before it MAY report `vector_reconciliation` as `reconciled` with `unsynced_vectors: 0`. Confirmed rows get their current metadata payload written and their flag flipped, without re-embedding; rows whose vectors remain unconfirmed SHALL be handed to the bounded background reconciliation and reported with the true unsynced count. A failure of the verification pass itself SHALL degrade the vector reconciliation report (status `degraded`, state `pending`) instead of failing the already-activated restore.

#### Scenario: Restored image carries stale unsynced flags with all vectors present
- **WHEN** drift detection reports no drift
- **AND** the restored SQLite image has memories with `vector_synced = 0` whose vectors exist in Qdrant with matching checksum and embedding stamp
- **THEN** restore flips those rows' flags without re-embedding
- **AND** reports `healthy / reconciled / unsynced_vectors: 0`, which is then consistent with `countUnsyncedVectors()`

#### Scenario: Restored image carries stale unsynced flags with a genuinely missing vector
- **WHEN** drift detection reports no drift
- **AND** some `vector_synced = 0` rows have no confirming vector in Qdrant
- **THEN** restore schedules the bounded background reconciliation for the remainder
- **AND** reports `degraded / reconciling` with `unsynced_vectors` equal to the rows still unsynced in SQLite — never zero

#### Scenario: No drift, an unpruned orphan surplus, and stale unsynced flags together
- **WHEN** drift detection reports no drift
- **AND** a vector-only surplus point failed to prune
- **AND** the restored image has memories flagged `vector_synced = 0`
- **THEN** restore still runs the stale-flag verification
- **AND** schedules the bounded background reconciliation when unsynced rows remain
- **AND** reports `degraded / reconciling` with a message naming both the unsynced set and the orphan work

#### Scenario: Stale-flag verification fails after activation
- **WHEN** the verification pass throws after the restore lock is released (e.g. a concurrent lifecycle operation)
- **THEN** restore still succeeds with the restored image active
- **AND** reports `degraded / pending` with the true unsynced count instead of failing the restore

### Requirement: Restore responses SHALL NOT under-report the unsynced vector set
The `unsynced_vectors` field of the restore result SHALL reflect the number of memories actually flagged unsynced in the restored SQLite image (`countUnsyncedVectors()`), not merely the subset whose drift was detected this pass.

#### Scenario: Drifted subset is smaller than the unsynced set
- **WHEN** drift detection marks `N` memories drifted
- **AND** the restored image already had `M > N` memories flagged unsynced
- **THEN** the restore result reports `unsynced_vectors: M`
