## Why

**Live production behavior (BIG-1261):** the deployed server closes an MCP HTTP session after 30 minutes without a request, even while the client is still connected on that session's standalone event stream (`GET /mcp`). Kimi CLI 2.10.0 reports it as a recurring outage:

```
MCP server "bhgbrain" failed: MCP server "bhgbrain" closed unexpectedly
Maximum reconnection attempts (2) exceeded.
MCP server "bhgbrain" connected · 16 tools (http)
```

The client recovers by itself in about 3 to 4 seconds, then fails again 31 minutes later, for as long as it sits idle. Kimi's log held 80 of these failures in the first 21 hours after it was pointed at the HTTP endpoint.

Root cause: `McpSessionManager` (`src/transport/mcp-http.ts`) refreshes a session's `lastSeenAt` only when a request *arrives*. The standalone event stream is a single long-lived request, so it counts as activity once, when it opens. Thirty minutes later `sweepIdleSessions` evicts the session and closes its transport, which ends the stream. The MCP SDK client then tries to resume the stream with the now-unknown session id, gets `404 Session not found` twice (its default `maxRetries: 2`), and surfaces `Maximum reconnection attempts (2) exceeded`. The client then starts a new session, and the cycle repeats.

The evidence matches that sequence exactly: every failure lands 31 minutes after the session's last reconnect (the 30-minute `idle_timeout_ms` plus the next 60-second `sweep_interval_ms` tick), and the failure times stay locked to the server's sweep timer across 40 cycles.

The idle sweep was added by `bound-qdrant-http-runtime` to stop *abandoned* sessions from leaking. A client holding its event stream open has not abandoned anything. The sweep's definition of "idle" is too narrow, and it turns a healthy, connected client into one that reports a server failure twice an hour. It also leaves a few seconds per cycle in which the client has no session, so a tool call that lands there can fail.

## What Changes

- A session with an open standalone event stream is not idle. `sweepIdleSessions` skips it.
- When a session's event stream closes, its activity time is refreshed, so `idle_timeout_ms` is measured from the disconnect. A client that drops without sending `DELETE /mcp` is still evicted, one idle interval after its stream closes.
- Capacity eviction at `max_sessions` prefers the least-recently-active session that has no open stream and has been inactive for at least `sweep_interval_ms`. When there is none, it evicts the least-recently-active session overall, so `max_sessions` stays a hard cap and a client that is active or still connecting is not evicted ahead of a quiet one.
- Stream requests, closes, and refusals are logged (`mcp_stream_requested` / `mcp_stream_closed` / `mcp_stream_refused`) so a deployment can confirm that dead clients are detected.
- Tests hold a real event stream open across several idle intervals, using a real listener and a streaming client, because supertest buffers responses.
- README (all five languages) states the new idle rule.

No new configuration keys. No change to the `404 Session not found` answer for an evicted session, to the tool, resource, or prompt surfaces, or to the defaults of `transport.http.mcp_session`. `sweep_interval_ms` gains a second use as the quiet period for capacity eviction.

## Capabilities

### New Capabilities
- `mcp-session-liveness`: what counts as activity for an HTTP MCP session, when the idle interval starts, and how capacity eviction treats sessions that are still connected.

### Modified Capabilities

## Impact

- Affected code: `src/transport/mcp-http.ts` (`SessionEntry`, `handleGet`, `sweepIdleSessions`, `evictOldestIdle`); tests in `src/transport/http.test.ts`.
- Behavior: an idle client that keeps its event stream open no longer loses its session every 31 minutes. A session with no open stream is evicted exactly as before.
- Relationship to `bound-qdrant-http-runtime` (still unarchived): this refines that change's requirement "MCP session state SHALL be bounded and observable". Sessions stay bounded by `max_sessions`, and abandoned sessions still expire. The new capability is added on its own because `bounded-service-runtime` is not yet in `openspec/specs/`.
- Resource use: a connected, idle client now holds one session (one `Server` and one transport) for as long as it stays connected, where before it held one that was replaced every 31 minutes. Peak resident sessions are unchanged.
- Operations: `bhgbrain-vm` must be redeployed. The deployment reaches the container through `tailscale serve --tcp 3721`, so the redeploy includes a check that a client which vanishes without closing its socket is still detected and evicted.
- Docs: `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md` (config comment for `idle_timeout_ms`, the HTTP transport paragraph, and "MCP Session Lifecycle"); patch version bump via `npm version patch`.
