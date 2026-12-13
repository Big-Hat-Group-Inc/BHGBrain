## Context

Tool definitions are hand-written JSON Schema objects in `MCP_TOOL_DEFINITIONS` (`src/tools/schemas.ts`). Each has `name`, `title`, `description`, `inputSchema` and `annotations`. Three also have `outputSchema`. `buildToolCallResponse` (`src/transport/mcp-response.ts`) puts any object result in `structuredContent` and also serializes it as text. Every handler returns an object, except `remember`, which returns one result or an array and is normalized to `{ results: [...] }` on the MCP path (`src/transport/mcp-server.ts:75`).

A tool's result shape varies in more ways than its `action`:

- Eight tools take an `action` and return a different shape for each.
- `repair` has no `action`. It returns three shapes, by `mode` and `dry_run` (`src/tools/index.ts:1367`, `:1387`, `:1405`).
- `import` returns a preview when `dry_run` is set.
- Some shapes are supersets of others. `collections` create returns `{ ok, namespace, name }` (`src/tools/index.ts:1171`) and delete returns the same plus `deleted_memory_count` (`:1201`).

The SDK client validates results. When a tool has an `outputSchema`, `Client.callTool` throws if the result has no `structuredContent`, and throws if `structuredContent` does not validate (`node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js:486-500`). The server does not validate its own output.

Namespace defaults: `remember` and `recall` default to `global` (`src/domain/schemas.ts:33`, `:58`). `bootstrap` and `import` default to `profile` (`src/tools/bootstrap.ts:20`, `src/tools/import.ts:10`).

`remember` can do more than add. When new content invalidates or contradicts a close existing memory, the write pipeline deletes that memory and stores the new one in its place (`src/pipeline/index.ts:366-376`, `:487-497`).

## Goals / Non-Goals

**Goals:**
- A model that has only the tool list and the instructions can choose the right tool and the right namespace for a memory task.
- Every declared output schema is accepted by a real client for every result the tool can return, and stays that way.
- Bounded growth of what is sent in every session.

**Non-Goals:**
- Renaming tools, splitting tools, or changing annotations. See `separate-read-and-write-tool-actions`.
- Icons, completions, or resource annotations.
- Making the instructions configurable.
- Changing any result or any default. If a handler's output is awkward to describe, the schema describes it as it is. If the namespace defaults are confusing, this change documents them and does not move them.

## Decisions

1. **One instructions text, in its own module, under a size budget.**
   - Budget: 1,500 characters, enforced by a test.
   - It covers, in order: what BHGBrain stores; recall before answering questions that depend on earlier sessions; remember durable facts and decisions, not chatter or secrets; `recall` against `search`; namespace defaults; that a `remember` which corrects an earlier memory can replace it; that destructive actions need the user's request.
   - Draft. Every factual statement in it is checked against the handlers in task 2.1 before it ships:
     > BHGBrain is long-term memory shared across sessions and clients. Before answering a question that depends on earlier sessions, stated preferences, or project decisions, call `recall` with a short natural-language query. Use `search` when you need exact words, a specific search mode, or archived memories. Call `remember` for durable facts, decisions and preferences the user would want in a later session. Do not store transient chatter or secrets. A `remember` that corrects an earlier memory can replace it. `remember`, `recall` and `search` use the `global` namespace unless you pass another. The bootstrap interview and `import` store to `profile`, so pass `namespace: "profile"` to find what they stored. Deleting, restoring a backup, reverting or resetting changes stored data. Do those only when the user asks.
   - Alternative considered: put this guidance in tool descriptions only. Rejected. Guidance about choosing between tools and namespaces belongs above any one tool.

2. **A description standard, checked partly by a test and partly by review.**
   - Each description has: what the tool does, when to use it (and for `recall` and `search`, when to use the other), and what it returns. Action tools name each action.
   - A test checks what a test can: every description is between 80 and 600 characters, and every action tool's description contains each value of its `action` enum.
   - "Says when to use it" and "says what it returns" are judged by a person. Task 3.3 is a written review of all 16 descriptions against their handlers, recorded on the Linear issue.
   - All 16 are reviewed, including the long ones. `consolidate` is already 541 characters and `bootstrap` names only its `reset` action.

3. **Output schemas use `anyOf`, never `oneOf`.**
   - A tool with one result shape gets a plain object schema.
   - A tool with several shapes gets a root of `type: "object"` with `anyOf` holding one branch per shape. The root keeps `type: "object"` because the `2025-11-25` schema and the v1 SDK's validation of tool definitions require it.
   - `oneOf` is wrong here. It demands that exactly one branch match. Result shapes overlap, and branches leave `additionalProperties` open, so a `collections` delete result matches both the create branch and the delete branch. Under `oneOf` that fails validation and the client throws. `anyOf` accepts it.
   - Branches list `required` fields and do not set `additionalProperties: false`, so a handler may add a field without breaking a client.
   - Branches carry a `title` naming the action or mode.
   - Shared fragments (`SEARCH_RESULT_SCHEMA`, `WRITE_RESULT_SCHEMA`) are reused, and new ones are added for memory records, collections, categories, links and backup entries.

4. **Variants, not actions, drive the test.**
   - A table lists, for each tool, every distinct result shape as a named variant with the input that produces it. For action tools that is at least one variant per action. For `repair` it is the three mode and `dry_run` shapes. For `import` it includes the dry-run preview. For `remember` it includes the single-result and multi-result cases.
   - The test fails if a tool has no variant, or if an `action` enum value has none. The non-action variants are listed by hand from the handlers, in task 4.1, and reviewed.

5. **The conformance test goes through a real client.**
   - For every variant, the test connects an SDK `Client` to the built server over an in-memory transport pair, lists tools so the client caches the schemas, and calls the tool. The assertion is that `callTool` resolves.
   - This exercises the exact check that would fail in production: the client's own validator, on the result as the server shapes it, including the `remember` normalization.
   - Alternative considered: validate handler output directly with a JSON Schema library. Rejected. It skips the response shaping, needs a validator the project does not depend on directly, and would not have caught the `oneOf` problem unless written to.

6. **Error results are outside the schema.**
   - An error result has `isError: true` and no `structuredContent`, and the client skips validation for it. The test asserts that for one failing call.

7. **Budgets.**
   - Instructions: 1,500 characters.
   - Each description: 600 characters.
   - The whole serialized `tools/list` result: a ceiling set in task 1.1 at 2.5 times the measured baseline, enforced by a test. If the schemas cannot fit, share more fragments or simplify branches before raising it.

## Risks / Trade-offs

- [A schema rejects a real result and a client throws after the tool ran] → Decisions 3, 4 and 5. The remaining gap is a result shape nobody listed as a variant. Task 4.1's review of every handler's `return` statements is the guard.
- [More context per session] → Decision 7.
- [The instructions state something untrue] → Task 2.1 checks each statement against the code and records the check.
- [Instructions conflict with a client's own memory guidance] → The text states defaults and stays short. Clients that ignore `instructions` are unaffected.
- [The description length test is a weak proxy] → It only stops one-line descriptions coming back. Task 3.3 is the real check.

## Migration Plan

Additive. No client has to change.

1. Land the instructions, descriptions, schemas and tests.
2. Update the READMEs and bump the patch version.
3. Redeploy `bhgbrain-vm` with the next release.

Rollback is a redeploy of the previous image.

## Open Questions

- Whether `recall` should also look in `profile` by default. That would be a behavior change with its own proposal. This change only tells the model where things are.
