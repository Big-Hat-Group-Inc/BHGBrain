## 1. Decisions and baseline before building

- [ ] 1.1 Record what the clients in use do with tool annotations today. This is a baseline for 6.2 and does not gate the build. With Claude Code and Kimi CLI connected to the current server, note whether either asks for confirmation differently for a tool marked read-only (`recall`), one marked destructive (`forget` on a scratch memory) and one marked neither (`tag`). Check each client's documentation for `readOnlyHint` and `destructiveHint`. Verify: what each client did and what its documentation says are recorded on the Linear issue.
- [x] 1.2 Get the owner's decision on part 1. Decided 2026-12-13: build it, default `false`, and `backup create` stays callable over MCP and REST. Only `repair` and `backup restore` are withheld. Verify: the decision is on the Linear issue.
- [x] 1.3 Get the owner's decision on part 2. Decided 2026-12-13: the rule in design.md Decision 3. Verify: the decision is on the Linear issue.
- [x] 1.4 Get the owner's decision on part 3. Decided 2026-12-13: build the five read-only tools. Removing the moved read actions follows design.md Decision 5 and was not ruled on separately. Verify: the decision is on the Linear issue.
- [x] 1.5 Edit design.md, the specs and this task list to match the three decisions. Verify: `openspec validate separate-read-and-write-tool-actions --strict` passes and nothing in the change describes a rejected option as planned.

## 2. Part 1: operator actions

- [x] 2.1 Add the `ToolCallOptions` interface from design.md Decision 1 as the optional last argument of `handleTool`, or reuse it if another change already added it. Pass `caller: 'mcp'` from `src/transport/mcp-server.ts`, `'rest'` from `POST /tool/:name`, and `'cli'` from every `handleTool` call in `src/cli/index.ts`. Verify: a test per transport asserts the value, and a grep of `src/cli/index.ts` shows no `handleTool(` call without it.
- [x] 2.2 Add `security.expose_admin_tools` (boolean, default `false`) to the config schema. Verify: a config test loads files with and without the key.
- [x] 2.3 In `dispatch`, when the setting is off and the caller is not `'cli'`, refuse `repair` and refuse `backup` with `action: "restore"`, with `INVALID_INPUT`. Verify: tests call `repair` and `backup restore` as `mcp`, as `rest` and with no options, and assert the refusal and that nothing was restored or rewritten. Tests assert `backup create` and `backup list` work for the same three callers.
- [x] 2.4 Add a function that returns the tool list for a config: without `repair`, and with `backup`'s `action` narrowed to `create` and `list`, when the setting is off. Use it for `tools/list` and for recognizing tool names in `tools/call`. Verify: tests assert the listed tools in both states, and that calling `repair` over MCP with the setting off returns the unknown-tool protocol error.
- [x] 2.5 Keep the existing parity tests meaningful: `MCP_TOOL_NAMES` in step with `dispatch`, and REST with no allow-list of its own. Verify: both tests in `src/tools/schemas.test.ts` pass, with an added case for the setting off.
- [x] 2.6 Confirm the CLI is unaffected with the setting off. Verify: CLI tests run `backup restore <file>` and `repair --re-embed` (the two that go through `handleTool`) and both proceed. Do not use `repair --dry-run` alone or `--from-qdrant` for this, since neither reaches the tool.
- [x] 2.7 Confirm scheduled backups are unaffected. Verify: a scheduler test creates a backup with the setting off.

## 3. Part 2: annotations from the code

- [ ] 3.1 Write the classification table in `src/tools/schemas.test.ts`: every tool, every action, a class (`read`, `reversible`, `destructive`) and the file and line that justify it. Settle the three open cases from the code: what `review archive` and `consolidate merge` keep and what `review restore` gives back, and whether `revisions revert` keeps the content it overwrites. Verify: the table is complete, and a second reader checks each cited line and records agreement on the Linear issue.
- [x] 3.2 Add the test that computes `readOnlyHint` and `destructiveHint` from the table under the rule in design.md Decision 3, compares them with `MCP_TOOL_DEFINITIONS`, and fails when a tool or action has no entry. Verify: the test fails on the current annotations for `remember` and `import`.
- [x] 3.3 Change the annotations the test requires, and replace the comment above `remember` that says dedup never discards user data. Verify: the test from 3.2 passes and the comment cites the pipeline lines.

## 4. Part 3: read-only tools

- [x] 4.1 Add input schemas for `collections_list`, `category_get`, `revisions_list`, `review_list` and `relate_list` in `src/domain/schemas.ts`, each holding only the arguments its read uses. Verify: schema unit tests accept the documented arguments and reject extras.
- [x] 4.2 Add the five tool definitions with `readOnlyHint: true`, `openWorldHint: false`, a full description and an output schema, and add them to the classification table as `read`. Verify: `schemas.test.ts` passes, including the description, output-schema and size-ceiling tests from `add-server-instructions-and-tool-metadata` if present.
- [x] 4.3 Add `dispatch` cases that call the existing read code paths. Do not copy handler logic. Verify: a test per new tool compares its result with what the old read action returned for the same fixture.
- [x] 4.4 Make `category_get` list all categories when `name` is omitted. Verify: tests for both forms.
- [x] 4.5 Remove `list` from `collections`, `list` and `get` from `category`, `list` from `revisions`, `list` from `review`, and `list` from `relate`, in the Zod input schemas and the JSON Schemas, with any argument only those actions used. Verify: a test per tool sends the old read action and gets `INVALID_INPUT`.
- [x] 4.6 Update each narrowed tool's description to name the read-only tool that now holds its read. Verify: each description names it.
- [x] 4.7 Update `src/cli/index.ts` so `category list` and `category get` call `category_get`, and check for any other internal caller of a removed action. Verify: a search of `src/` outside tests finds no call that passes a removed action to a narrowed tool, and the CLI tests pass.
- [x] 4.8 Update the tests that used the removed actions. Verify: `npm test -- tools` shows no new failures against `main`.

## 5. Verification, docs and version

- [x] 5.1 `npm run lint` clean and `npm test` with no new failures against `main`. Verify: compare the failing-test list with `main` on the same machine.
- [x] 5.2 Update "MCP Tools Reference" in `README.md`: the setting and how to run operator actions from the CLI, the annotation rule in one paragraph, the new and narrowed tools, and release notes for each breaking change. Verify: the README lists the same tools as the server offers with the default config.
- [x] 5.3 Mirror 5.2 in `README.de.md`, `README.es.md`, `README.fr.md` and `README.zh-CN.md`. Verify: the same sections changed in each.
- [x] 5.4 Update the canonical tool list in `CLAUDE.md` ("MCP surface"). Verify: it lists the same names as `MCP_TOOL_DEFINITIONS`.
- [x] 5.5 Update `docs/deploy-azure-vm-tailscale.md` with the setting and how to run restore and repair from the VM's shell. Verify: the commands in the guide run in the container.
- [x] 5.6 Bump the minor version with `npm version minor --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.

## 6. Deployment

- [ ] 6.1 Redeploy `bhgbrain-vm` with the setting off. Verify: a connected client's tool list has no `repair`, `backup restore` over MCP is refused, and `backup create` over MCP writes a backup.
- [ ] 6.2 Repeat the observation from 1.1 against the deployed server. Verify: which calls each client asked to confirm is recorded on the Linear issue beside the earlier observation.
