## Context

Everything that changes or depends on a stored memory's tier, after `fix-tier-on-dedup-merge`:

| Path | What it does | Code |
|---|---|---|
| `recall`, `search`, `memory://inject/{hint}` | Promote at `access_count >= 5`, slide the expiry | `src/search/index.ts:717-757` |
| `memory://{id}` | Counts a read. Does not promote or extend | `src/storage/sqlite.ts:1958` |
| `memory://inject` without a hint, pinned memories, `follow_links` neighbors | No effect on tier, count or expiry | `src/resources/index.ts:303-349`, `src/tools/index.ts:455-474` |
| Merge or correction | Higher tier wins, stricter threshold | `src/pipeline/index.ts` |
| `bhgbrain tier set` | Writes SQLite directly. No audit entry, no payload marker, sets `updated_at` | `src/cli/index.ts:349-373` |
| `review keep` | Restarts the expiry for the current tier | `src/tools/index.ts:695` |
| Cleanup | Archives and deletes expired `T2` and `T3`. `T1` goes to the review queue | `src/storage/sqlite.ts:2153`, `:2195` |
| Distillation (off by default) | Replaces clusters of `T2`/`T3` episodic memories with one `T1` memory, written through the pipeline | `src/pipeline/distillation.ts` |
| Archive restore, backup restore, recovery from Qdrant | Recreate a memory with a stored tier | `src/domain/archive-restore.ts`, `src/backup/index.ts`, `src/storage/payload-mapper.ts` |
| Ranking | Decay per day by tier, from `updated_at` | `src/search/index.ts:498-516` |
| Vector search | Filters on the payload's `expires_at` and `decay_eligible` | `src/storage/qdrant.ts:440-448` |

Reads write SQLite and set `payload_synced = 0`. A scheduler in the server copies the metadata to Qdrant once a minute.

## Goals / Non-Goals

**Goals:**
- An agent can promote or demote any memory by id, and the brain does not reverse it.
- Every override can be seen, explained and undone.
- The CLI and the tool behave the same.

**Non-Goals:**
- Changing the automatic rules: the threshold of 5, what counts as a read, or the `T0` keywords.
- Holding a tier named in `remember`. See Decision 4.
- Setting many memories in one call.
- Deleting sooner than the tier's lifetime. `review archive` and `forget` do that.
- Blocking explicit actions. `forget`, `review archive`, `revisions revert` and `consolidate merge` work on held memories as on others.
- Per-agent permissions. The server has one shared token.

## Decisions

1. **One tool, `tier`, that names the target tier.**
   - `set` takes `id`, `tier`, `reason` and an optional `origin`. `release` takes `id` and an optional `reason`.
   - Result: `{ id, prior_tier, retention_tier, direction, tier_held, expires_at, review_due, warning? }`, with `direction` one of `promote`, `demote`, `unchanged`.
   - It works on any memory that has not been archived or deleted, including one that has expired and not been cleaned up. That is a way to rescue it.
   - Alternative considered: `promote` and `demote` actions that move one step. Rejected. A retried call would move the memory twice.
   - Alternative considered: an argument on `tag`. Rejected. An agent looking for a way to demote a memory would not look there.

2. **The hold is one nullable JSON column, `tier_override`.**
   - `null` means automatic. Otherwise `{ tier, from_tier, at, reason, origin }`.
   - A hold counts only while its `tier` equals `retention_tier`. If an older version or another writer changes the tier, the memory is treated as not held, and not as held in a tier nobody chose.
   - `from_tier` is the tier before the first hold. Setting a held memory again keeps it.
   - `origin` has the shape `remember` already accepts: session, tool, repository, branch. It is what the agent says about itself.
   - The client id is not stored here. Over HTTP it is an IP address (`src/transport/middleware.ts:272`) and over stdio it is `unknown`, so it does not say who decided. It stays in the audit log, as for every other operation.
   - The column is kept on the row because the audit log is pruned and only the CLI reads it. It is also added to the Qdrant payload, so recovery from Qdrant keeps it.
   - Alternative considered: reset `access_count` on demotion and store no hold. Rejected. It delays the promotion by five reads and damages a counter that ranking uses.

3. **The write pipeline never replaces or deletes a held memory.**
   - Held memories are left out of the candidates for UPDATE and DELETE, and do not count as corroborating neighbors. The remaining candidates are evaluated as usual, and the text is added if none qualifies.
   - If a held memory would have met the threshold, the result carries its id in `similar_held_id`.
   - A `NOOP` against a held memory is still possible, because nothing is written. Text worded as a correction is the exception: it is stored, so that the correction is not dropped.
   - A tier requested on `remember` does not change a held memory. The result shows `tier_held: true` and the tier it has.
   - The hold is read from SQLite, right before the branch acts on it.
   - Why not merge and keep the hold: a promoted memory could be overwritten by a loosely similar note and stay permanent, and a fresh note could inherit a 30-day life from a judgment about older text.
   - Why not merge and drop the hold when the new text ranks higher (an earlier draft): nearly all text is assigned `T2` or higher, and the same keyword that wrongly made a memory `T0` is likely in the next similar note. The brain would undo most demotions.
   - Cost: a held memory and a newer one on the same subject can disagree. The agent is told at the moment it writes, and `tier_held` shows it on later reads.

