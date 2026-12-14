## Why

A memory server is only useful if the model knows when to read from it and when to write to it. BHGBrain gives the model very little to go on. See findings F-9 and F-10 in `docs/mcp-eval-2026-12-13.md`.

- **The server sends no instructions (F-9).** MCP lets a server return an `instructions` string, which clients commonly place in the model's context. `buildMcpServer` sets none (`src/transport/mcp-server.ts:115-118`). Guidance on when to recall and remember has to be written into each client's own configuration.
- **Two similar tools are hard to tell apart (F-10).** `recall` is "Retrieve relevant memories by semantic similarity to a query." `search` is "Search memories using semantic, fulltext, or hybrid search modes." Neither says when to choose it.
- **Several descriptions are one short line (F-10).** `forget` (31 characters), `tag` (33), `backup` (40) and `collections` (43) do not say what they return or when to use them.
- **Namespace defaults differ between tools and nothing says so.** `remember` and `recall` default to the `global` namespace. `bootstrap` and `import` default to `profile`. A model that imports a profile and then recalls with defaults looks in the wrong place.
- **Only three of 16 tools declare an output schema (F-10).** Every tool returns `structuredContent`. Only `remember`, `recall` and `search` say what shape it has, so a client cannot validate or type the rest.

## What Changes

- The server returns an `instructions` string on both transports: what BHGBrain is, when to recall, when to remember, how `recall` differs from `search`, and which namespace each tool uses by default.
- Every tool description states what the tool does, when to use it, and what it returns. `recall` and `search` each say when to prefer the other.
- Every tool declares an `outputSchema` that all of its real results satisfy.
- A test calls every tool through a real MCP client, for every distinct result shape, so a schema that a client would reject fails the build.
- The serialized tool list has a size ceiling, enforced by a test.
- README tool reference (all five languages) is updated where descriptions change.

No tool is added, removed or renamed. No input schema changes. No result changes.

## Capabilities

### New Capabilities
- `mcp-model-guidance`: what the server tells a model about itself and its tools: the server instructions, the content each tool description must carry, and the declared shape of each tool's result.

### Modified Capabilities

## Impact

- Affected code: `src/transport/mcp-server.ts` (instructions), `src/tools/schemas.ts` (descriptions and output schemas), a new module under `src/transport/` for the instructions text, tests in `src/tools/schemas.test.ts` and `src/transport/mcp-server.test.ts`.
- Risk this change must not introduce: the MCP SDK client validates a tool's result against its declared output schema and throws on a mismatch (`client/index.js:486-500`). A wrong schema therefore turns a successful call into a client-side error, after the tool has already run. The design's test strategy exists to prevent that.
- Who benefits from output schemas: clients that validate or type results. Whether a given client also shows output schemas to the model is not known, so this proposal does not claim a benefit to the model's planning.
- Context and wire cost: instructions and descriptions go to the model in every session. Output schemas travel in every `tools/list` response. The design sets budgets for all three.
- Relationship to `separate-read-and-write-tool-actions`: that change moves five read actions into new tools. The owner approved it on 2026-12-13, so their descriptions and schema variants move with them. Building this change first means that work is moved, not redone.
- Relationship to `adopt-mcp-sdk-v2`: in the current protocol revision, instructions are returned by `server/discover`. The text and the tool metadata carry over unchanged.
- Docs: `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md` ("MCP Tools Reference"); `CLAUDE.md` if the canonical tool list wording changes. Patch version bump via `npm version patch`.
- Tracking: Linear BIG-1265.
