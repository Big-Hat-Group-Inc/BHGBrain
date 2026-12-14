## Context

See proposal.md for why. This design assumes `remove-mcp-http-sessions` has landed: `POST /mcp` builds a fresh v1 server and stateless transport per request, `GET` and `DELETE` answer `405`, and there is no session registry.

**Code as it will be then.** `buildMcpServer` (`src/transport/mcp-server.ts`) builds a low-level `Server` with hand-written JSON Schema tool definitions and seven `setRequestHandler(Schema, ...)` calls. stdio connects one such server to a `StdioServerTransport` and sets `server.onclose = () => shutdown('transport-close')` (`src/index.ts:213-215`). Errors use `McpError` and `ErrorCode`. `handleTool(ctx, toolName, args, clientId, requestLogger)` is the one entry point for MCP, REST and the CLI.

**Where the long-running work is.**

- `import`: batches in `src/tools/import.ts` (the loop at line 167).
- `repair`, default mode `from-qdrant`: a paged loop in the handler (`src/tools/index.ts:1294-1361`). The total is not known in advance.
- `repair`, mode `re-embed`: the batch loop is inside the storage layer, called from `handleReembed` (`src/tools/index.ts:1381`).
- `consolidate list`: one page of candidates, processed in concurrent batches under a time limit (`src/tools/index.ts:953-957`).
- `backup create`: a read phase, then a write phase.

**v2 SDK, as read from its documentation on 2026-12-13.**

- Packages: `@modelcontextprotocol/server`, `@modelcontextprotocol/node`, `@modelcontextprotocol/client`. Node 20+, Zod 4.2+.
- The low-level `Server` is supported, imported from `@modelcontextprotocol/server`. Handlers register by method string: `server.setRequestHandler('tools/list', ...)`.
- HTTP: `createMcpHandler(factory, options)` returns a web-standard handler. The factory returns a `Server` or `McpServer` and is called per request. `toNodeHandler(handler)` from `@modelcontextprotocol/node` adapts it for Express: `app.all('/mcp', (req, res) => void node(req, res, req.body))`.
- Options include `legacy: 'stateless' | 'reject'` (default `'stateless'`) and `responseMode: 'auto' | 'sse' | 'json'` (default `'auto'`). With `'stateless'`, a `2025`-era request is served from a fresh instance and legacy `GET` and `DELETE` answer `405`. With `'json'`, mid-call notifications are dropped.
- stdio: `serveStdio(factory, options)` from `@modelcontextprotocol/server/stdio`, default `legacy: 'serve'`, returning a handle with `close()`.
- Handlers can read `ctx.mcpReq.signal`, `ctx.mcpReq._meta?.progressToken`, and send progress with `ctx.mcpReq.notify(...)`.
- `createMcpHandler` does no token, `Origin` or `Host` checking.
- On `2026-07-28` responses the SDK always sends `ttlMs` and `cacheScope`, defaulting to `0` and `'private'`.
- `McpError` is `ProtocolError`. `ErrorCode` is `ProtocolErrorCode`.
- A codemod exists: `npx @modelcontextprotocol/codemod@latest v1-to-v2 .`

**Confirmed by the spike (tasks section 1, 2026-12-14).** Tested with `@modelcontextprotocol/server` 2.5.0, `@modelcontextprotocol/node` 2.1.2 and `@modelcontextprotocol/client` 2.5.0, both by reading the installed SDK source and by running `buildMcpServer`'s handlers behind `createMcpHandler`/`toNodeHandler` against a v2 `Client`, a real v1 `Client` (1.32.2) and hand-built HTTP requests:

