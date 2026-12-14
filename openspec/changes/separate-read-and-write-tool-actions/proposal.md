## Why

Finding F-7 in `docs/mcp-eval-2026-12-13.md` is about what a model session can do to stored data without anyone being asked. It has three parts, and they can be approved separately.

**1. Operator actions are open to every session.**

- `backup restore` replaces both stores. Any session can restore an old backup, which discards everything written since.
- `backup create` prunes old backups after each call, keeping 30 by default (`src/backup/index.ts:153-154`, `src/config/index.ts:188`). Thirty-one calls from any session rotate out every older backup.
- `repair` rewrites vectors or recovers rows across the whole store.

**2. Tool annotations do not match what the tools do.** MCP clients may use `readOnlyHint` and `destructiveHint` to decide when to ask the user.

- `remember` and `import` are marked not destructive, with a comment that says dedup "never discards user data outright". That is not true. When new content invalidates or contradicts a close existing memory, the write pipeline deletes that memory (`src/pipeline/index.ts:366-376`, `:487-497`) through the same storage call `forget` uses, which archives nothing (`src/storage/index.ts:335-358`).
- `review`, `relate`, `consolidate` and `tag` are marked not destructive because what they remove can be put back. For `tag` and `relate` that is so. For `review archive` and `consolidate merge` it is doubtful: the tool descriptions say an archived memory keeps only its summary and tags, and that a restore produces a stub.
- Eight tools mix reads with writes under one `action` argument, so their one annotation cannot be right for both. `collections`, `category`, `backup`, `bootstrap` and `revisions` are marked destructive, which gates their read actions too.

**3. Routine reads have no read-only tool.** Listing collections or reading a category goes through a tool marked destructive.

An honest result of part 2: under any consistent rule, most of this server's write tools are destructive. The annotation then tells a client little, and the useful distinction left is between tools that only read and tools that do not. That is what part 3 provides.

**The owner decided all three parts on 2026-12-13.**

- Part 1: `repair` and `backup restore` are for the command line. `backup create` stays callable over MCP and REST.
- Part 2: the annotation rule in design.md Decision 3 is adopted.
- Part 3: the five read-only tools are built.

Whether the clients in use act on annotations at all is still not known. Task 1.1 records what they do before the build, so task 6.2 can show what changed. It no longer decides whether anything is built.

## What Changes

**Part 1, operator actions**

- New setting `security.expose_admin_tools`, default `false`. When `false`, MCP and REST callers are not offered `repair`, and `backup` accepts `create` and `list` but not `restore`. The CLI is unaffected. Scheduled backups are unaffected.
- **BREAKING:** after upgrade, MCP and REST callers can no longer restore a backup or run `repair` unless the setting is turned on.
- `backup create` stays callable by the owner's decision, so a session can take a backup before risky work. The pruning described above is therefore still reachable from a session. See design.md, Risks.

**Part 2, annotations that match the code**

- One written rule for `destructiveHint`, and a classification of every tool action against the code, with the file and line for each.
- `remember` and `import` become `destructiveHint: true`. Other tools change only where the classification shows the current annotation is wrong.
- A test derives each tool's hints from the classification.

**Part 3, read-only tools for routine reads**

- New read-only tools `collections_list`, `category_get`, `revisions_list`, `review_list` and `relate_list`.
- **BREAKING:** the matching read actions are removed from `collections`, `category`, `revisions`, `review` and `relate`. The CLI is updated in the same change.
- `backup`, `bootstrap` and `consolidate` keep their read actions.

README tool reference (all five languages), `CLAUDE.md` and the Azure VM guide are updated. No handler logic changes: new tools call the code the old actions called.

## Capabilities

### New Capabilities
- `admin-tool-exposure`: whether operator actions that replace or rewrite stored data are offered to MCP and REST callers.
- `mcp-tool-safety-annotations`: the rule that decides each tool's read-only and destructive hints, and the split of tools that lets the read-only hint be true.

### Modified Capabilities

## Impact

- Affected code: `src/tools/schemas.ts` (definitions, annotations, a function that returns the tool list for a given config), `src/domain/schemas.ts` (input schemas), `src/tools/index.ts` (`dispatch`, the exposure check, tool-call options), `src/transport/mcp-server.ts` (lists and recognizes tools per config), `src/cli/index.ts` (passes `caller: 'cli'`, and `category list` / `category get` call the new tool), `src/config/index.ts` (one setting), tests in `src/tools/schemas.test.ts`, `src/tools/index.test.ts` and `src/cli/index.test.ts`.
- Clients: a model reads the tool list at the start of every session, so it adapts without any change. A REST caller that posts a removed read action gets `INVALID_INPUT`. None is known.
- Confirmation prompts: a client that confirms destructive tools will start confirming `remember` and `import`. That is the honest consequence of what `remember` can do. The owner may prefer to change the pipeline so a replaced memory is archived, which is a separate proposal.
- Context cost: part 3 adds five tool definitions to every session.
- Shares the tool-call options object with `confine-backup-restore-path` and `adopt-mcp-sdk-v2`. Whichever is built first introduces it. See design.md Decision 1.
- Rollback: a `config.json` first written by this version contains `security.expose_admin_tools`, and the previous version's strict schema refuses it. Rolling back such an install means deleting that key. A file that existed before the upgrade is not rewritten.
- Relationship to `add-server-instructions-and-tool-metadata`: build that first, or together. Descriptions and output-schema variants for the five read actions then move with them.
- Relationship to `confine-backup-restore-path`: independent. That change limits which file a restore may read. Part 1 here lets a deployment keep restore off the MCP and REST surface.
- Docs: `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md`, `CLAUDE.md`, `docs/deploy-azure-vm-tailscale.md`. Minor version bump via `npm version minor`.
- Tracking: Linear BIG-1267.