4. **Only `tier` and `bhgbrain tier` create a hold.**
   - An explicit `retention_tier` on `remember` still sets the starting tier, and reads can still promote it.
   - Alternative considered: hold it. Rejected. `T1` is never deleted by cleanup. A caller that passes `T2` out of habit would lose the promotion that protects a memory in use, and it would be deleted after 90 quiet days.

5. **A hold set while a merge is under way survives it.**
   - If the pipeline has already begun to replace the text when `tier` is called, the merge finishes first and the override applies on top. The tier and hold are kept, and the old text is saved as a revision, whatever the tier.
   - This follows from settling the tier at commit. The commit also reads the hold.
   - A memory being deleted by a correction is hidden before the first wait, so `tier` returns `NOT_FOUND`.

6. **What a hold does not stop.**
   - Counting reads, sliding the expiry, and cleanup once the expiry passes.
   - Owner decision 2: `recall` and `search` hits keep extending a demoted memory. The alternative, a fixed deadline, would delete a memory that is in regular use on the word of one earlier session.
   - Other ways of using a memory do not extend it (see Context). A pinned memory can be loaded in every session and still expire. As `T1` it would only have gone to the review queue. So demoting a pinned memory to `T2` or `T3` succeeds with a `warning` that says so.

7. **`T0` is open to agents in both directions.** Owner decision 1.
   - The brain already assigns `T0` on a keyword, so an agent's considered choice is not a lower bar.
   - Nothing is lost at the moment of the call. A demoted `T0` memory has at least 30 days, and existing revisions stay.
   - Alternative considered: a setting that restricts `T0` to the CLI. A small addition if the owner wants it.

8. **Annotations: not read-only, not destructive, not idempotent.**
   - Under the rule in `separate-read-and-write-tool-actions`, both actions are `reversible`: no content changes, and the earlier tier can be set again.
   - Repeating a `set` restarts the expiry and replaces the reason.

9. **The write is local, and the vector payload follows.**
   - `StorageManager.setTier` updates the row, sets `payload_synced = 0` and inserts the audit entry in one transaction that takes the write lock first. It does not wait for Qdrant, so an outage cannot make it fail halfway.
   - Until the next refresh, vector search uses the old expiry. That matters only for a memory that has already expired.
   - The CLI has no scheduler, but it writes the same database, so the running server picks the marker up.
   - `updated_at` is not changed. Ranking measures age from it, and a demotion that made a memory look new would push it up.
   - Reads compute their update from a row read earlier. The access update therefore applies tier, expiry and review date only if the row's tier and hold are still the ones it read. Inside the server there is no gap between the two, but the CLI is a second process.

10. **A restored backup marks every active memory for a payload refresh.**
    - Restore finds vector drift by comparing checksums (`src/storage/index.ts:912-957`). An override changes no content. After undoing a demotion with a restore, SQLite would say `T0` while the payload kept a 30-day expiry, and recall would stop returning the memory on that date.
    - A refresh creates no embeddings.

11. **Distillation.**
    - Held memories are dropped when a cluster's records are loaded from SQLite, and checked again before sources are archived, since the LLM call lies in between.
    - The distilled text goes through the pipeline, so Decision 3 protects held memories as targets. If it ends as a `NOOP` on a held memory, the sources are not archived.

12. **A released memory keeps its tier.** The next read applies the normal rule, so a memory with many reads may be promoted at once. The description says so.

13. **Audit operations.** `PROMOTE`, `DEMOTE`, `HOLD` (set to the tier it already has) and `RELEASE`, with prior tier, new tier, reason and origin in the details. Automatic promotions keep client `system` and have no reason.

14. **Archive rows do not carry a hold.** A restore from the archive creates a new stub in the archived tier without one, as it already does for pins.

## Outcome table for `remember`

| Closest match | New text | Result |
|---|---|---|
| Held, identical or near-identical | Not a correction | `NOOP`. Tier unchanged, any requested tier not applied. `tier_held: true` |
| Held, near-identical | Correction | New memory, or merged into the best unheld match. `similar_held_id` |
| Held, in the merge range | Any | Same |
| Held, below the merge range | Any | As if it were not there |
| Not held | Any | As in `fix-tier-on-dedup-merge` |

An expired held memory that matches exactly is renewed in its held tier.

## Risks / Trade-offs

- [An agent demotes something important] → At least 30 days before cleanup, `recall` and `search` hits extend that, the reason is on the record, and cleanup keeps a summary. The remaining gap: a memory that is demoted and never returned again is deleted without anyone being told. A list of demoted memories close to expiry would close it. Not in this change.
- [Agents hold too many memories] → Held memories stop merging, so heavy use means more duplicates. `consolidate list` finds them.
- [Two agents disagree] → The last call wins. The result shows `prior_tier`, and the audit log has the earlier reason.
- [Merging a held memory away by hand] → `consolidate merge` archives its sources to a summary, held or not. `consolidate list` shows tier and hold, so the agent can choose the held one as the target.
- [Instructions length] → 1,272 of 1,500 characters are used. Task 4.5 keeps the addition within the rest.

## Migration Plan

1. The owner settles the two decisions. Specs and tasks are edited to match.
2. `fix-tier-on-dedup-merge` is merged.
3. Build, take a backup, redeploy `bhgbrain-vm` with the owner's approval. The column is added at startup.
4. Update the `bhgbrain-remember` and `bhgbrain-maintenance` skills. They live outside this repository.

Rollback is a redeploy of the previous image. The extra column is ignored. After a later upgrade, holds whose memory changed tier in the meantime no longer count.
