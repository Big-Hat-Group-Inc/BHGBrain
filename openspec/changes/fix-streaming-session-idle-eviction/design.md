## Context

`McpSessionManager` keeps one `StreamableHTTPServerTransport` per session in a map with a `lastSeenAt` timestamp. `handlePost` and `handleGet` call `touch()` when a request arrives. An unref'd sweep (`sweep_interval_ms`, default 60 s) evicts any entry whose `lastSeenAt` is older than `idle_timeout_ms` (default 30 min). `createSession` evicts the least-recently-active entry when the map is at `max_sessions`. All of this came from `bound-qdrant-http-runtime` tasks 3.1 to 3.3.

Sessions are created with `enableJsonResponse: true`, so `POST /mcp` answers are plain JSON. The only long-lived response is the standalone event stream a client opens with `GET /mcp`. The SDK transport (`@modelcontextprotocol/sdk` 1.30.0) holds that stream in a private map and writes a `: keepalive` comment to it every 15 seconds. Neither the stream nor the keep-alive writes are visible to `McpSessionManager`, so a session whose client is connected but quiet looks the same as one whose client has gone.

When the sweep evicts such a session, `transport.close()` ends the stream cleanly. The SDK client treats a cleanly ended standalone stream as resumable and retries `GET /mcp` with the old session id. The registry no longer knows the id, so `handleGet` answers `404 Session not found`. After two attempts the client reports `Maximum reconnection attempts (2) exceeded` (BIG-1261).

The production deployment publishes the container on `127.0.0.1:3721` and exposes it with `tailscale serve --tcp 3721`. The server process only ever sees a TCP connection from tailscaled, not from the client.

## Goals / Non-Goals

**Goals:**
- A connected client is never evicted for being quiet.
- Abandoned sessions still expire, and `max_sessions` stays a hard cap.
- Detect the open stream without reading SDK-private state.
- Leave behavior unchanged for clients that never open an event stream.

**Non-Goals:**
- Changing the response for an unknown or evicted session id. `404` is what the MCP specification asks for, and clients are expected to re-initialize on it.
- Stream resumability (an SDK `eventStore`). Nothing in this server sends unsolicited notifications that would need replaying.
- New configuration keys, or new defaults for `transport.http.mcp_session`.
- Working around this in any one client. Any client built on the MCP SDK's default reconnection options behaves the same way.

## Decisions

1. **An open standalone stream makes a session non-idle.**
   - `SessionEntry` gains an `openStreams` count. `sweepIdleSessions` skips an entry while the count is above zero.
   - Alternative considered: raise `idle_timeout_ms`. Rejected. It makes the failure rarer without removing it, and it lengthens the window in which genuinely abandoned sessions stay resident.
   - Alternative considered: refresh `lastSeenAt` from the SDK's keep-alive tick. Rejected. The SDK exposes no hook for it, and reaching into the transport's private fields would break on an SDK upgrade and would need a cast that `no-explicit-any` forbids.
   - Alternative considered: have the server send an MCP `ping` on the stream and count the client's reply as activity. Deferred, see Open Questions. It is the stronger liveness signal but adds a timer, a per-session `Server` handle, and reply-timeout handling for a problem the simpler rule may already solve.

