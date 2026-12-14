## Why

The HTTP transport keeps one MCP server and one SDK transport per `Mcp-Session-Id`. Around that sit a session registry, an idle sweep, a session cap, eviction rules, open-stream counting and three settings. BHGBrain gets nothing from any of it. See finding F-2 in `docs/mcp-eval-2026-12-13.md`.

- **Sessions hold no state a client depends on.** Every session's server is built by the same factory with the same handlers. All real state is in SQLite and Qdrant. The bootstrap interview keeps its progress in SQLite by namespace.
- **The event stream carries nothing.** Over HTTP, tool replies are plain JSON and no notification is ever sent on the `GET /mcp` stream. It only carries keep-alive comments.
- **The machinery causes failures.** BIG-1261 was a client-visible failure every 31 minutes, caused by expiring sessions that existed only because the protocol offered them. A server restart also invalidates every session.
- **The current protocol revision removed sessions.** `2026-07-28` has no session id, no handshake and no `GET` stream.
- **This does not need the v2 SDK.** The v1 SDK the server already uses has a stateless mode (`sessionIdGenerator: undefined`), with one fresh transport per request. So the session machinery can go now, as a small change, separately from the larger protocol upgrade in `adopt-mcp-sdk-v2`.

## What Changes

- `POST /mcp` is served statelessly. Each request gets a fresh server and transport. `initialize` is answered without creating any server-side state, and no `Mcp-Session-Id` is issued.
- A request that carries a session id from before the upgrade is served. The id is ignored.
- **BREAKING (HTTP):** `GET /mcp` and `DELETE /mcp` answer `405` with `Allow: POST`. The standalone event stream is gone.
- **BREAKING (operations):** the session registry, idle sweep, session cap and stream counting are removed, with their log events (`mcp_session_*`, `mcp_stream_*`) and the metrics `bhgbrain_mcp_sessions_active` and `bhgbrain_mcp_sessions_evicted_total`.
- The settings under `transport.http.mcp_session` leave the config schema. A config file that still contains them loads: the loader drops them before validation, and logs once if any was set to a non-default value. The server no longer writes them.
- When a client disconnects mid-request, the request's transport and server are closed.
- README (all five languages), `AGENTS.md`, `CLAUDE.md` and the Azure VM guide are updated. Minor version bump.

No change to tools, resources, prompts, authentication, rate limiting, the REST endpoints, stdio, or the protocol revision the server speaks (`2025-11-25` and earlier).

## Capabilities

### New Capabilities
- `mcp-sessionless-http`: how the HTTP transport serves MCP requests without protocol sessions, and how it answers the session-era methods.

### Modified Capabilities

## Impact

- Affected code: `src/transport/mcp-http.ts` (the session manager is replaced by a per-request handler), `src/transport/http.ts` (routes), `src/index.ts` (shutdown no longer calls `closeAll`), `src/config/index.ts` (settings removed, loader pre-pass), tests in `src/transport/http.test.ts` and `src/config/index.test.ts`.
- Clients: Claude Code and Kimi CLI must be tested against the new endpoint before the VM is redeployed. Both must work when `GET /mcp` answers `405` and no session id is issued. The v1 SDK client, which the error text Kimi printed suggests it is built on, already handles `405` on that request.
- Operations: `bhgbrain-vm` must be redeployed. Anything that watches the retired metrics or log events needs updating. The deployed VM has no alerting on them.
- Supersedes: the session bounds from `bound-qdrant-http-runtime` tasks 3.1 to 3.3, and the `mcp-session-liveness` behavior from `fix-streaming-session-idle-eviction` (BIG-1261). Neither is in `openspec/specs/` yet. The remaining VM checks on BIG-1261 (tasks 4.1 to 4.4) stop applying once this deploys. How to close that change is a decision for the owner. See tasks "Workflow follow-up".
- Relationship to `fix-mcp-protocol-conformance-gaps`: independent. That change stops HTTP declaring `resources.listChanged`, which a sessionless HTTP transport cannot deliver either.
- Relationship to `adopt-mcp-sdk-v2`: that change builds on this one. After this lands, the v2 move is an SDK and protocol-revision upgrade with no session code left to migrate.
- Docs: `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md` (HTTP transport, endpoint table, "MCP Session Lifecycle", config reference, metrics table), `AGENTS.md`, `CLAUDE.md`, `docs/deploy-azure-vm-tailscale.md`. Minor version bump via `npm version minor`.
- Tracking: Linear BIG-1268.
