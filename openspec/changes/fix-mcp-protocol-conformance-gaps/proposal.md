## Why

The MCP evaluation (`docs/mcp-eval-2026-12-13.md`) found three small places where the server's answers do not match the protocol, and one dependency that has fallen behind. Each is a few lines.

- **Resource not found uses the wrong error code (F-5).** A read of a resource that does not exist returns JSON-RPC `-32600` (Invalid Request). The current specification requires `-32602`, and the previous one used `-32002`. A client cannot tell "this memory does not exist" from "this request is malformed".
- **`resources.listChanged` is declared but not delivered over HTTP (F-6).** Both transports declare the capability. Only stdio is wired to send the notification. An HTTP client is promised updates it never gets.
- **`401` responses carry no `WWW-Authenticate` header (F-4).** Bearer authentication (RFC 6750) expects the challenge header.
- **The SDK is two minor releases behind its own line (F-1, interim step).** `@modelcontextprotocol/sdk` is at 1.30.0. The v1 line is at 1.32.2 and still receives fixes.

One item is hardening, not a defect. The evaluation's finding F-11 said the `session-context` prompt could return an error payload as context. It cannot today: the prompt only reads `memory://inject`, and that path never returns an error payload. A failure there throws, and the client already gets a proper error. The prompt handler still passes through whatever the resource layer returns without looking at it, unlike the resource-read handler beside it. This change makes the two consistent so a later change to the resource layer cannot introduce the problem.

## What Changes

- A resource read that fails because the resource does not exist returns JSON-RPC error `-32602`.
- The server declares `resources.listChanged` only on the stdio transport, where it sends the notification. HTTP stops declaring it.
- `401` responses include `WWW-Authenticate: Bearer`, with `error="invalid_token"` when a token was sent and rejected.
- The `session-context` prompt treats an error payload from the resource layer as a failure, as resource reads do. No behavior changes today.
- `@modelcontextprotocol/sdk` moves to `^1.32.2`.

No change to tool behavior, to successful responses, or to configuration.

## Capabilities

### New Capabilities
- `mcp-error-and-capability-signaling`: the error codes the MCP surface returns for failed resource reads and prompt requests, and the rule that a declared capability is one the transport delivers.
- `http-bearer-authentication`: how the HTTP server challenges a request that has no valid bearer token.

### Modified Capabilities

## Impact

- Affected code: `src/transport/mcp-server.ts` (`mcpErrorCodeFor`, capability declaration, a new option on `buildMcpServer`), `src/index.ts` (the stdio server construction moves into a small exported function so it can be tested), `src/prompts/index.ts` (`buildSessionContextResult`), `src/transport/middleware.ts` (two `401` responses), `package.json` and `package-lock.json`.
- Tests: `src/transport/mcp-server.test.ts` (one existing test asserts `listChanged: true` with default options and must change), `src/prompts/index.test.ts`, `src/transport/http.test.ts`, `src/transport/middleware.test.ts`, and a new test for the stdio wiring, which has none today.
- Behavior change for clients: a client that matched on `-32600` for a missing resource sees `-32602`. An HTTP client no longer sees `listChanged` in the server's capabilities.
- Relationship to earlier work: `complete-mcp-protocol-surface` (archived) introduced `resources.listChanged` when stdio was the only transport. The HTTP transport came later and inherited the declaration without the wiring.
- What later changes keep and replace: the error code, the capability rule and the challenge header all carry through `remove-mcp-http-sessions` and `adopt-mcp-sdk-v2`. The SDK bump serves until `adopt-mcp-sdk-v2` replaces the package. That change may also drop the stdio notification if the v2 stdio entry point cannot carry it.
- Docs: `README.md` and the four translated READMEs where they list error codes, the `resources` capability, or the `401` response. Patch version bump via `npm version patch`.
- Tracking: Linear BIG-1263.
