# Tasks: fix-vector-sync-flag-and-collection-cleanup (BIG-929)

## 1. Flag verification in the storage layer

- [x] 1.1 Add `StorageManager.reconcileVectorSyncFlags` (`src/storage/index.ts`): bounded, resumable pages of `listMemoriesNeedingVectorSync`; per `(namespace, collection)` group call feature-detected `getVectorStamps`; rows passing `vectorBelongsTo` get `markVectorSync(id, true)` (no embed, no upsert); per-group read failures count as `failed` and leave rows unsynced; return `{ checked, confirmed, failed, remaining, boundReached }`. Verify: unit tests cover confirmed-flip-without-embed, missing-vector-left-unsynced, stamp-mismatch-left-unsynced, group failure isolation, batch cap/timeout bounds.
- [x] 1.2 Add optional `signal` to `reconcileVectorsFromSqlite` options, checked between batches after `flushIfDirty()` (mirrors `reembedMismatchedVectors`). Verify: unit test that an aborted signal stops the loop after the in-flight batch and leaves progress committed.

## 2. Restore reports and reconciles stale flags

- [x] 2.1 In `restoreVectorStateAfterActivation` (`src/backup/index.ts`), no-drift branch: when `countUnsyncedVectors() > 0` after drift detection, run `reconcileVectorSyncFlags` inline; report `healthy / reconciled / unsynced_vectors: 0` only when the count is then zero (log `backup_restore_vector_stale_flags`), otherwise schedule background reconciliation and return `degraded / reconciling` with the true count and a stale-flags message. Verify: backup tests cover converged (healthy, flags flipped), remainder (degraded, background scheduled, true count), and zero-unsynced (unchanged behavior).
- [x] 2.2 Report `countUnsyncedVectors()` instead of `outcome.driftedCount` in the drifted branches so `unsynced_vectors` never under-reports the unsynced set. Verify: existing drift-path tests still pass; a new test with `countUnsyncedVectors() > driftedCount` asserts the larger, true count.

## 3. Collection delete drops the Qdrant collection

- [x] 3.1 In `handleCollections` `delete` (`src/tools/index.ts`), call `deleteCollectionData` for empty collections too (remove the `force` gate after the non-empty conflict check); keep the failure behavior (Qdrant error → INTERNAL, SQLite row preserved) for both paths. Verify: updated regression test asserts `deleteCollectionData` runs on an empty delete without force; failure test still passes.

## 4. `repair` mode `reconcile`

- [x] 4.1 Add `reconcile` to the repair mode enum, description (≤600 chars, naming every mode value), input docs, and output schema variants (`reconcile` dry-run and apply shapes) in `src/tools/schemas.ts`. Verify: `schemas.test.ts` description/enum tests pass.
- [x] 4.2 Add `handleRepairReconcile` (`src/tools/index.ts`): dry-run reports `unsynced_vectors`; apply runs `reconcileVectorSyncFlags` then bounded `reconcileVectorsFromSqlite`, with `signal`/`onProgress` wired like the other long-running repair modes. Verify: handler tests cover dry-run, verify-and-flip, re-embed of leftovers, and cancellation between batches.
- [x] 4.3 Add `--reconcile` to the CLI repair command (`src/cli/index.ts`) and include it in the "specify a repair source" error. Verify: CLI tests cover flag dispatch and the updated error text.
- [x] 4.4 Classify `reconcile` in `TOOL_ACTION_CLASSIFICATION` (`reversible`, with code refs) and add `reconcile` dry-run/apply result variants to `TOOL_RESULT_VARIANTS` in `src/tools/schemas.test.ts`. Verify: classification-coverage and SDK-client conformance tests pass.

## 5. Docs and version

