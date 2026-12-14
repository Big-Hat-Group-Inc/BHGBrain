## Context

`MCP_TOOL_DEFINITIONS` (`src/tools/schemas.ts`) holds 16 tools. Annotations today, with what the code is known to do:

| Tool | Actions | Marked destructive | What the code shows |
|---|---|---|---|
| `recall`, `search` | none | read-only | Reads. |
| `remember` | none | no | Can delete an existing memory: the pipeline returns `DELETE` on invalidation or contradiction (`src/pipeline/index.ts:487-497`) and runs `storage.deleteMemory` (`:366-376`). Nothing is archived (`src/storage/index.ts:335-358`). |
| `import` | none | no | Uses the same pipeline (`src/tools/import.ts:191`). |
| `feedback` | none | no | Records an event. |
| `repair` | none (modes) | no | Rebuilds rows from the vector store, or rewrites vectors from content. |
| `forget` | none | yes | Deletes. |
| `tag` | none (add, remove, pin) | no | Tags and pin state can be re-applied. |
| `collections` | list, create, delete | yes | Delete with `force` removes memories. |
| `category` | list, get, set, delete | yes | Set overwrites, delete removes. |
| `backup` | create, restore, list | yes | Restore replaces both stores. Create prunes older backups. |
| `bootstrap` | start, submit, status, reset | yes | Reset deletes a section's memories. |
| `revisions` | list, revert | yes | Revert overwrites current content. Not confirmed whether the overwritten content is kept as a revision. |
| `review` | list, keep, archive, restore | no | Archive is described as reversible. The tool text says an archived memory keeps only summary and tags and restore creates a stub. Not confirmed. |
| `relate` | add, list, remove | no | An edge can be re-added. |
| `consolidate` | list, merge | no | Merge archives the source memories. Same doubt as `review archive`. |

The specification's wording for `destructiveHint`: "If true, the tool may perform destructive updates to its environment. If false, the tool performs only additive updates." It defaults to true, and it only means something when `readOnlyHint` is false. All annotations are hints, and clients are told to treat them as untrusted unless they trust the server.

Input validation is shared by MCP, REST and the CLI through the Zod schemas in `src/domain/schemas.ts`. `dispatch` in `src/tools/index.ts` switches on the tool name and then the action. A test requires that REST has no tool allow-list of its own (`src/tools/schemas.test.ts:176-192`), and another keeps `MCP_TOOL_NAMES` in step with `dispatch` (`:102-153`).

The CLI reaches several tools through `handleTool`: `category list`, `get` and `set` (`src/cli/index.ts:150-183`), `backup restore` (`:215`) and `repair --re-embed` (`:435`). `repair --dry-run` without `--re-embed` returns before any tool call (`:446-449`), and `repair --from-qdrant` does not use the tool (`:460`). `handleTool` cannot tell the CLI from an MCP caller today.

## Goals / Non-Goals

**Goals:**
- `repair` and `backup restore` are kept off the MCP and REST surface by default. A deployment can turn them on.
- `backup create` stays callable from a session.
- Every annotation is true for every action of its tool, decided from the code and checked by a test.
- The reads a model makes routinely are read-only tools.
- No handler logic changes.

**Non-Goals:**
- Changing what `remember` does. If the owner wants `remember` to be non-destructive, the pipeline has to archive what it replaces. That is a separate proposal.
- Splitting every action into its own tool.
- Renaming existing tools.
- Per-caller permissions. The server has one shared token.
- Removing `restore` or `repair` from the server. The CLI keeps both.
- Limiting how often a session can call `backup create`. See Risks.

## Decisions

1. **Who is calling travels in one tool-call options object.**
   - `handleTool` gains one optional last argument:
     ```ts
     interface ToolCallOptions {
       caller?: 'mcp' | 'rest' | 'cli';   // set by transport code, never from tool input; absent means 'mcp'
       signal?: AbortSignal;
       onProgress?: (p: { completed: number; total?: number; message?: string }) => void;
     }
     ```
   - This change uses `caller`. `confine-backup-restore-path` also uses `caller`, and `adopt-mcp-sdk-v2` uses `signal` and `onProgress`. Whichever is built first adds the interface with all three fields.
   - A call with no options is treated as `'mcp'`, the restricted case.

2. **Part 1: `security.expose_admin_tools`, enforced in `dispatch`, default `false`.**
   - When `false` and the caller is not `'cli'`:
     - `repair` is refused. Over MCP it is also left out of `tools/list`, and a call to it is the unknown-tool protocol error. Over REST it is `INVALID_INPUT`.
     - `backup` accepts `create` and `list`. `restore` returns `INVALID_INPUT` with a message that it is an operator action on this server and the CLI can be used. The listed `backup` schema shows `create` and `list`.
   - The check is in `dispatch`, keyed on the caller and the setting. REST keeps no allow-list of its own, so the existing parity test still holds. The MCP layer asks one function for the tool list for the current config, and uses the same list to recognize tool names.
   - `create` is not withheld. The owner decided on 2026-12-13 that a session should be able to take a backup. Each create still prunes older backups, which is recorded under Risks. Scheduled backups run inside the server and are not tool calls.
   - stdio MCP callers are `'mcp'` and are restricted too. A stdio session is still a model session.
   - Default `false`, decided by the owner on 2026-12-13: operator actions are something a deployment turns on. The cost is a breaking change on upgrade for anyone who relied on restore or repair over MCP or REST.
   - Alternative considered: default `true`, so nothing changes on upgrade, and recommend `false` in the VM guide. Rejected. It leaves the unsafe choice as the default.
   - Alternative considered: withhold `create` as well, because it prunes. Not chosen by the owner.
   - Alternative considered: refuse inside each tool handler without knowing the caller. Rejected. The CLI runs restore and `repair --re-embed` through the same handlers and would be refused too.

