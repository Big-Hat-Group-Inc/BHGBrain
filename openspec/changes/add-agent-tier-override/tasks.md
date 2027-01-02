## 1. Before building

- [ ] 1.1 Get the owner's answers to the two decisions in proposal.md. Verify: they are recorded in proposal.md, and design.md, the spec and this list match them.
- [ ] 1.2 Confirm `fix-tier-on-dedup-merge` is on `main`. Verify: `remember` results include `retention_tier`.
- [ ] 1.3 Add failing tests: a memory with `access_count` 20 set to `T2` and read once, and a memory set to `T0` with `bhgbrain tier set` and searched for the first time after its old expiry. Verify: on `main` the first ends in `T1` and the second is not found.

## 2. Storage

- [ ] 2.1 Add the nullable `tier_override` column to the schema and the column migrations in `src/storage/sqlite.ts`, and to row mapping, insert and update. Add `isTierHeld(memory)`, true only when the override's `tier` equals `retention_tier`, and use it everywhere a hold is checked. Verify: tests open a fresh database and one without the column, round-trip a value and `null`, and cover a mismatched tier.
- [ ] 2.2 Add `tier_override` to `toQdrantPayload` and `mapQdrantPayloadToMemoryFields`. Malformed values map to `null`. Verify: the payload round-trip tests cover it.
- [ ] 2.3 Add `StorageManager.setTier` and `releaseTier` as in design.md Decision 9, and the audit operations from Decision 13 with `reason` and `origin` in the details type. Verify: tests for promote, demote, unchanged, set twice (`from_tier` kept), release, release without a hold, `updated_at` unchanged, and an audit insert that fails.
- [ ] 2.4 Verify the payload follows: with the stand-in Qdrant server, set a tier while it refuses requests, bring it back, run the refresh. Verify: tier, expiry, decay eligibility and hold in the payload match SQLite.

## 3. Automatic rules respect a hold

- [ ] 3.1 Skip promotion for held memories in `buildAccessUpdate`. In `recordAccessBatch` and `recordAccess`, apply tier, expiry and review date only if the row's tier and hold are those the update was computed from. Verify: the first test from 1.3 passes, existing promotion tests pass, and a test changes the row from a second connection between read and access update.
- [ ] 3.2 In `classifyOperation`, leave held memories out of the candidates for UPDATE, DELETE and corroboration, allow NOOP on them unless the text is a correction, and report `similar_held_id`. Do the same in `deterministicFallback`. Check the hold again right before a branch acts. Verify: a test per row of the outcome table in design.md, for the normal and the fallback path, and the "next note on the same subject" scenario.
- [ ] 3.3 On NOOP, do not apply a requested tier to a held memory, and renew an expired one in its held tier. Verify: a test for each.
- [ ] 3.4 In the commit of `updateMemory`, keep tier and hold if the row is held by then, and write a revision whatever its tier. Verify: a test sets a tier while the vector upsert is pending and asserts tier, hold, new text, and the old text as a revision.
- [ ] 3.5 In distillation, drop held records when a cluster's records are loaded, check again before archiving, and do not archive sources when the write ended as a NOOP on a held memory. Verify: tests for a held member, a cluster that falls below the minimum, a hold set during the LLM call, and distilled text in the merge range of a held memory.

## 4. Tool and visibility

- [ ] 4.1 Add `TierInputSchema` (`reason` required for `set`, 1 to 500 characters, `origin` as in `remember`) and the `tier` definition with schemas, description and annotations. Update the fixed tool counts in `src/tools/schemas.test.ts` (21 to 22, 20 to 21). Verify: the description, output-schema and size-ceiling tests pass.
- [ ] 4.2 Add the handler and the `dispatch` case, with the warning for pinned memories. Verify: handler tests for every scenario of the "set" and "release" requirements, over MCP and `POST /tool/tier`.
- [ ] 4.3 Add `tier` to the action classification as `reversible` with code references, and add its result variants. Verify: the classification and SDK-client conformance tests pass.
- [ ] 4.4 Add `tier_held` to `recall` and `search` results (including `follow_links` neighbors and results built from a Qdrant payload), `tier_held` and `similar_held_id` to `remember` results, tier and hold to `consolidate list` members, and the override details to `memory://{id}`. Update the output schemas and the `remember` description. Verify: a test for a held and an unheld memory on each.
- [ ] 4.5 Extend `SERVER_INSTRUCTIONS`: add `tier` to the list of tools that take an id, and one sentence on when to use it. Verify: the length test (1,500) passes and a test asserts the text names `tier`.

## 5. Command line

- [ ] 5.1 Route `tier set` through `setTier` with an optional `--reason` (default "set from the command line"), validate the tier, add `tier release`, and show the override in `tier show`. Print the reason in `bhgbrain audit`. Verify: both tests from 1.3 pass, plus CLI tests for the audit entry, an invalid tier and release.

## 6. Recovery

- [ ] 6.1 After a restore activates, set `payload_synced = 0` on every active memory. Verify: a test backs up, demotes a `T0` memory, refreshes the payload, restores, runs the refresh, and asserts that the payload has no expiry and that no embedding was requested.
- [ ] 6.2 Cover holds in restores. Verify: tests restore an image with a hold, and an image whose `memories` table lacks the column.
- [ ] 6.3 Cover `repair` in `from-qdrant` mode. Verify: a test recovers a held memory from its payload with the hold intact.

## 7. Docs, version and deployment

- [ ] 7.1 Update `README.md`: the `tier` tool, a section on overrides under "Tier Lifecycle" that says which reads extend a memory, the promotion section, the new result fields, and the CLI block. Mirror in the four translations. Verify: the same sections changed in all five files.
- [ ] 7.2 Update the tool list and count in `CLAUDE.md`, and the memory model in `AGENTS.md`. Verify: the list matches `MCP_TOOL_DEFINITIONS`.
- [ ] 7.3 `npm run lint` clean and `npm test` with no new failures against `main` on the same machine. Bump with `npm version minor --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.
- [ ] 7.4 After the owner approves, back up and redeploy `bhgbrain-vm`. Verify: demote a scratch memory with five or more reads, recall it and confirm it stays demoted with `tier_held`. Store a similar note and confirm `similar_held_id`. Delete both.
- [ ] 7.5 Update the `bhgbrain-remember` and `bhgbrain-maintenance` skills to use `tier` and to act on `similar_held_id`. Verify: each names the tool and when to use it.