2. **Count the stream from the Express response, not from the SDK.**
   - `handleGet` increments `openStreams` just before handing the request to the transport, and registers a one-shot `close` listener on the response that decrements it. `close` fires whether the client disconnects, the transport closes the stream, or the transport rejects the request outright.
   - A rejected `GET` (for example the SDK's `409 Conflict` for a second stream on one session) therefore raises the count only for the instant between hand-off and response end. It cannot leave a session pinned.
   - The listener captures the `SessionEntry` object, not the session id, so a `close` that arrives after the entry was evicted and removed touches nothing in the registry.

3. **The idle interval restarts when the stream closes.**
   - The `close` listener sets `lastSeenAt` to the current time when it decrements the count. A client that disconnects without `DELETE /mcp` is evicted one full `idle_timeout_ms` after the disconnect. Without this, a session that had been streaming for hours would be evicted by the first sweep after its stream dropped, which would turn a brief network blip into a lost session.

4. **Capacity eviction prefers disconnected sessions that have gone quiet.**
   - `evictOldestIdle` first looks for the least-recently-active entry with `openStreams === 0` and no activity for at least `sweep_interval_ms`. If there is none, it evicts the least-recently-active entry overall. The second step keeps `max_sessions` a hard cap even when every resident session is connected.
   - The quiet period matters because "no open stream" does not mean "abandoned". A client that only sends `POST` never opens a stream, and every client is without one between its `initialize` and its first `GET /mcp`.
   - `sweep_interval_ms` (default 60 s) is reused as the quiet period so no configuration key is added. It is far longer than the gap between `initialize` and `GET /mcp`, and far shorter than `idle_timeout_ms`.
   - Alternative considered: prefer any session without an open stream, however recently it was active. Rejected after a prototype with `max_sessions: 2`. A client that had just completed a request was evicted while a quiet connected one stayed, and a new client was evicted by the next `initialize` before it could open its stream, so its `GET /mcp` got `404`. It would also protect half-open streams ahead of live clients.
   - Alternative considered: answer `503` when every session is connected. Rejected. It would let 1000 connected clients lock out every new one, and the existing contract is that a new `initialize` always gets in when at least one session exists.

5. **Log stream requests, closes, and refusals as separate events.**
   - All at `info`, with `session_id`. `mcp_stream_requested` is logged when `handleGet` hands the request to the transport. The `close` listener then logs `mcp_stream_closed` if the response status was `200`, or `mcp_stream_refused` with the `status` otherwise.
   - Refusals need their own event because the request is counted before the transport accepts it. If a `409` logged `mcp_stream_closed`, a client returning while its old stream is half-open would make that stream look closed, which is the exact question task 4.2 asks.
   - Alternative considered: log an "opened" event once `handleRequest` resolves. Rejected. For an accepted stream that promise resolves only when the stream ends.
   - These events are the only way to confirm on the VM that a vanished client's stream is noticed (the session manager has no other view of it), and they make a future report like BIG-1261 a one-line log search.
   - A new gauge was considered and left out: the events answer the operational question, and the metrics registry has a fixed series cap.

## Risks / Trade-offs

- [A half-open connection keeps a session resident] → A client that vanishes without closing its socket only frees its session once the server's side of the connection closes. The SDK's 15-second keep-alive writes mean the stream is never silent, so a dead peer shows up as unacknowledged data and the connection is torn down by TCP. Behind `tailscale serve` that teardown has to propagate from tailscaled's client-side connection to its container-side one. Task 4.2 measures this on the VM. `max_sessions` bounds the damage if it is slow.
- [A network drop can still produce the same client error] → If a client loses its connection and retries while the server still holds its old stream as open, `GET /mcp` gets `409 Conflict`. The SDK client's two retries can both land in that window and end in `Maximum reconnection attempts (2) exceeded`, the same text as BIG-1261. This change does not address that case. The log tells them apart: `mcp_stream_refused` with status `409`, and no `mcp_session_evicted` with reason `idle`. Task 4.3 records what a returning client sees.
- [A connected client now holds a session indefinitely] → That is the intent. The cost is one `Server` and one transport per connected client, the same peak as before, without the churn of rebuilding it every 31 minutes.
- [Tests need a real listener] → The new tests cannot use supertest for the stream itself. They bind `app.listen(0)`, hold the stream with `fetch` and an `AbortController`, and must close both in `afterEach` so no socket or sweep timer leaks into later tests (the leak the existing `buildTrackedApp` helper was written to prevent).

## Migration Plan

Code-only change; no data, schema, or configuration migration.

1. Land the session-manager change and tests.
2. Update the five READMEs and bump the patch version.
3. Redeploy `bhgbrain-vm` (`docker compose up -d --build bhgbrain`).
4. Leave Kimi CLI connected and idle for more than 35 minutes and confirm no failure is reported (task 4.1).
5. Run the dead-client check (task 4.2) and record the detection time, then the returning-client check (task 4.3).

Rollback is a redeploy of the previous image. Sessions are in memory only, so clients re-initialize either way.

## Open Questions

- Does a client that drops off the tailnet without closing its socket cause the tailscaled-to-container connection to close, and how long does that take? Task 4.2 answers this. If the stream never closes, the follow-up is the server-initiated `ping` from Decision 1: ping connected sessions that have been quiet for a set interval, and let a session whose client does not reply fall back to ordinary idle eviction.