1. **Low-level `Server` handler `ctx`: yes.** `Protocol.setRequestHandler(method, handler)` passes `(request, ctx: ServerContext)` (`@modelcontextprotocol/server/dist/mcp-D9M_zza4.d.mts:2350`). `ctx.mcpReq.signal` (`:1979`), `ctx.mcpReq._meta?.progressToken` and `ctx.mcpReq.notify(...)` (`:2000`) are all present and worked at runtime (progress notifications arrived on the v2 client before the result).
2. **Express request in the factory: not directly.** `McpRequestContext` (`createMcpHandler-lAOIDVWM.d.mts:206-224`) exposes `{ era, authInfo?, requestInfo?: Request }`, where `requestInfo` is the web-standard `Request` built by `toWebRequest` (`@modelcontextprotocol/node/dist/index.mjs:383-422`), not the Express `Request`; a server-generated `X-Request-Id` lives on `res`, not `req.headers`. Per Decision 3's fallback, an `AsyncLocalStorage` scope in the Express route carries `{ logger, clientId, signal }` into the factory. `toNodeHandler` (`@modelcontextprotocol/node/dist/index.mjs:299-309`) aborts `request.signal` on `res` `'close'` before completion, which aborts `ctx.mcpReq.signal` on both the modern leg (`PerRequestHTTPServerTransport`, `mcp-CmoAeoeF.mjs:159-163`) and the legacy leg (`index.mjs:871`).
3. **stdio close under `serveStdio`: no handle callback.** `StdioServerHandle` exposes only `close()`, and `serveStdio` overwrites `transport.onclose` (`@modelcontextprotocol/server/dist/stdio.mjs:568-574`). Per Decision 4's fallback, shutdown listens for `'end'`/`'close'` on `process.stdin` (the same events `StdioServerTransport.start()` subscribes to at `stdio.mjs:73-77`).
4. **`resultType`: added by the SDK.** The 2026-era codec's `stampResultType` (`@modelcontextprotocol/server/dist/src-DVkcFPAa.mjs:3775-3780`) stamps `resultType: "complete"` on every result that omits it (verified on the wire for `server/discover`, `tools/list` and `tools/call`); the 2025-era codec never emits it.
5. **`instructions`:** `ServerOptions.instructions?: string` (`mcp-D9M_zza4.d.mts:3029`), unchanged from v1.
6. **`cacheHints`:** `ServerOptions.cacheHints?: Partial<Record<CacheableResultMethod, CacheHint>>` (`mcp-D9M_zza4.d.mts:3057`) is supported on the low-level `Server`, where `CacheableResultMethod` is `'tools/list' | 'prompts/list' | 'resources/list' | 'resources/templates/list' | 'resources/read' | 'server/discover'` and `CacheHint` is `{ ttlMs?: number; cacheScope?: 'public' | 'private' }`. Verified on the wire (`ttlMs: 300000, cacheScope: 'public'` on `server/discover`). Note: the v2 `Client` prefetches and caches `tools/list` per `ttlMs`.
7. **Factory era: yes.** `McpRequestContext.era: 'legacy' | 'modern'` (`createMcpHandler-lAOIDVWM.d.mts:216`) is passed by both `createMcpHandler` (`index.mjs:857,1167`) and `serveStdio` (`stdio.mjs:401`). Verified at runtime for both eras.

**Additional spike finding — legacy HTTP response framing.** `createMcpHandler`'s built-in `legacy: 'stateless'` fallback (`createLegacyStatelessFallback`, `index.mjs:852-920`) constructs `WebStandardStreamableHTTPServerTransport` *without* `enableJsonResponse: true`, so legacy POSTs answer with `text/event-stream` frames rather than the `application/json` bodies `remove-mcp-http-sessions` shipped (`enableJsonResponse: true`). Task 3.5 requires the legacy tests to pass without editing their assertions (`res.body.result`). Decision 2 is therefore refined to the SDK's documented hand-wired composition (`createMcpHandler-lAOIDVWM.d.mts:412-428`): `isLegacyRequest(request, parsedBody)` routes claim-less 2025-era POSTs to a per-request `WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` (byte-identical legacy behavior, including disconnect abort and `405` on GET/DELETE), and everything else to `createMcpHandler(factory, { legacy: 'reject', responseMode: 'auto' })`, which owns all modern serving and validation-ladder rejections. A real v1 `Client` and hand-built `2025-11-25` requests both verified against this composition.

