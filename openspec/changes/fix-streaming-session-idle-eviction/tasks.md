## 1. Session liveness

- [x] 1.1 Add an `openStreams` count to `SessionEntry` in `src/transport/mcp-http.ts`. In `handleGet`, increment it just before handing the request to the transport and register a one-shot `close` listener on the response that decrements it and refreshes `lastSeenAt`. The listener captures the entry object (not the session id) so a `close` arriving after eviction is a no-op.
- [x] 1.2 Make `sweepIdleSessions` skip entries with `openStreams > 0`.
- [x] 1.3 Make `evictOldestIdle` pick the least-recently-active entry that has no open stream and has been inactive for at least `sweep_interval_ms`, falling back to the least-recently-active entry overall so `max_sessions` stays a hard cap.
- [x] 1.4 Log `mcp_stream_requested` (info, with `session_id`) when `handleGet` hands the request to the transport. In the `close` listener, log `mcp_stream_closed` when the response status is 200, otherwise `mcp_stream_refused` with `status`.
- [x] 1.5 Update the class doc comment and the `mcp_session` comment in `src/config/index.ts` to state the new idle rule and the second use of `sweep_interval_ms`.

## 2. Tests

- [x] 2.1 Add a test helper in `src/transport/http.test.ts` that binds the app with `app.listen(0)`, opens `GET /mcp` with `fetch` and an `AbortController`, and closes the stream and the listener in `afterEach` alongside the existing `closeAll()` cleanup. Return the mock `logger` from `buildApp` so tests can assert on log events.
- [x] 2.2 Session with an open event stream and no requests survives several `idle_timeout_ms` intervals, and a follow-up `tools/list` on it returns 200. Confirm the test fails on the pre-fix code.
- [x] 2.3 After the client aborts the stream, the session is still resident, and it is evicted with reason `idle` once `idle_timeout_ms` has passed since the abort.
- [x] 2.4 A refused second `GET /mcp` (409) does not pin the session: after the first stream closes, the session is evicted on schedule.
- [x] 2.5 Capacity, with `max_sessions: 2` and a third `initialize`:
  - One connected session and one newer disconnected session that has been quiet for longer than `sweep_interval_ms`: the disconnected one is evicted.
  - One quiet connected session and one disconnected session that has just completed a request: the connected one is evicted and the active one still works.
  - Every session connected: the least-recently-active one is evicted and the registry stays at the cap.
  - Two new clients initialize back to back while every resident session is connected: the first can still open its stream (200, not 404).
- [x] 2.6 A client that closes its stream and opens a new one on the same session within `idle_timeout_ms` gets 200, and the session survives past the original deadline.
- [x] 2.7 Log events: an accepted stream logs `mcp_stream_requested` then `mcp_stream_closed`. A refused second `GET /mcp` logs `mcp_stream_refused` with status 409, and no `mcp_stream_closed` while the first stream is open.
- [x] 2.8 The existing "MCP session lifecycle bounds" tests still pass unchanged, including "closes each manager-evicted session's transport exactly once".
- [x] 2.9 `npm run lint` clean; `npm test` shows no new failures.

## 3. Docs

- [x] 3.1 Update `README.md`: the `idle_timeout_ms` config comment, the HTTP transport paragraph that mentions idle closure, and "MCP Session Lifecycle" (idle rule, restart of the interval on stream close, capacity preference), plus the `sweep_interval_ms` comment for its second use.
- [x] 3.2 Mirror 3.1 in `README.de.md`, `README.es.md`, `README.fr.md`, and `README.zh-CN.md`.
- [x] 3.3 Update `AGENTS.md` if it describes the idle rule. (Checked: it does not, so no change.)
- [x] 3.4 Bump the patch version with `npm version patch`.

## 4. Deployment verification (bhgbrain-vm)

> **Status 2026-12-15 — checks target code that no longer exists.** This fix merged
> as `b72cbf0` (v1.34.14) with sections 1–3 complete. `remove-mcp-http-sessions`
> (BIG-1268, PR #32) then deleted the HTTP session machinery these checks verify —
> the session registry, idle sweep, capacity cap, and stream counting are gone, and
> the transport is stateless (`McpHttpHandler`, v1.36.0). The idle-eviction failure
> mode cannot recur, so 4.1–4.4 cannot be run against current code and stay
> unchecked. Their operational intent carries over to `remove-mcp-http-sessions`
> tasks 4.2 (Kimi idle 35 min) and 6.2; dead-client detection there is the
> response-`close` / `request.signal` abort path (tested by its task 2.5). Per
> BIG-1268's Workflow follow-up, closing these tasks is an owner decision: run them
> against the deployed session-based build (v1.34.14, on `bhgbrain-vm` since
> 2026-12-13) before the stateless redeploy, or record them as superseded.

- [ ] 4.1 Redeploy `bhgbrain-vm`. Leave Kimi CLI connected and idle for more than 35 minutes. Kimi reports no "closed unexpectedly", its log has no new `mcp server unavailable server=bhgbrain` entry, and the server log has no `mcp_session_evicted` with reason `idle` for that session.
- [ ] 4.2 Dead-client check: connect a client, then take it off the tailnet without closing its socket (`tailscale down` on the client, or sleep the machine). Record how long until the server logs `mcp_stream_closed`, and confirm `mcp_session_evicted` with reason `idle` follows one `idle_timeout_ms` later. Count only `mcp_stream_closed` as detection, not `mcp_stream_refused`. If the stream never closes, record that on BIG-1261 and open the server-initiated `ping` follow-up described in design.md.
- [ ] 4.3 Returning-client check, as a separate run: drop the client the same way, then bring it back before the server logs `mcp_stream_closed`. Record what the client reports and whether the server logs `mcp_stream_refused` with status 409.
- [ ] 4.4 Confirm a clean client exit (Kimi quit normally) logs `mcp_stream_closed` promptly.