3. **Part 2: one rule, and a classification made from the code.**
   - Adopted by the owner on 2026-12-13.
   - Rule: a tool is marked `destructiveHint: true` if any of its actions can remove or overwrite stored content with no way to get it back through the server's own tools. Otherwise `false`.
   - This reads the specification's "destructive updates" as loss that cannot be undone on this surface. It is the reading the existing code comments already use. Under it, `tag` and `relate` stay non-destructive.
   - `remember` and `import` become destructive. That follows from the code cited in Context under this rule, and under the stricter one below.
   - `review`, `consolidate` and `revisions` are decided by task 3.1, which reads what archive, restore and revert keep. The table above marks what is not yet confirmed.
   - Alternative considered: the specification's literal wording, where non-destructive means "only additive updates". Under it every write tool except `feedback` is destructive, and the hint carries no information. Rejected for that reason, not because it is wrong.
   - Alternative considered: leave the annotations alone. Rejected for `remember` and `import`, whose annotation and comment are simply untrue.

4. **The classification is data, and a test reads it.**
   - A table in `schemas.test.ts` lists every tool and action with a class (`read`, `reversible`, `destructive`) and the file and line that justify it. The test computes `readOnlyHint` and `destructiveHint` from the table, compares them with the definitions, and fails when a tool or action is missing.
   - The table is written from the handlers, not from the tool descriptions, and reviewed by a second reader.

5. **Part 3: split out reads for five tools.**
   - New tools: `collections_list`, `category_get`, `revisions_list`, `review_list`, `relate_list`. Each is `readOnlyHint: true`.
   - These are the reads a model needs in the middle of ordinary work. `backup list`, `bootstrap status` and `consolidate list` stay inside their tools: they are rare and operator-driven.
   - The matching read actions are removed from the five write tools. Two ways to do the same thing cost context and invite the model to pick the gated one.
   - `category_get` takes an optional `name`. With a name it returns that category. Without one it lists all categories with previews.
   - Alternative considered: one read-only tool with a `kind` argument. Rejected. Its arguments would be the union of unrelated argument sets.
   - Alternative considered: keep the read actions as well. Rejected, but it is the non-breaking option. The owner approved building the tools and did not rule on this point separately, so the removal follows this design's recommendation and can still be changed before the build.

6. **Part 3 is built whatever the clients in use do today.**
   - Decided by the owner on 2026-12-13.
   - Task 1.1 still checks whether Claude Code and Kimi CLI change their behavior on `readOnlyHint` or `destructiveHint`. It is a baseline for task 6.2, and it tells the owner in advance whether `remember` will start asking for confirmation. It does not gate the build.
   - If neither client acts on annotations, part 3 costs five tools of context and a breaking change for no visible benefit in those clients today. The owner accepted that.

## Risks / Trade-offs

- [Restore and repair vanish from MCP on upgrade] → Decision 2's default. The release notes and the README say how to turn them back on, and that the CLI always has them.
- [A session can still rotate out older backups] → Accepted by the owner's decision to keep `backup create` callable. Each create prunes to `backup.retention.max_count` (30 by default), so 31 calls from one session remove every older backup. A deliberate caller who holds the token can already do worse. The case that matters is a model calling create in a loop. Not mitigated in this change. A minimum interval between tool-called creates would close it and is a small addition if the owner wants it.
- [More confirmation prompts on `remember`] → Only in clients that confirm destructive tools. If that is too noisy, the fix is to make the pipeline archive what it replaces, not to mislabel the tool.
- [The classification is wrong] → It cites code, a second reader reviews it, and the test fails on any tool or action it omits. It cannot check that a cited line means what the table says.
- [Five more tools in every session] → Measured against the ceiling set in `add-server-instructions-and-tool-metadata`.
- [A REST caller uses a removed read action] → `INVALID_INPUT` naming the valid actions. Named in the release notes.
- [Rollback of a freshly written config] → See proposal.md, Impact.

## Migration Plan

1. The owner's decisions are recorded (tasks 1.2 to 1.5, done 2026-12-13). Task 1.1 records what the clients do today, before any code changes what they see.
2. Build part 1 first. It does not depend on the other two.
3. Build parts 2 and 3 after `add-server-instructions-and-tool-metadata`.
4. Update the READMEs, `CLAUDE.md` and the VM guide, bump the minor version.
5. Redeploy `bhgbrain-vm`.

Rollback is a redeploy of the previous image, plus removing `security.expose_admin_tools` from `config.json` if this version wrote that file.