## Goals / Non-Goals

**Goals:**
- Serve `2026-07-28` clients and `2025`-era clients from one endpoint on each transport.
- Keep `buildMcpServer` as the single factory for both transports.
- Keep the existing middleware chain in front of `/mcp` unchanged.
- Make cancellation real for the long-running tools, in the places their loops actually are.

**Non-Goals:**
- Moving tool definitions to `McpServer.registerTool` or to Zod.
- `subscriptions/listen`, and `resources.listChanged` over HTTP.
- Elicitation, tasks, or the multi round-trip pattern.
- OAuth, or any change to the token model.
- OpenTelemetry through the SDK.
- Cancelling short tools. A `recall` runs to completion.

## Decisions

1. **Keep the low-level `Server`; change how it is served.**
   - Imports move to `@modelcontextprotocol/server`, and the seven handlers register by method string. The codemod does the mechanical part.
   - Alternative considered: rewrite on `McpServer.registerTool`. Rejected for this change. It would move 16 tool schemas to a schema library at the same time as the SDK changes.

2. **HTTP: `createMcpHandler` with `responseMode: 'auto'`, composed with a stateless JSON legacy leg via `isLegacyRequest`.**
   - One handler is created at startup: `isLegacyRequest(request, parsedBody)` sends 2025-era POSTs to a fresh `WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` per request, and everything else to `createMcpHandler(factory, { legacy: 'reject', responseMode: 'auto' })`. The composed `{ fetch, close }` is mounted with `toNodeHandler` at `app.all('/mcp', ...)`, after the existing middleware, replacing the per-request v1 transport.
   - Why not the built-in `legacy: 'stateless'` fallback: the spike found it omits `enableJsonResponse: true`, switching legacy POST replies from `application/json` to SSE and breaking `remove-mcp-http-sessions`'s unchanged response contract (Task 3.5). The hand-wired legacy leg keeps the exact post-`remove-mcp-http-sessions` wire shape: `application/json`, no session id, `405` on `GET` and `DELETE`, and transport close on disconnect/shutdown.
   - `'auto'` lets a modern request that asked for progress get an event-stream response. The compression filter already declines `text/event-stream`.
   - `legacy: 'reject'` here applies only after `isLegacyRequest` has already routed 2025-era traffic to the legacy leg; it is not a modern-only endpoint. Switching off the legacy leg entirely remains a future decision based on `mcp_request` era counts.

3. **Per-request log context.**
   - If the spike shows the Express request is reachable from the factory, pass `requestLogger(req, logger)` and the client id as today.
   - If not, set them in an `AsyncLocalStorage` in the Express route before calling the Node handler, and read them in the factory.

4. **stdio: `serveStdio(() => buildMcpServer(...))` with the default `legacy: 'serve'`.**
   - Shutdown uses the handle's `close()`.
   - The `server.onclose` hook that triggers shutdown when the client closes the pipe must have an equivalent. Use whatever the spike finds. If `serveStdio` offers none, listen for `end` on `process.stdin`.
   - `resources.listChanged` on stdio stays if the notifier can be wired through `serveStdio` in a few lines. If not, drop the declaration and the notifier together, and say so in the release notes.

5. **Cancellation follows the loops, including the one in storage.**
   - `handleTool` receives an `AbortSignal` through the tool-call options (Decision 6).
   - `import`: check between batches in `src/tools/import.ts`.
   - `repair` `from-qdrant`: check between pages in the handler loop.
   - `repair` `re-embed`: pass the signal into the one storage routine that runs the batch loop, and check between batches there. This is the only storage method that takes a signal.
   - `consolidate list`: check in the existing batch loop, beside its time limit.
   - `backup create`: check before the write phase.
   - A check never falls between the two halves of a dual-store write. Work already committed stays committed. `backup restore` is not cancellable once activation starts.
   - A cancelled call logs `tool_cancelled` with the tool, the duration and the units completed.
   - Sources of the signal: the MCP request's signal on both transports, and for `POST /tool/:name` a signal tied to the response's `close` event. The CLI passes none.
   - If the spike shows the low-level server gets no `ctx`, the MCP path uses the transport-close abort that `remove-mcp-http-sessions` already wires on HTTP, and stdio cancellation moves to a follow-up.

