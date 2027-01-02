## Context

`WritePipeline` computes `tier` and its metadata once, from the new text, and every branch uses them:

| Branch | Tier today | `src/pipeline/index.ts` |
|---|---|---|
| Exact match → NOOP | Existing kept, requested ignored | 251-260 |
| Near match → NOOP | Same | 307-319 |
| UPDATE | New text's tier overwrites the target's | 321-364 |
| DELETE, then add the replacement | New text's tier | 366-421 |
| ADD | New text's tier | 423-466 |
| UPDATE without an embedding | New text's tier overwrites the target's | 651-691 |

The same merge already takes the maximum of `importance` and `confidence` and keeps `pinned`. Tier is the exception.

`input.retention_tier` does not mean "a caller asked for this". The import parser fills it with a default (`src/pipeline/parser.ts:83`), bootstrap with a per-section value, and distillation with `T1`.

Update thresholds with default settings: 0.95 for `T0` and `T1`, 0.92 for `T2` and `T3`. Corroboration is on by default: two candidates within 0.03 of the threshold are enough for a merge.

## Goals / Non-Goals

**Goals:**
- A write never lowers the tier of an existing memory.
- Keeping the higher tier does not make a careless overwrite permanent.
- A requested tier is either applied or visibly not applied.

**Non-Goals:**
- Lowering a tier through `remember`. See Decision 3.
- The keyword rule for `T0`. It matches substrings, so "contractor" counts as "contract" and "illegal" as "legal" (`src/domain/lifecycle.ts:150`). It deserves its own change.
- Archiving the text that a correction deletes.
- `review keep`, which extends an expiry without marking the vector payload for refresh (`src/tools/index.ts:712-716`). Found during this work, not fixed here.

## Decisions

1. **The higher tier wins on a merge and on a correction.**
   - Metadata is rebuilt with `buildMetadata` for the resulting tier, counted from now.
   - Alternative considered: always keep the existing tier. Rejected. Clearly foundational text should still be able to raise a `T2` memory.

2. **Replacing text needs the stricter threshold of the two memories.**
   - Without this, Decision 1 does harm. Today a `T0` memory overwritten by a status note at least falls to `T2` and expires. With Decision 1 alone, the status note would become permanent.
   - It applies to UPDATE, to DELETE, to the corroboration band (measured from the stricter threshold, so 0.92 for a `T0` or `T1` target) and to the text-similarity fallback.
   - The target's tier is read from SQLite, since the Qdrant payload can be a minute old.
   - The `NOOP` thresholds stay as they are. A `NOOP` overwrites nothing.
   - Cost: more near-duplicates, and a correction at 0.93 against a `T1` memory leaves the old memory in place. Two memories can be reconciled later. An overwritten one often cannot, since only `T0` keeps revisions.
   - Alternative considered: protect only `T0`. Rejected. `T1` has no revisions, so an overwrite there is not recoverable.

3. **`remember` can raise a tier and cannot lower one.**
   - The caller chose a tier for the text it wrote. It does not know which memory dedup will match. Lowering one it never named can lead to its deletion.
   - This also holds for a correction: the replacement keeps the higher tier even if the caller named a lower one. The result shows it.
   - Lowering needs an id: the `tier` tool in `add-agent-tier-override`, or `bhgbrain tier set`.

4. **On NOOP, only a caller's request counts.**
   - `handleRemember` passes a flag, `tier_requested`. Nothing else sets it, so importing a file twice cannot raise its memories to the parser's default.
   - The raise changes lifecycle fields only, leaves `updated_at` alone, sets `payload_synced = 0`, and is audited as `PROMOTE` with the caller as client.
   - If extraction is on, each extracted fact carries the request.

5. **NOOP on an expired memory renews it.**
   - Only the exact-match lookup can find an expired row (`src/storage/sqlite.ts:1620`). The vector search filters them out.
   - The expiry restarts for the resulting tier. A memory that has not expired keeps its date.

6. **Tier and history are settled inside the commit.**
   - `updateMemory` awaits Qdrant before it writes SQLite. A read or another caller can change the tier in between.
   - The pipeline passes the **new text's own** tier as a separate argument, `assigned_tier`. It does not pass the maximum it computed. Otherwise a later demotion to `T3` would lose to a stale `T1` that nobody asked for.
   - Inside the transaction, `updateMemory` reads the row again, takes the higher of its tier and `assigned_tier`, and builds metadata, the revision and the `REVISE` audit entry from that row. Today the revision is prepared before the await (`src/storage/index.ts:248-269`), so a memory raised to `T0` during a merge loses its old text without a revision. This was reproduced.
   - If any metadata in the committed row differs from the payload already sent, the row is marked `payload_synced = 0`.
   - The transaction takes the write lock before it reads. The CLI is a second process on the same file, and a transaction that reads first can fail at once if the other process commits in between.

## Outcome table

"Higher" means the higher of the stored tier and the new text's tier. The new text's tier is the requested tier when there is one.

| Outcome | No tier requested | Higher tier requested | Same or lower tier requested |
|---|---|---|---|
| ADD | Assigned tier | Requested | Requested |
| UPDATE | Higher | Requested | Stored |
| Correction | Higher | Requested | Tier of the replaced memory |
| NOOP | Stored | Requested | Stored |
| NOOP, stored copy expired | Stored, renewed | Requested, renewed | Stored, renewed |

## Risks / Trade-offs

- [A wrongly high tier is sticky] → An accidental merge no longer undoes a keyword `T0`. `add-agent-tier-override` gives agents a deliberate way. Until it ships, only the CLI can lower a tier.
- [More near-duplicates] → See Decision 2. Task 5.3 compares the share of ADD and UPDATE before and after.
- [Output schema] → `retention_tier` is added to the results and the declared schema in the same commit.

## Migration Plan

Deploy after the owner approves, then run tasks 5.3 and 5.4. Rollback is the previous image. No data changes form.
