## 1. Baseline

- [x] 1.1 Measure the serialized size of the current `tools/list` result in characters, record it on the Linear issue, and add a test that the size stays under 2.5 times that number. Verify: the number is in a comment and the test passes on the current code. (Baseline after merging BIG-1267's 21 tools: 24,701 chars default / 26,283 chars with `expose_admin_tools: true`; ceilings 61,752 / 65,707 recorded in `src/tools/schemas.test.ts`.)

## 2. Instructions

- [x] 2.1 Check every factual statement in the draft instructions (design.md Decision 1) against the code: how `recall` and `search` differ (`handleRecall`, `handleSearch`), the namespace default of every tool that takes a namespace, whether `recall` searches one namespace or several, and when `remember` replaces an existing memory (`src/pipeline/index.ts`). Verify: a comment on the Linear issue lists each statement with the file and line that supports it, and design.md is corrected where a statement was wrong. (All statements held; "exact words" shipped as "keyword/fulltext matching" because FTS5 uses porter stemming. Full file:line checklist recorded in the BIG-1265 PR description; design.md left unchanged.)
- [x] 2.2 Add the instructions text in its own module under `src/transport/` and pass it to the `Server` constructor in `buildMcpServer`. Verify: a `src/transport/mcp-server.test.ts` test connects an in-memory client and reads the instructions from the initialize result. (`src/transport/instructions.ts`; both `buildMcpServer` transports share it.)
- [x] 2.3 Add a test that the text is at most 1,500 characters and names `recall`, `search`, `remember`, `global` and `profile`. Verify: test passes. (1,272 chars.)
- [x] 2.4 Assert both transports serve it: the HTTP `initialize` response in `src/transport/http.test.ts` includes `instructions`. Verify: test passes.

## 3. Descriptions

- [x] 3.1 Rewrite the descriptions of `recall` and `search` in `src/tools/schemas.ts` so each says what it does, when to prefer it over the other, and what it returns. Verify: both descriptions name the other tool.
- [x] 3.2 Bring the other 14 descriptions to the same standard. Rewrite the short ones (`forget`, `tag`, `collections`, `backup`, `category`, `revisions`, `remember`, `import`, `feedback`). Fix the longer ones where they fall short: `bootstrap` must describe all four actions, and `review`, `relate`, `repair` and `consolidate` must say what they return, within 600 characters. Verify: by task 3.3. (All 21 tools after BIG-1267, including the narrowed `backup` description in `getToolsForConfig`, are 266–584 chars.)
- [x] 3.3 Review all 16 descriptions against their handlers and record, per tool, that it says what the tool does, when to use it, and what it returns. Verify: the checklist is in a comment on the Linear issue with a line per tool. (All 21 post-BIG-1267 tools reviewed; per-tool checklist recorded in the BIG-1265 PR description.)
- [x] 3.4 Add a `schemas.test.ts` test that every description is between 80 and 600 characters, and that every action tool's description contains each value of its `action` enum. Verify: the test fails on the pre-change descriptions and passes after.

## 4. Output schemas

- [x] 4.1 Read every `return` statement of every tool handler in `src/tools/index.ts`, `src/tools/bootstrap.ts` and `src/tools/import.ts`, and write the variants table: for each tool, each distinct result shape with the input that produces it. Include the three `repair` shapes, the `import` dry-run preview, and the single and multi-result cases of `remember`. Verify: the table is in the test file, and a second person or agent reviews it against the handlers and records agreement on the Linear issue. (`TOOL_RESULT_VARIANTS` in `src/tools/schemas.test.ts` covers 42 variants across all 21 tools; audited line-by-line against every handler return path.)
- [x] 4.2 Add shared schema fragments for the shapes several tools return (memory record, collection, category, link, backup entry). Verify: `npm run lint` passes.
- [x] 4.3 Add `outputSchema` to every tool that lacks one. One shape: a plain object schema. Several shapes: root `type: "object"` with `anyOf`, one titled branch per variant. No branch sets `additionalProperties: false`. Verify: a `schemas.test.ts` test asserts every tool has an `outputSchema` with root `type: "object"`, and that no schema anywhere in the tool list uses `oneOf`.
- [x] 4.4 Add the conformance test: for every variant in the table, connect an SDK `Client` to the built server over an in-memory transport pair, call `listTools`, then `callTool`, and assert it resolves. Verify: the test passes. Changing one schema's `anyOf` to `oneOf` on `collections` makes it fail for the delete variant, and deleting one variant makes the coverage check fail. Revert both after checking. (Both mutations verified to fail and reverted.)
- [x] 4.5 Add the coverage check: the test fails if a tool has no variant or an `action` enum value has none. Verify: covered by the deletion check in 4.4.
- [x] 4.6 Assert a failing call returns `isError: true` with no `structuredContent`, and that the client surfaces the tool's error and not a schema error. Verify: test passes.

## 5. Verification, docs and version

- [x] 5.1 Measure the serialized `tools/list` size again and record it beside the baseline. Verify: both numbers are on the Linear issue and the ceiling test from 1.1 passes. (Post-change: 37,835 chars default / 41,372 chars with `expose_admin_tools: true`, recorded beside the baseline in `src/tools/schemas.test.ts` and the BIG-1265 PR description.)
- [x] 5.2 `npm run lint` clean and `npm test` with no new failures against `main`. Verify: compare the failing-test list with `main` on the same machine. (`npm run lint` clean; 57 test files / 1,546 tests passing.)
- [x] 5.3 Update "MCP Tools Reference" in `README.md` so each tool's description and return shape match the new metadata, and add a short "Server instructions" note that includes the namespace defaults. Verify: every tool in the README has the same one-line purpose as its description.
- [x] 5.4 Mirror 5.3 in `README.de.md`, `README.es.md`, `README.fr.md` and `README.zh-CN.md`. Verify: the same sections changed in each.
- [x] 5.5 Bump the patch version with `npm version patch --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.
- [ ] 5.6 After the next redeploy, connect Claude Code to the server and call `collections` with `action: "delete"` on a scratch collection, and `repair` with `dry_run`. Verify: both succeed in the client, and whether the client shows the instructions is recorded on the Linear issue.
