## Context

`buildMcpServer` (`src/transport/mcp-server.ts`) is the one factory both transports use. It declares capabilities at line 117 and maps domain error codes to JSON-RPC codes in `mcpErrorCodeFor` (lines 49-63).

`ResourceHandler.handle` reports some failures by returning an error envelope instead of throwing: a malformed URI, an unknown scheme, a memory id that is not stored (`src/resources/index.ts:52`, `:70`, `:101`, `:108`). The resource-read handler checks for that envelope (`mcp-server.ts:184`). The prompt handler does not (`src/prompts/index.ts:94-98`), but the only URIs it builds are `memory://inject` and `memory://inject/<hint>`, and that path (`src/resources/index.ts:76-79`) returns a payload or throws. It has no envelope return.

`ctx.notifyResourceListChanged` is assigned only in the stdio branch of `main()` (`src/index.ts:187-191`), inline. Nothing tests that wiring. One test asserts the declaration: `src/transport/mcp-server.test.ts:272-290` builds a server with default options and expects `resources: { listChanged: true }`.

The auth middleware answers `401` in two places (`src/transport/middleware.ts:64` and `:73`) with a JSON envelope and no challenge header.

## Goals / Non-Goals

**Goals:**
- Each fix is correct under both `2025-11-25` and `2026-07-28`.
- No change to any successful response.

**Non-Goals:**
- Delivering `list_changed` over HTTP. See Decision 2.
- OAuth, protected resource metadata, or any change to the token model.
- The move to the v2 SDK. That is `adopt-mcp-sdk-v2`.

## Decisions

1. **`NOT_FOUND` maps to `-32602` (Invalid Params).**
   - `2026-07-28` says servers MUST return `-32602` for a resource that does not exist and MUST NOT send `-32002`. Clients on the current revision are told to accept both. `-32602` is also the code this server already uses for an unknown tool and an unknown prompt.
   - Alternative considered: `-32002` now, `-32602` at migration. Rejected. It is one more behavior change for clients, and the current revision forbids `-32002`.
   - `mcpErrorCodeFor` stays in `mcp-server.ts` and is exported. It is not moved into `src/errors/`, which REST and the CLI share and which should not import the MCP SDK.

2. **Declare `resources.listChanged` only where it is delivered.**
   - `buildMcpServer` gains an option, `resourceListChanged` (default `false`). stdio passes `true`. HTTP passes nothing and declares `resources: {}`.
   - The existing test that expects `listChanged: true` from default options is changed to pass the option, and a second case asserts the default.
   - The stdio server construction (build the server with the option, assign the notifier) moves out of `main()` into a small exported function. A test then builds it, triggers a collection change, and asserts the notification is sent. Today nothing covers that path.
   - Alternative considered: deliver it over HTTP by calling `sendResourceListChanged()` on every live session's server. Rejected. It only reaches clients holding the `GET` stream, and `remove-mcp-http-sessions` removes both the sessions and that stream.

3. **The `session-context` prompt checks for an error envelope. This is hardening.**
   - `buildSessionContextResult` checks `isErrorEnvelope(payload)` and throws `McpError` with `mcpErrorCodeFor(code)`, as the resource-read path does.
   - The inject path does not return envelopes today, so the only way to test the branch is a resource handler double that returns one. The test says so in a comment. It guards the handler's contract, not a reachable failure.
   - Alternative considered: leave it alone. Reasonable. It is included because it is three lines, and it makes the two callers of `resources.handle` treat its return value the same way.

4. **`WWW-Authenticate` on both `401` paths.**
   - Missing header: `WWW-Authenticate: Bearer realm="bhgbrain"`.
   - Token sent and rejected: `WWW-Authenticate: Bearer realm="bhgbrain", error="invalid_token"`.
   - No `resource_metadata` parameter. The server is not an OAuth resource server and must not advertise metadata it does not serve.
   - The JSON body is unchanged.

5. **SDK to `^1.32.2`, inside the v1 line.**
   - Read the v1 release notes for 1.31.0 through 1.32.2 before bumping, and note anything that touches `StreamableHTTPServerTransport`.
   - Use `npm install @modelcontextprotocol/sdk@^1.32.2` so the lockfile moves with it.

## Risks / Trade-offs

- [A client depends on `-32600` for a missing resource] → Unlikely, since that code was never correct. Named in the release note.
- [An HTTP client relied on the declared `listChanged`] → It never received a notification, so nothing it could observe is removed.
- [The challenge header changes how a client reacts to a bad token] → Some MCP clients start an OAuth discovery flow on `401`. They do that with or without this header, since the header carries no metadata pointer. Task 4.3 checks what Claude Code and Kimi CLI show for a wrong token before and after.
- [The SDK bump changes transport behavior] → The transport tests in `src/transport/http.test.ts` must pass unchanged. If they do not, hold the bump and record why on the Linear issue.

## Migration Plan

1. Land the fixes and the SDK bump with tests.
2. Update the READMEs, bump the patch version.
3. Redeploy `bhgbrain-vm` with the next release. No config change.

Rollback is a redeploy of the previous image.
