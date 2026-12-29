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

## 6. Manual follow-up after merge (not part of this change)

- [ ] 6.1 Remove the four leftover empty probe collections from `bhgbrain-vm` (`bhgbrain_global_diagnostic`, `bhgbrain_diagnostic-ns_general`, `bhgbrain_test.xdiagnostic_general`, `bhgbrain_test.xbootstrap-probe_identity`) — descoped per the issue's scope note; requires live VM access. Verify: `listAllCollections` no longer names them.
