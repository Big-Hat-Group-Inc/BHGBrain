## Why

Reading a memory makes it look out of sync for good, and later makes it disappear from recall although it is still stored.

- Every `recall`/`search` hit goes through `SqliteStore.recordAccessBatch`, which moves `expires_at` (sliding window), `retention_tier` (promotion), `review_due` and the access counters forward in SQLite only.
- It then sets `vector_synced = 0` as "an explicit repair marker". Nothing acts on that marker: `reconcileVectorsFromSqlite` runs only after a backup restore, and `repair` selects on other conditions.

**Impact:**

- **Memories in use vanish on their original expiry date.** `QdrantStore.search` filters on the payload's own `expires_at`, which still has the date from when the memory was written. Reproduced against `main` (`fc36f61`): a `T2` memory written on day 0 and read on day 60 is live in SQLite until day 150, but semantic search no longer returns it on day 100. A promoted memory is hit hardest: it moves to a 365-day tier while the vector store keeps the 90-day (or 30-day) date. This contradicts the README ("every access resets the TTL clock"). Full-text search still finds these memories; `recall` does not.
- **Health is `degraded` on every server that is used.** `retention` and `vector_reconciliation` count every memory ever read as an unsynced vector, so real drift (a vector that could not be written) is lost in the count.
- **The next reconciliation costs embeddings it does not need**: it would embed all of those memories again, although their vectors are fine.

The spec already asks for the payload to be "refreshed or marked for reconciliation" (`dual-store-mutation-consistency`). The code does the marking, and nothing does the rest.

## What Changes

- **Two markers instead of one.** `memories` gets a `payload_synced` column. A read clears that one and leaves `vector_synced` alone, which again means what health takes it for: the vector itself is missing or stale.
- **A background refresh.** `StorageManager.refreshStalePayloads` sends the current metadata of marked memories to Qdrant in batches and clears the marker. It makes no embedding. `PayloadRefreshScheduler` runs it once a minute in the server (HTTP and stdio), not in the CLI.
- **It verifies before it writes.** A point is updated only if its `checksum` and `embedding_model` show that its vector belongs to the memory. If not, the memory is marked `vector_synced = 0`, so real drift now shows up where it did not before.
- **One-time cleanup on upgrade.** Adding the column queues every memory with `vector_synced = 0` and an embedding stamp. The first refresh clears those that only had stale metadata, and leaves real drift marked.
- **A lasting failure is visible**: it appears under `schedulers` in `/health`, and is logged once per outage.

Non-goals: no automatic re-embedding of memories whose vector is really missing (still a restore or operator action), no change to the search filter, the retention rules or the `repair` tool, no new configuration.

## Capabilities

### New Capabilities

### Modified Capabilities
- `dual-store-mutation-consistency`: metadata changed by reads reaches the vector payload without operator action, and vector-drift markers mean vector drift.

## Impact

- Affected code: `src/storage/sqlite.ts` (column, partial index, migration, `recordAccessBatch`), `src/storage/index.ts` (`refreshStalePayloads`), `src/storage/qdrant.ts` (`getVectorStamps`, `updatePayloads`), new `src/storage/payload-refresh.ts`, `src/context.ts`, `src/index.ts`.
- Affected tests: new `src/storage/payload-refresh.cross-surface.test.ts` (real stores and search over a stand-in Qdrant server that applies the expiry filter) and `src/storage/payload-refresh.test.ts`; additions to the SQLite, Qdrant and context tests.
- Upgrade: one `ALTER TABLE` and one `UPDATE` at startup. Within a few minutes `unsynced_vectors` falls to the number of vectors that really need work. If it stays above zero, those memories were hidden in the old count.
- Rollback: an older version ignores the extra column, and marks reads as unsynced again.
- Docs: the `schedulers` row of the health table in all five READMEs; patch version bump.
- Tracking: no Linear issue yet.