6. **One tool-call options object, shared with two other changes.**
   - `handleTool` gains one optional last argument:
     ```ts
     interface ToolCallOptions {
       caller?: 'mcp' | 'rest' | 'cli';   // set by transport code, never from tool input; absent means 'mcp'
       signal?: AbortSignal;
       onProgress?: (p: { completed: number; total?: number; message?: string }) => void;
     }
     ```
   - `confine-backup-restore-path` and `separate-read-and-write-tool-actions` need `caller`. This change needs `signal` and `onProgress`. Whichever is built first adds the interface with all three fields. The others use it. No change adds its own positional argument.

7. **Progress for `import` and `repair`.**
   - When the request carries a progress token, the MCP path passes an `onProgress` that sends `notifications/progress`. The handlers call it after each batch or page with the count completed.
   - `import` and `re-embed` know their total. `from-qdrant` does not, and sends progress without one, which the protocol allows.
   - No token, no `onProgress`, no notifications.

8. **Cache hints, only if they are cheap.**
   - If the low-level server takes per-operation hints: `tools/list`, `prompts/list`, `resources/list`, `resources/templates/list` and `server/discover` get `cacheScope: 'public'` and `ttlMs: 300000`. They are the same for every caller and change only on upgrade.
   - Everything that returns memory content keeps the SDK default (`private`, `0`).
   - If hints cannot be set on the low-level server, leave the defaults. They are safe.

9. **Era logging.**
   - Each MCP request logs `mcp_request` at `info` with `method`, `era` and the protocol version, and increments `bhgbrain_mcp_requests_total{era}`. Two label values.
   - If the era is not available from the SDK, derive it in the route: a request with the `Mcp-Method` header is `modern`.

10. **Errors.**
    - `McpError` becomes `ProtocolError` and `ErrorCode` becomes `ProtocolErrorCode` in `mcp-server.ts`, `prompts/index.ts` and tests. The numeric codes the server returns do not change.

## Risks / Trade-offs

- [A point in the "not confirmed" list turns out differently] → The spike runs first, on a scratch branch. Decisions 3, 4, 5, 8 and 9 each state their fallback.
- [A client in use fails against the v2 handler] → Tasks 6.3 and 6.4 test Claude Code and Kimi CLI against a local build before any deployment. Their legacy-path behavior should match what `remove-mcp-http-sessions` already proved. If it does not, do not deploy.
- [The v2 API moves between minor releases] → Depend on the minor that was tested and record it on the Linear issue.
- [Cancelling `re-embed` leaves a mix of old and new vectors] → A later `repair` in `re-embed` mode re-scans and completes the rest. Task 5.4 proves that with a test. The cancel log says how far it got.
- [Removing the v1 SDK removes a validator the tests rely on] → Task 2.2 checks the dependency tree and adds a direct development dependency if needed.

## Migration Plan

1. `remove-mcp-http-sessions` is merged and deployed.
2. Spike on a scratch branch. Record the seven answers. Update this file, the specs and the tasks if any answer contradicts a decision.
3. Build. Run the automated legacy-era and modern-era tests.
4. Test Claude Code and Kimi CLI against a local build.
5. Redeploy `bhgbrain-vm`, keeping the previous image under a rollback tag. Watch `mcp_request` for the mix of eras.

Rollback is a redeploy of the previous image. No data or configuration is migrated in either direction.

## Open Questions

- When to switch to `legacy: 'reject'`. Decide from the `mcp_request` era counts after a few weeks of production use.
- Whether to offer `subscriptions/listen` later. Only if a client asks for list-change notifications.
