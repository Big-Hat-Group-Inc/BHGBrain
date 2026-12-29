# Design: fix-vector-sync-flag-and-collection-cleanup (BIG-929)

## Decision 1: flag verification is a separate, embed-free pass

`reconcileVectorSyncFlags` (new, `StorageManager`) reads `listMemoriesNeedingVectorSync` in
bounded pages, groups each page by `(namespace, collection)`, and calls the existing
`QdrantStore.getVectorStamps` (the same primitive `refreshStalePayloads` uses). A row whose
stamp confirms the vector belongs — `vectorBelongsTo`, i.e. checksum and embedding stamp
match the SQLite row — gets `markVectorSync(id, true)` with **no embedding call and no
upsert**; re-embedding a confirmed vector would waste provider quota and overwrite a valid
vector. Rows that are absent or drifted keep `vector_synced = 0` and are reported as
remaining, so a re-embed pass can rebuild them.

- `getVectorStamps` is feature-detected (mirroring `refreshVectorPayload`'s `updatePayload`
  handling) so legacy/test doubles that lack it degrade to "nothing confirmed" instead of
  throwing.
- A per-group stamp-read failure counts the group's rows as `failed` and leaves them
  unsynced (retryable), matching the isolation style of `refreshStalePayloads`; it never
  aborts the whole pass.
- The pass is bounded (`batchSize`, `timeoutMs`, `maxBatches`), resumable (re-queries the
  unsynced set each call, cursor by `created_at|id`), checks `signal` only between batches
  (after `flushIfDirty()`), and accepts a `lifecycleToken` so it can run under the restore
  lifecycle lock if a future caller needs that.

`reconcileVectorsFromSqlite` is left semantically intact (it *rebuilds* vectors); it gains
only an optional `signal` checked between batches so the new repair mode is cancellable at
the same safe points as `reembedMismatchedVectors`.

## Decision 2: restore's no-drift path verifies flags inline, then reports the truth

`restoreVectorStateAfterActivation` currently returns `healthy / reconciled /
unsynced_vectors: 0` whenever drift detection found no checksum drift — even when the
restored image still carries stale `vector_synced = 0` rows (the exact VM incident: the
response said "reconciled" and health immediately re-degraded to "24 unsynced").

New flow for `driftedCount === 0 && surplusRemaining === 0`:

1. Read `countUnsyncedVectors()`. If zero, behave exactly as before (clear persisted drift
   cause, log `backup_restore_vector_no_drift`, report `reconciled`).
2. Otherwise run `reconcileVectorSyncFlags` inline (Qdrant reads only, bounded — the same
   order of cost as the drift detection that just ran). Rows confirmed in Qdrant flip
   without re-embedding; this converges the common stale-flag case synchronously.
3. Re-read `countUnsyncedVectors()`. If zero now, report `healthy / reconciled /
   unsynced_vectors: 0` — now true because the flags were flipped — and log
   `backup_restore_vector_stale_flags` with the confirmed count.
4. If rows remain (their vectors are genuinely missing despite the checksum pass, e.g. an
   embedding-stamp mismatch the drift projection does not compare), schedule the existing
   bounded background reconciliation and return `degraded / reconciling` with the true
   count and a message naming stale flags as the cause.

The drifted branches (`partial-drift`, `full-rebuild`, `inspection-failed`) report
`countUnsyncedVectors()` instead of `outcome.driftedCount`: background reconciliation
re-embeds the whole unsynced set, so the drifted subset alone under-reports the real
backlog. This keeps the invariant **the restore response never reports
`unsynced_vectors: 0` while SQLite still has unsynced rows**.

## Decision 3: repair mode `reconcile` composes the two passes

New `repair` mode `reconcile` (CLI `bhgbrain repair --reconcile`) is the operator path for
a *live* database with stale flags — the VM scenario, which previously required a hand-run
SQL update:

1. `reconcileVectorSyncFlags` (verify-and-flip, bounded, signal-aware).
2. `reconcileVectorsFromSqlite` (bounded like the background pass: 60 s / 500 batches) for
   whatever is still missing afterwards, with a progress callback over the initial unsynced
   count.

