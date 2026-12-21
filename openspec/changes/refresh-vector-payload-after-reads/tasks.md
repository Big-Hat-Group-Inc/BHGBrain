## 1. Reproduction

- [x] 1.1 Reproduce the defect through the real `SqliteStore`, `QdrantStore`, `StorageManager` and `SearchService` over a stand-in Qdrant server that applies the `expires_at` filter: write on day 0, read on day 60, search on day 100. Verify: the test fails when payloads are not refreshed.

## 2. Storage

- [x] 2.1 Add `payload_synced` and its partial index to `src/storage/sqlite.ts`, let `recordAccessBatch` and `recordAccess` clear it instead of `vector_synced`, and queue old `vector_synced = 0` rows when the column is added. Verify: tests for a read, and for a database from before the change.
- [x] 2.2 Add `getVectorStamps` and `updatePayloads` to `src/storage/qdrant.ts`, behind the circuit breaker. Verify: request shape, missing collection, other failures, breaker.
- [x] 2.3 Add `StorageManager.refreshStalePayloads`. Verify: tests for concurrent reads and edits, missing and foreign vectors, new memories, points without a checksum, an unavailable vector store, several pages and collections, stopping, and a restore in progress.

## 3. Server

- [x] 3.1 Add `PayloadRefreshScheduler`, build it in `src/context.ts`, start and stop it in `src/index.ts` for both transports, and include it in the `schedulers` health component. Verify: scheduler tests with fake timers, and the context test.

## 4. Documentation and version

- [x] 4.1 Update the `schedulers` row of the health table in all five READMEs.
- [ ] 4.2 Describe the two markers in the storage section of `AGENTS.md`.
- [x] 4.3 Run `npm run lint` and `npm test`, commit, then `npm version patch --no-git-tag-version` from a clean tree.

## 5. Verification (manual)

- [ ] 5.1 Create the Linear issue for this change and link it in the proposal.
- [ ] 5.2 Run `openspec validate refresh-vector-payload-after-reads --strict`.
- [ ] 5.3 After the merge, deploy and confirm that `retention.unsynced_vectors` falls to zero or a small number within a few minutes, that it does not rise again after a `recall`, and that `schedulers` is healthy.
- [ ] 5.4 Confirm in Qdrant that the `expires_at` payload of a memory that was just recalled matches SQLite after a minute.
