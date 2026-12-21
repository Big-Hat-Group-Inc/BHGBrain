## Context

SQLite is authoritative, Qdrant a projection of it. The payload carries a copy of the lifecycle fields because Qdrant filters on them: `QdrantStore.search` requires `decay_eligible = false`, `expires_at >= now`, or no `expires_at`. Afterwards `SearchService` applies the same rule to the SQLite row. So a payload date that is too late is harmless, and one that is too early hides the memory.

Metadata-only updates through `StorageManager.updateMemory` already refresh the payload. The read path does not go through it: it is synchronous, and must not wait for the vector store.

## Goals / Non-Goals

**Goals:**
- A memory that is read stays findable by meaning for as long as SQLite keeps it.
- `vector_synced = 0` means that a vector needs work, so health can be believed.
- No embedding calls, no added latency on reads, nothing for an operator to do.

**Non-Goals:**
- Re-embedding memories without a (correct) vector. That spends money at a provider and deserves its own decision.
- Changing the retention rules or the search filter.

## Decisions

1. **A second marker rather than reusing `vector_synced`.** The two states need different work (a metadata write, or an embedding) and different reporting. With one flag, health would switch to `degraded` after every read until the next refresh.

2. **A marker in the database rather than a queue in memory.** It survives a restart, and covers reads by the CLI, which exits before it could refresh anything.

3. **Once a minute, not after each read.** The deadline is an expiry date that is days away. A partial index (`WHERE payload_synced = 0`) makes an idle run a lookup in an empty index. Frequent reads of the same memory cost one write a minute at most.

4. **Not configurable.** There is no trade-off for an operator to make, and each option would have to be documented in five languages.

5. **Verify first, and never write the identity fields.** Qdrant would accept a payload write for a vector made from other content. So the refresh reads `checksum` and `embedding_model` first. It never writes `content`, `summary`, `checksum` or `embedding_model`: if an edit lands between the check and the write, the edit's new vector keeps its own checksum, and the worst outcome is older metadata until the next run.

6. **Clear the marker only if nothing changed.** After the write, the row is read again. If its checksum or metadata differ from what was sent, the marker stays. That second read and the update are synchronous, so no other code of this process runs in between.

7. **Five minutes of grace before "no vector" counts as drift.** `writeMemory` commits the row before it sends the vector, so a memory read in that moment has none yet.

8. **Points without a checksum** (written by old versions) cannot be compared. SQLite's `vector_synced` decides for those.

9. **The upgrade queues existing `vector_synced = 0` rows** instead of clearing the flag outright, so the same check separates stale metadata from real drift. Rows without an embedding stamp never had a vector and are left out. It runs only when the column is added.

## Risks / Trade-offs

- [Several devices share one Qdrant] → Each writes its own SQLite's view, and the last write wins. If two devices read the same memory within a minute, the older date can win by less than that minute.
- [The first run after an upgrade is large] → It works in pages of 100 with one request for each collection in a page, and yields between requests. A failure leaves the markers for the next run.
- [Real drift that was hidden in the count becomes visible] → Intended. The `payload_refresh_found_drift` log event gives the number.
- [A restore of an older backup] → Opening the restored database runs the same migration.

## Migration Plan

1. Deploy. The column is added at startup.
2. After a few minutes, check `/health`: `retention.unsynced_vectors` should be zero or small, and `schedulers` healthy.

Rollback: deploy the previous version. It ignores the column.