`dry_run: true` reports `unsynced_vectors` without writing. The handler returns
`{ mode, dry_run, verified, re_embedded, failed, remaining, bound_reached }` where
`verified` counts flags flipped without re-embedding. The mode is classified `reversible`
in `TOOL_ACTION_CLASSIFICATION` (it rewrites only rebuildable vector state and sync flags
from unchanged SQLite content — the same rationale as `re-embed`).

## Decision 4: `collections delete` always drops the Qdrant collection

`handleCollections` `delete` gates `deleteCollectionData` behind `force`; for an empty
collection without `force` the SQLite row was deleted while the (empty) Qdrant collection
survived and namespace-wide search kept fanning out to it. The fix removes the gate:
after the non-empty-without-force conflict check, `deleteCollectionData` runs for every
delete. It already tolerates a missing Qdrant collection (`isNotFoundError` → no-op), and
a non-404 Qdrant failure still throws before the SQLite row is removed, preserving the
"fail into a detectable state" property for both empty and forced deletes.

## Review adjustments (second-pass review, pre-merge)

1. **The non-empty guard uses the row set the delete removes.** The guard switched
   from `countMemoriesInCollection` (live rows only — excludes expired and
   `deletion_pending`) to `listMemoryIdsInCollection(...).length` (every
   `archived = 0` row, the exact set `deleteMemoriesInCollection` removes), so a
   collection holding only not-yet-cleaned expired/pending memories is refused
   without `force` instead of hard-deleting rows retention would have archived.
2. **Unforced deletes recheck after the awaited Qdrant delete.** The emptiness
   check and the row delete are separated by that await; `deleteCollectionData`
   gained `refuseIfRowsAppeared`, which re-lists the collection after the await
   and, when rows appeared, keeps them and the collection row, marks the new rows
   unsynced (their vectors went away with the Qdrant collection), and refuses with
   CONFLICT. Forced deletes keep wiping the live set without a recheck.
3. **Confirmed flags flip only after a post-await re-read.** `reconcileVectorSyncFlags`
   re-reads each confirming row after `getVectorStamps` (mirroring
   `refreshStalePayloads`) and flips only rows whose checksum, embedding stamp and
   metadata are unchanged — a concurrent write keeps its own marker.
4. **Confirmation writes the current metadata payload first.** A metadata-only
   `updateMemory` whose payload refresh failed marks the row unsynced without
   clearing `payload_synced`, so checksum/stamp can match while the Qdrant payload
   is stale. Confirmed rows now get `updatePayloads` with the current metadata
   payload (feature-detected, per-group failure isolation) before the flag flips;
   a refresh failure leaves the group unsynced for the rebuild pass. The
   post-write re-read then restores the unsynced marker for surviving rows that
   changed during that await: a concurrent successful vector write can mark the
   row synced while this pass's older payload overwrites newer Qdrant metadata,
   and merely skipping it left `vector_synced = 1` with a stale payload no later
   pass would repair (Codex P2 review, BIG-1545).
5. **Restore runs the stale-flag check whenever `driftedCount === 0`.** The
   `surplusRemaining === 0` gate was dropped: a failed orphan prune no longer
   skips flag verification or leaves `reconciling` with nothing working the
   unsynced set; the remainder message names both work streams. The inline
   verification is also wrapped like drift detection — a failure (e.g. a second
   restore starting during the await) returns `toPendingVectorReconciliation`
   instead of failing the already-activated restore.
6. **`repair --reconcile` passes are actually bounded.** The handler passes
   the design's 60 s / 500-batch bounds to both storage passes: the
   verification pass (`reconcileVectorSyncFlags`) shares that single budget
   with the rebuild pass (`reconcileVectorsFromSqlite`, which gained
   `onProgress`), and is itself capped at half of it (30 s / 250 batches) so
   the rebuild pass always receives at least the reserved half — a slow-but-
   responsive Qdrant cannot hold an MCP/REST call open across an unbounded
   backlog before the rebuild's limits ever applied (Codex P2 review,
   BIG-1543), and it can no longer starve the rebuild pass entirely, which
   would have left genuinely missing vectors un-rebuilt while every call
   repeated the same verification work (Codex P2 review, BIG-1544). A
   budget-exhausted run reports `bound_reached` with the true remaining count
   and resumes on the next invocation.
7. **`failed` reports rebuild-pass failures only.** Verification read failures
   stay unsynced and are retried by the rebuild pass in the same call, so adding
   `flags.failed` double-counted rows that failed both passes and reported
   rebuilt rows as failures.
