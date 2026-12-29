## Why

Two consistency bugs found while verifying BIG-928 on `bhgbrain-vm` (2026-11-11; Linear BIG-929). Neither loses data; both leave the system reporting or holding state that does not match reality.

1. **Stale `vector_synced = 0` flags can never be cleared by the product.** All 24 memories on the VM were flagged `vector_synced = 0` while every one of them had its 1536-d vector present in Qdrant and was retrievable via `recall`. No product path could fix this:
   - `backup restore` hit its no-drift path (`backup_restore_vector_no_drift`) and returned `unsynced_vectors: 0, state: reconciled` while the restored SQLite image still carried the stale flags — the response contradicted the store's real state, and health went straight back to "24 unsynced".
   - `repair` with `mode: "re-embed"` selects only rows stamped with a *different* embedding identity; it reported `would_re_embed: 0`.
   - No other tool runs `reconcileVectorsFromSqlite`.
   The VM was repaired with a one-off SQL update (approved by Kevin). The root cause of how the flags got stale is still unknown.

2. **`collections delete` without `force` leaves the Qdrant collection behind.** `handleCollections` `delete` only calls `deleteCollectionData` (which drops the Qdrant collection) when `force` is set. Deleting an *empty* collection without `force` removes the SQLite row but leaves an empty Qdrant collection that namespace-wide `search` keeps fanning out to. Four empty probe collections from BIG-928 verification are still on the VM.

## What Changes

- **New product path that verifies stale flags.** `StorageManager.reconcileVectorSyncFlags` pages `vector_synced = 0` rows, checks each one's vector in Qdrant via `getVectorStamps`, and flips the flag — without re-embedding — when the point exists and its checksum/embedding stamp match the SQLite row. Rows whose vector is missing or drifted are left unsynced for a re-embed pass. Exposed as a new `repair` mode `reconcile` (CLI `--reconcile`): verify-and-flip first, then a bounded `reconcileVectorsFromSqlite` pass rebuilds whatever is genuinely missing.
- **Restore's no-drift path re-checks unsynced rows before claiming `reconciled`.** When drift detection finds no drift but the restored image still has unsynced rows, restore runs the flag-verification pass inline; it only reports `unsynced_vectors: 0, state: reconciled` when `countUnsyncedVectors()` is actually zero, and otherwise schedules the bounded background reconciliation with the true count. Restore's drifted paths report `countUnsyncedVectors()` (the real unsynced set) instead of only the drifted subset.
- **`collections delete` always drops the Qdrant collection.** `handleCollections` `delete` calls `deleteCollectionData` for empty collections too; `QdrantStore.deleteCollection` already tolerates a missing collection (404), so the empty-collection path is safe and idempotent.
- **Docs and tests.** README (all five languages) documents the new repair mode and the restore/collection-delete behavior; regression tests cover each fix.

Non-goals: removing the four leftover probe collections from the VM (explicitly descoped — requires live-server access, tracked as a manual follow-up in the issue); changing how `vector_synced` flags are written on the write path; re-embedding as part of flag verification (verification never makes embeddings).

## Capabilities

### New Capabilities

### Modified Capabilities

- `transactional-backup-restore`: restore's vector-reconciliation report must reflect the restored image's actual unsynced set, and the no-drift path must reconcile stale `vector_synced` flags against Qdrant before reporting `reconciled`.
- `dual-store-mutation-consistency`: collection deletion removes the vector-side collection for empty collections as well as forced ones, and stale `vector_synced` flags have an operator-invoked verification path that flips confirmed flags without re-embedding.

## Impact

- Affected code: `src/storage/index.ts` (new `reconcileVectorSyncFlags`, signal support in `reconcileVectorsFromSqlite`), `src/backup/index.ts` (`restoreVectorStateAfterActivation`), `src/tools/index.ts` (`handleCollections` delete, `handleRepair` + `handleRepairReconcile`), `src/tools/schemas.ts` (repair mode enum/description/output schema), `src/cli/index.ts` (`--reconcile`).
- Affected tests: `src/storage/index.test.ts`, `src/backup/index.test.ts`, `src/tools/index.test.ts`, `src/tools/schemas.test.ts`, `src/cli/index.test.ts`.
- Behaviour: `backup restore` responses and health stop contradicting the store's real unsynced state; deleting an empty collection no longer orphans a Qdrant collection; operators get `repair --reconcile` to clear stale flags on a live database.
- Docs: `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md`, `AGENTS.md`; patch version bump via `npm version patch`.
- Tracking: Linear BIG-929.
