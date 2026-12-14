## Context

`McpSessionManager` (`src/transport/mcp-http.ts`) creates a `Server` through `buildMcpServer` and a `StreamableHTTPServerTransport` on each `initialize`, stores the pair by session id, and routes later requests by the `Mcp-Session-Id` header. A sweep timer evicts idle entries, `createSession` enforces `max_sessions`, and `handleGet` counts open event streams. Replies are JSON (`enableJsonResponse: true`).

What the v1 SDK (`@modelcontextprotocol/sdk` 1.30.0, as installed) provides, checked in `node_modules`:

- **Stateless mode.** A transport built with `sessionIdGenerator: undefined` does no session management. The type documentation says "If not provided, session management is disabled (stateless mode)" (`server/webStandardStreamableHttp.d.ts:46`).
- **One transport per request.** In stateless mode the transport throws if reused: "Stateless transport cannot be reused across requests. Create a new transport per request." (`server/webStandardStreamableHttp.js:172-177`).
- **Abort on close.** When a transport closes, the protocol layer aborts every in-flight handler's abort controller (`shared/protocol.js`, `_onclose`).
- **Client side.** The v1 SDK client accepts `405` on its `GET` attempt and carries on without a stream.

The existing code already relies on stateless-mode behavior in one place: the comment at `mcp-http.ts` on the sessionless non-initialize `POST` notes that stateless mode skips session validation.

Not yet confirmed by a test in this repository: that a stateless transport answers `initialize` without a session id header, serves a `tools/call` that was never preceded by `initialize`, and ignores a stale `Mcp-Session-Id`. Task 1.1 confirms all three before anything is deleted.

## Goals / Non-Goals

**Goals:**
- No protocol session state in the server.
- No failure mode that depends on how long a client has been quiet, or on a server restart.
- Stay on the v1 SDK and the `2025` protocol revisions. No dependency change.
- Keep the middleware chain in front of `/mcp` exactly as it is.

**Non-Goals:**
- Serving protocol revision `2026-07-28`. That is `adopt-mcp-sdk-v2`.
- Making tool handlers observe cancellation. This change closes the transport on disconnect, which aborts the SDK's signal, but no handler reads that signal yet. `adopt-mcp-sdk-v2` covers handler behavior.
- Delivering notifications over HTTP. There is no stream to deliver them on.
- Any change to stdio. It has one connection per process and no session registry.

## Decisions

1. **One server and one stateless transport per request.**
   - The `POST /mcp` handler builds the server with the request's logger and client id, creates a transport with `sessionIdGenerator: undefined` and `enableJsonResponse: true`, connects them, and hands over the request.
   - Building a `Server` registers seven handlers and allocates no I/O. Task 3.4 measures the cost.
   - Alternative considered: wait and remove sessions as part of the v2 SDK migration. Rejected. That change has unconfirmed API points and a client-compatibility risk of its own. This one removes a known source of failures with code the installed SDK already supports.
   - Alternative considered: keep sessions and raise the idle timeout. Rejected. It keeps every moving part and still drops every client on a restart.

2. **`GET` and `DELETE` answer `405` at the route.**
   - The routes answer directly with `405`, an `Allow: POST` header and a JSON-RPC error body. They do not reach the SDK. In stateless mode the SDK would otherwise open an event stream on `GET` that nothing ever writes to.
   - The `2025` revisions let a server that offers no event stream answer `GET` with `405`.
   - Auth and rate limiting still run first, so an unauthenticated `GET` is `401`, as today.

3. **Close on disconnect, and on completion.**
   - `res.once('close', ...)` closes the transport and the server. This runs both when the response finishes and when the client goes away, so nothing is left referenced after a request.
   - Closing the transport aborts the SDK's handler signal. That is the hook a later change uses for cancellation. Handlers are unchanged here.
   - A close that fails is logged at `warn` and otherwise ignored.

4. **Per-request log context replaces session log context.**
   - The server is built with `requestLogger(req, logger)` and the trusted client id, both already available on the Express request. `session_id` leaves the log schema. `request_id` and `call_id` already identify a call.

5. **Shutdown.**
   - `closeAll()` is removed. The HTTP listener's existing shutdown path already stops accepting connections and bounds how long in-flight requests may run.
   - The module keeps a set of in-flight transports only so shutdown can close them promptly. It has no timer and no cap.

6. **Settings are dropped before validation, not kept in the schema.**
   - The config schema is strict, and the server writes a fully defaulted `config.json` on first boot (`src/config/index.ts:924-925`). So nearly every installed file contains `transport.http.mcp_session` with default values, and deleting the keys from the schema alone would stop those servers from starting.
   - The loader removes `transport.http.mcp_session` from the parsed JSON before the strict validation. If any of the three values differs from its old default, it logs `config_deprecated` once, naming the key. A file holding only the old defaults loads silently.
   - The schema no longer has the keys, so a newly written file does not contain them.
   - Alternative considered: keep the keys in the schema, ignored. Rejected. New installs would keep writing them, the warning could not tell a user's choice from a server-written default, and the keys could then never be removed.
   - Rollback consequence: a `config.json` first written by this version has no `mcp_session` block. The previous version fills in its defaults, so rollback works.

7. **Retired observability, nothing added.**
   - Removed: `bhgbrain_mcp_sessions_active`, `bhgbrain_mcp_sessions_evicted_total`, and the events `mcp_session_opened`, `mcp_session_closed`, `mcp_session_evicted`, `mcp_session_capacity_exceeded`, `mcp_sessions_teardown`, `mcp_stream_requested`, `mcp_stream_closed`, `mcp_stream_refused`.
   - `tool_call` and `tool_error` already record every tool call with its request id. No new event is needed.
   - The `503` for session capacity and the `404` for an unknown session are removed with the registry.

## Risks / Trade-offs

- [A client in use needs the session id or the `GET` stream] → Tasks 4.1 and 4.2 test Claude Code and Kimi CLI against a local build before any deployment. If one fails, stop: do not deploy, and record what the client did on the Linear issue.
- [A stateless transport does not behave as the SDK documents] → Task 1.1 proves the three behaviors in a test before the session manager is touched.
- [Per-request construction adds latency] → Measured in task 3.4. If the median `tools/list` round trip grows by more than 5 ms, hoist the immutable parts out of the per-request path.
- [Clients no longer learn of a restart by losing a stream] → They find out at their next request, which now succeeds. `/health/live` is there for monitoring.
- [This throws away the BIG-1261 fix, merged on 2026-12-13] → Accepted. That fix made sessions safe for connected clients. This removes the thing that needed making safe.

## Migration Plan

1. Prove stateless behavior with a test (task 1.1).
2. Replace the session manager, routes, config and tests.
3. Test Claude Code and Kimi CLI against a local build.
4. Update the docs, bump the minor version.
5. Redeploy `bhgbrain-vm`, keeping the previous image under a rollback tag.

Rollback is a redeploy of the previous image. Clients re-initialize against it and get sessions again. No data is migrated in either direction, and the config file stays loadable by both versions (Decision 6).