- [x] 5.1 Update `README.md`: repair tool reference (new mode, input row, output shapes, notes), CLI repair block, and the restore vector-reconciliation paragraph (stale-flag verification before `reconciled` is reported). Mirror every edit in `README.de.md`, `README.es.md`, `README.fr.md`, and `README.zh-CN.md`. Verify: all five READMEs agree section-for-section.
- [x] 5.2 Update `AGENTS.md` where it enumerates repair modes/cancellation behavior. Verify: matches code.
- [x] 5.3 Run `npm run lint` and `npm test`; commit; bump the patch version from a clean tree with `npm version patch --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.

## 6. Second-pass review fixes (pre-merge)

- [x] 6.1 Collection-delete guard uses `listMemoryIdsInCollection(...).length` — the full non-archived set the delete removes — so expired/deletion_pending rows make a collection non-empty without `force`. Verify: tools test covers the expired/pending-only refusal.
- [x] 6.2 `deleteCollectionData` gained `refuseIfRowsAppeared`: after the awaited Qdrant delete, rows that appeared are kept (marked unsynced) and the delete refuses with CONFLICT; wired for unforced deletes only. Verify: storage tests cover both the refusal and the clean recheck.
- [x] 6.3 `reconcileVectorSyncFlags` re-reads each confirming row after the stamp read and flips only rows whose checksum, embedding stamp and metadata are unchanged. Verify: storage test mutates rows during the await and asserts no flip.
- [x] 6.4 Confirmed rows get their current metadata payload via feature-detected `updatePayloads` before the flag flips; a refresh failure leaves the group unsynced with per-group isolation. Verify: storage tests cover the write, the failure isolation, and the no-`updatePayloads` fallback.
- [x] 6.5 Restore runs the stale-flag verification whenever `driftedCount === 0` (no longer gated on `surplusRemaining`), schedules background reconciliation when unsynced rows remain, names both work streams in the message, and degrades to `pending` via `toPendingVectorReconciliation` when the verification itself throws. Verify: backup tests cover orphan+stale-flags combined, orphan-only convergence, and verification failure after activation.
- [x] 6.6 `handleRepairReconcile` passes the design's 60 s / 500-batch bounds to `reconcileVectorsFromSqlite` and reports progress cumulatively across both passes (`onProgress` added to the storage pass). Verify: tools tests assert the bounds and the cumulative progress reports.
- [x] 6.7 `failed` in the reconcile result reports rebuild-pass failures only (verification read failures are retried by the rebuild pass, not double-counted). Verify: tools tests cover both the retried-success and failed-both-passes cases.
- [x] 6.8 `handleRepairReconcile` bounds the verification pass too (Codex P2, BIG-1543): both passes share one 60 s budget, with the rebuild pass receiving whatever time verification left, so a slow-but-responsive Qdrant cannot hold an MCP/REST request open across the whole backlog. Verify: tools test asserts the verification call's bounds and the resumable partial result when verification exhausts the budget.
- [x] 6.9 Verification is additionally capped at half the shared budget — 30 s / 250 batches (Codex P2, BIG-1544) — so the rebuild pass always receives at least the reserved 30 s: previously verification could consume the entire budget, hand the rebuild pass `timeoutMs: 0`, and leave genuinely missing vectors un-rebuilt while every `repair --reconcile` call repeated the same verification work indefinitely. Verify: tools test fakes the clock so verification hits its cap and asserts the rebuild pass still receives 30 s and makes progress.
- [x] 6.10 `reconcileVectorSyncFlags`' post-payload-write re-read restores the unsynced marker for surviving changed rows (Codex P2, BIG-1545): a concurrent successful `updateMemory(..., vector)` upserts new content and marks the row synced while this pass's older `updatePayloads` is in flight; when that older payload applies afterward it overwrites the new Qdrant metadata, and merely skipping the changed row left `vector_synced = true` so no later pass repaired the stale payload. Verify: storage test mutates the row and marks it synced during the awaited payload write, then asserts the flag is re-marked unsynced so a later pass heals the payload.

## 7. Manual follow-up after merge (not part of this change)

- [ ] 7.1 Remove the four leftover empty probe collections from `bhgbrain-vm` (`bhgbrain_global_diagnostic`, `bhgbrain_diagnostic-ns_general`, `bhgbrain_test.xdiagnostic_general`, `bhgbrain_test.xbootstrap-probe_identity`) — descoped per the issue's scope note; requires live VM access. Verify: `listAllCollections` no longer names them.
