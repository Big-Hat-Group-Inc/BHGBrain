## 1. Failing tests

- [ ] 1.1 Add tests with real SQLite, storage and pipeline over the stand-in Qdrant server from `src/storage/payload-refresh.cross-surface.test.ts`, extended with `delete` and a settable score. Cover: merge into `T0`, correction of `T0`, overwrite of one of two `T0` memories at 0.895, identical text with a requested `T0`, expired text stored again, and a raise to `T0` while the vector upsert is pending. Verify: each fails on `main` for the reason given in proposal.md.

## 2. Tier and threshold

- [ ] 2.1 Add `higherTier(a, b)` and a function that returns the stricter update threshold for two tiers to `src/domain/lifecycle.ts`. Verify: unit tests cover all 16 pairs of each.
- [ ] 2.2 Use the stricter threshold in `classifyOperation` (UPDATE, DELETE, corroboration) and in `deterministicFallback`, reading the target's tier from SQLite. A target missing from SQLite is handled as today. Verify: a test per scenario of "Replacing a memory SHALL need the stricter similarity threshold", and one for the fallback. Update existing tests that expected a merge in the changed band, and list them in the pull request.
- [ ] 2.3 Use the higher tier for the replacement memory in the correction branch. Verify: the test from 1.1 passes.

## 3. Commit

- [ ] 3.1 Add `assigned_tier` to `StorageManager.updateMemory` and pass the new text's own tier from both UPDATE branches. In the commit, take the write lock, read the row, settle the tier, and build metadata, the revision and the audit entries from that row. A merge that raises the tier also writes `PROMOTE`. Calls without `assigned_tier` keep the row's tier as they do today. Verify: tests raise and lower the tier while the upsert is pending and assert tier, revision and audit entries.
- [ ] 3.2 Set `payload_synced = 0` when any metadata field of the committed row differs from the payload sent. Verify: a test runs the refresh after 3.1's cases and compares the payload with the row.
- [ ] 3.3 Verify the lock: a test opens a second connection, commits a change to the row just before the commit, and asserts that the merge succeeds with the second connection's tier taken into account.
- [ ] 3.4 Pass `tier_requested` from `handleRemember`. On both NOOP paths, raise the tier when it is set and higher, and renew an expired exact match. Write the row and audit entry in one transaction, and leave `updated_at` alone. Verify: a test per NOOP row of the outcome table in design.md, and a test that imports the same content twice and asserts unchanged tiers.

## 4. Visibility

- [ ] 4.1 Add `retention_tier` to `WriteResult`, to every return in the pipeline, and to `remember`'s output schema and description. Verify: the SDK-client conformance tests pass, and a test per operation compares the result with the stored row.
- [ ] 4.2 Print prior and new tier in `bhgbrain audit` when an entry has them, and add `--json`. Verify: CLI tests for an entry with details, one without, and JSON output.

## 5. Docs, version and deployment

- [ ] 5.1 In `README.md`, correct every place that says how to promote with `remember` (around lines 1542, 2084 and 5068), describe the two rules under deduplication, and update the `remember` result and the `audit` command. Mirror in the four translations. Verify: the same sections changed in all five files.
- [ ] 5.2 `npm run lint` clean and `npm test` with no new failures against `main` on the same machine. Bump with `npm version patch --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.
- [ ] 5.3 Before deploying, count `ADD`, `UPDATE` and `DELETE` audit entries on `bhgbrain-vm` for the last two weeks. After the owner approves the deployment, repeat two weeks later. Verify: both sets of numbers are given to the owner.
- [ ] 5.4 On `bhgbrain-vm`, run `bhgbrain audit --json` with a limit above the number of entries and list those with operation `REVISE`, `prior_tier` `T0` and a lower `new_tier`. This only reads. Verify: the list, or the fact that it is empty, is given to the owner, who decides which memories to set back.
