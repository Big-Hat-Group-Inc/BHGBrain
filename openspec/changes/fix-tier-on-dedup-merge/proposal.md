## Why

Storing a memory can silently demote or overwrite a more important one, and asking for a tier can silently do nothing. Each fault below was reproduced on 1.37.2 with the real SQLite store, storage manager, pipeline and search over a stand-in Qdrant.

1. **A merge overwrites the target's tier.** The pipeline works out a tier from the new text alone (`src/pipeline/index.ts:240`) and writes it to the memory it merges into (`:336`, and `:667` in the no-embedding fallback). An agent's episodic note merged into a `T0` memory left that memory in `T2` with a 90-day expiry. The README says "automatic demotion never occurs", and so does the lifecycle spec (`archive/2026-08-30-add-tiered-memory-lifecycle`).
2. **A correction loses the tier too.** The replacement for a deleted memory gets the tier of the new text (`:391`). A correction to a permanent fact became a 90-day fact.
3. **Important memories are overwritten on a weak match.** The similarity needed for a merge depends on the new text's tier, not the target's (`src/domain/lifecycle.ts:101-120`), and two close neighbors lower it by another 0.03. A routine `T2` note replaced the text of a `T0` memory at 0.895. Two `T0` notes need 0.95, or 0.92 with two close neighbors.
4. **An explicit tier is dropped when the text is already stored.** An exact or near-exact match returns `NOOP` before the tier is looked at (`:251-260`, `:307-319`). The README tells callers to promote by storing the text again with `retention_tier: "T0"`. That did nothing for identical text and at 0.985 similarity.
5. **An expired memory swallows its own renewal.** Storing text again after the stored copy has expired, but before cleanup removes it, returns `NOOP` without renewing it. The caller is told the text is stored, and cleanup then deletes it.
6. **The caller cannot see any of this.** `remember` does not return the tier, and `bhgbrain audit` does not print the details it records.

This is a bug fix and stands alone. `add-agent-tier-override` builds on it.

## What Changes

- **Tier:** when new text is merged into a memory, or corrects and replaces it, the result has the **higher** of the two tiers.
- **Threshold:** a merge or correction needs the stricter of the similarity thresholds of the new text and of the target. Below it, the new text is stored as its own memory.
- **Requested tier on `NOOP`:** if a `remember` caller passes a higher `retention_tier` than the stored memory has, the memory is raised. A lower one is not applied. Tiers filled in by the import parser, bootstrap and distillation do not count as a request.
- **Expired text stored again** is renewed for the lifetime of its tier.
- **Tier and revision history are settled when the update commits**, not before the call to Qdrant.
- **Visibility:** each `remember` result includes `retention_tier`. A merge that raises a tier is audited. `bhgbrain audit` prints tier changes and gains `--json`.
- The README's promotion advice is corrected in all five languages.

Not changed: how a new memory gets its tier, the `NOOP` thresholds, promotion on reads, and `consolidate`.

## Capabilities

### New Capabilities
- `write-tier-resolution`: when new text may replace an existing memory, and which retention tier the memory has afterward.

### Modified Capabilities

## Impact

- Affected code: `src/domain/lifecycle.ts`, `src/pipeline/index.ts` (classification, NOOP, UPDATE, DELETE and fallback branches), `src/storage/index.ts` (`updateMemory`), `src/storage/sqlite.ts`, `src/tools/index.ts` (`handleRemember`), `src/tools/schemas.ts`, `src/domain/types.ts`, `src/cli/index.ts` (`audit`).
- **More near-duplicates.** Most of the live store is `T1` (901 of 1,140 memories on 2027-01-01), so notes that merged between 0.92 and 0.95 will often be added instead. In the same band, a correction no longer deletes the memory it corrects, and both remain. `consolidate` finds and merges duplicates.
- Memories demoted earlier are not restored by this change. For `T0` they can be found, because changing the text of a `T0` memory writes a `REVISE` audit entry with both tiers and keeps the old text. Task 5.4 lists them for the owner. Other tiers, and corrections, left no such record.
- No schema migration and no new setting. Rollback is a redeploy of the previous image.
- Docs: `README.md` and its four translations. Patch version bump via `npm version patch`.
- Tracking: Linear BIG-1567.
