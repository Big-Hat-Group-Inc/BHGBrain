## 1. Prove stateless behavior first

- [x] 1.1 Before deleting anything, add a test in `src/transport/http.test.ts` that mounts a scratch route using a per-request `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` and asserts three things: `initialize` returns `200` with no `Mcp-Session-Id` header, `tools/list` succeeds with no earlier `initialize`, and a request carrying an unknown `Mcp-Session-Id` is served. Verify: all three assertions pass on the installed SDK. If any fails, stop and record the result on the Linear issue.

## 2. Replace the session manager

- [x] 2.1 Replace `McpSessionManager` in `src/transport/mcp-http.ts` with a per-request handler: build the server with `requestLogger(req, logger)` and the trusted client id, create a stateless transport, connect, call `handleRequest`, and close both on the response's `close` event. Verify: the test from 1.1 now runs against the real `/mcp` route and passes.
- [x] 2.2 Answer `GET /mcp` and `DELETE /mcp` with `405`, `Allow: POST` and a JSON-RPC error body, in `src/transport/http.ts`, after the auth and rate-limit middleware. Verify: tests assert `405` and the header with a token, and `401` without one.
- [x] 2.3 Keep a set of in-flight transports and close them from the shutdown path in `src/index.ts`, replacing `mcpSessions.closeAll()`. Verify: the shutdown test passes and the test process exits without a leaked timer or socket.
- [x] 2.4 Assert nothing is retained: after 1,000 sequential requests the in-flight set is empty. Verify: test passes.
- [x] 2.5 Assert disconnect cleanup with a real listener: start a slow tool call, abort the client, and assert the transport's `close` was called. Verify: test passes.
- [x] 2.6 Delete the "MCP session lifecycle bounds" and "MCP session liveness" test blocks and the helpers only they use. Verify: no reference to `McpSessionManager`, `sweepIdleSessions`, `evictOldestIdle` or `openStreams` remains in `src/`.
- [x] 2.7 Keep the security tests: `401` without a token and `429` over the rate limit on `POST /mcp`. Verify: the existing "requires auth before a session is created and applies rate limiting to /mcp" test passes, renamed for the new behavior.

## 3. Configuration and observability

- [x] 3.1 Remove `transport.http.mcp_session` from the schema in `src/config/index.ts`. Add a loader pre-pass that deletes the block from the parsed JSON before strict validation and logs `config_deprecated` once when any value differs from its former default (1,800,000 / 1000 / 60,000). Verify: config tests cover a file with the former defaults (loads, no log), a file with one changed value (loads, one log), and a file without the block.
- [x] 3.2 Assert a first-boot `config.json` has no `mcp_session` block. Verify: a config test reads the written file.
- [x] 3.3 Remove the two session metrics and the session and stream log events. Verify: a search of `src/` for `mcp_session` and `mcp_stream_` finds only the loader pre-pass and its tests.
- [x] 3.4 Measure the `tools/list` round trip before and after (100 local requests each). Verify: both medians are on the Linear issue. If the new one is more than 5 ms slower, hoist the immutable parts out of the per-request path and measure again.
- [x] 3.5 `npm run lint` clean and `npm test` with no new failures against `main`. Verify: compare the failing-test list with `main` on the same machine.

## 4. Client compatibility

- [ ] 4.1 Run the built server locally and connect Claude Code over HTTP. Verify: tools list, a `recall` and a `remember` succeed, and the server log shows the client's `GET /mcp` answered `405` without the client reporting an error.
- [ ] 4.2 Do the same with Kimi CLI, then leave it idle for 35 minutes and call a tool. Verify: the call succeeds and Kimi's log has no "closed unexpectedly".
- [ ] 4.3 Restart the local server while both clients are connected, then call a tool from each. Verify: both calls succeed without reconnecting by hand.
- [ ] 4.4 If any check in 4.1 to 4.3 fails, do not deploy. Verify: the client's behavior and the decision are recorded on the Linear issue.

## 5. Docs and version

- [x] 5.1 Update `README.md`: the HTTP transport section, the endpoint table (`GET` and `DELETE` answer `405`), replace "MCP Session Lifecycle" with a short note that the HTTP transport is sessionless, remove the `mcp_session` settings from the config reference with a note that old files still load, remove the two metrics, and add release notes for the breaking changes. Verify: no README text describes sessions as current behavior.
- [x] 5.2 Mirror 5.1 in `README.de.md`, `README.es.md`, `README.fr.md` and `README.zh-CN.md`. Verify: the same sections changed in each.
- [x] 5.3 Update `AGENTS.md` ("Dual Transport Support") and `CLAUDE.md` where they name `McpSessionManager`. Verify: neither file mentions the removed class.
- [x] 5.4 Update `docs/deploy-azure-vm-tailscale.md` where it mentions sessions or session errors. Verify: the guide has no session troubleshooting left.
- [x] 5.5 Bump the minor version with `npm version minor --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.

## 6. Deployment

- [ ] 6.1 Redeploy `bhgbrain-vm`, keeping the previous image under a rollback tag. Verify: `/health/ready` returns `200` and the container reports the new version.
- [ ] 6.2 Confirm both clients work for a day, including across an idle period longer than 35 minutes. Verify: the server log shows tool calls from both and no `5xx` on `/mcp`, and the result is recorded on the Linear issue.

## Workflow follow-up

- Ask the owner how to close `fix-streaming-session-idle-eviction` (BIG-1261). Its tasks 4.1 to 4.4 are checks on session behavior that no longer exists after 6.1. The repository rule is to archive a change only when every task is checked. The options are to run those checks before this change deploys, or to record them in that change's `tasks.md` as superseded, with the owner's agreement.
- If `bound-qdrant-http-runtime` is archived before this change, add a delta that removes its MCP session requirements.
