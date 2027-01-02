## Why

BHGBrain decides how long a memory lives from keywords at write time and from how often it is returned. An agent that knows better has no way to say so.

- **No tool changes the tier of a stored memory.** `tag` changes tags and pins, `review` keeps or archives. Only the CLI has `bhgbrain tier set`, which a model session cannot reach.
- **The brain undoes a demotion.** A read promotes a `T2` or `T3` memory once `access_count` reaches 5 (`src/search/index.ts:723`, `src/domain/lifecycle.ts:94`), and the count never goes down. Reproduced: a memory with 20 reads that was set to `T2` was `T1` again after one search. This is already true of `bhgbrain tier set`.
- **A read counts whether or not it helped.** Every returned result adds one, including results the agent ignored. On the live server on 2027-01-01, 901 of 1,140 memories were `T1` and 2 were `T3`. How many got there by promotion was not measured.
- **The keyword guess can be wrong.** For text that is not from the CLI and not an agent's episodic or procedural note, `T0` is assigned on a substring. "The contractor arrives at nine" becomes permanent because it contains "contract". A decision the user calls permanent, worded differently, can expire after 90 days without a read.

Tier affects more than deletion. It sets how fast a memory fades in ranking. With the defaults, a memory last updated 30 days ago keeps 94% of its score in `T1`, 79% in `T2` and 55% in `T3`. Demoting a stale memory therefore also moves it down in `recall`.

## What Changes

- **New MCP tool `tier`.** `action: "set"` puts a memory in a named tier, up or down, with a required `reason`. `action: "release"` hands it back to the automatic rules.
- **A set tier is held.** Only `tier` or `bhgbrain tier` changes it. Reads do not promote a held memory.
- **The brain does not overwrite or delete a held memory on its own.** When new text would have been merged into it, or would have deleted it as a correction, the text is stored as a separate memory and the result names the held one in `similar_held_id`. The agent decides what to do with the two. Distillation does not consume held memories either.
- **Overrides are visible and audited.** `recall` and `search` show `tier_held: true`, `memory://{id}` shows when, why and, if the agent said so, which session. The audit log records each change.
- **A restored backup brings its tiers back to the vector store.** Today a restore compares only content, so an old expiry date could stay in the vector store and hide a memory.
- **`bhgbrain tier set` uses the same code**, and `bhgbrain tier release` is added. Today the command does not update the vector store. Reproduced: a memory set to `T0` disappeared from semantic recall on its old expiry date, because nothing had read it in between.
- The server instructions tell the model when to use the tool.

Deletion rules do not change. A demoted memory gets the full lifetime of its new tier from the moment of the call (30 days for `T3`), and cleanup archives a summary before deleting.

## Decisions for the owner

The specs are written to match the recommendations. See design.md for the reasoning.

1. **May an agent use `T0` in both directions without asking?** Recommended: yes. The tool description tells it to make a memory permanent only when the user wants that.
2. **Do `recall` and `search` hits still extend the expiry of a demoted memory?** Recommended: yes. A memory that keeps being returned will not expire, only rank lower. `review` with `action: "archive"` removes one now.

## Capabilities

### New Capabilities
- `agent-tier-override`: how an agent or operator sets a memory's retention tier, how that decision holds against the automatic rules, and how it is shown and recorded.

### Modified Capabilities

## Impact

- **Depends on `fix-tier-on-dedup-merge`**, which must be built first. It settles the tier at commit and makes audit details readable.
- Affected code: `src/storage/sqlite.ts` (one nullable column), `src/storage/index.ts`, `src/storage/payload-mapper.ts`, `src/search/index.ts`, `src/pipeline/index.ts`, `src/pipeline/distillation.ts`, `src/backup/index.ts`, `src/tools/index.ts`, `src/tools/schemas.ts`, `src/domain/schemas.ts`, `src/domain/types.ts`, `src/resources/index.ts`, `src/transport/instructions.ts`, `src/cli/index.ts`.
- Clients: one more tool in every session, 22 in place of 21 (21 in place of 20 with operator tools withheld). `remember` results can carry two new optional fields.
- Near-duplicates: new text about the subject of a held memory is stored beside it. Later notes merge into that new memory, so this adds about one per held memory and subject.
- Upgrade: one `ALTER TABLE` at startup. Every existing memory starts without a hold, including those set earlier with `bhgbrain tier set`, which left no record.
- Rollback: an older version ignores the column and resumes automatic promotion.
- The planned async storage interface (Linear BIG-1278) touches the same code. Whichever lands second rebases.
- Docs: the five READMEs, `CLAUDE.md`, `AGENTS.md`. Minor version bump via `npm version minor`.
- Tracking: Linear BIG-1568, blocked by BIG-1567.
