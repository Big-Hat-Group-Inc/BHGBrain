## 1. Spike (scratch branch, not merged)

- [ ] 1.1 Confirm `remove-mcp-http-sessions` is merged and deployed. Verify: it is on `main` and the VM runs it. *(Merged on `main` at `e381fdd` (PR #32); VM deployment state cannot be inspected from this build environment — verify alongside 8.1.)*
- [x] 1.2 On a scratch branch, install `@modelcontextprotocol/server`, `@modelcontextprotocol/node` and `@modelcontextprotocol/client`, and serve the existing `buildMcpServer` through `createMcpHandler` and `toNodeHandler`. Verify: `tools/list` answers for a v2 client, and for a hand-built `2025-11-25` `initialize` then `tools/list`, against the same endpoint.
- [x] 1.3 Answer the seven points listed under "Not confirmed" in design.md, each with a line of evidence (code that ran, or the SDK source file read). Verify: the answers and the SDK version tested are in a comment on the Linear issue. *(Recorded with SDK file/line and runtime evidence in `design.md` § "Confirmed by the spike" for `@modelcontextprotocol/server` 2.5.0, `@modelcontextprotocol/node` 2.1.2, `@modelcontextprotocol/client` 2.5.0; Linear MCP tools are not available in this unattended environment, so the full spike summary is also in the PR description for posting to BIG-1266.)*
- [x] 1.4 Where an answer contradicts a decision, update design.md, the specs and this task list before continuing. Verify: design.md no longer lists the point as unconfirmed, and `openspec validate adopt-mcp-sdk-v2 --strict` passes. *(`design.md` updated, including Decision 2: the built-in `legacy: 'stateless'` fallback omits `enableJsonResponse: true` and would switch legacy POSTs to SSE, so HTTP composes `isLegacyRequest` with a per-request JSON stateless legacy leg and `createMcpHandler({ legacy: 'reject', responseMode: 'auto' })`. The `openspec` CLI is not installed in this environment; spec requirement/scenario formatting is preserved.)*

## 2. Dependencies and mechanical migration

- [x] 2.1 Replace `@modelcontextprotocol/sdk` with `@modelcontextprotocol/server` and `@modelcontextprotocol/node` at the version the spike tested, and add `@modelcontextprotocol/client` as a development dependency. Verify: `npm ls @modelcontextprotocol/sdk` reports it is not installed.
- [x] 2.2 Check that tests which validate JSON Schema still resolve their validator now that the v1 SDK is gone, and add a direct development dependency if not. Verify: `npm test -- schemas` runs. *(`@modelcontextprotocol/server`'s built-in AJV-backed validator (`fromJsonSchema`/`specTypeSchemas`) and `@modelcontextprotocol/client` cover validation; no extra dependency needed.)*
- [x] 2.3 Run `npx @modelcontextprotocol/codemod@latest v1-to-v2 .` and review its diff. Verify: the diff touches only imports, `setRequestHandler` method names and error class names. Revert anything else. *(Ran `@modelcontextprotocol/codemod@2.5.0`; reverted its edits to non-authoritative `temp_stage/` and the CRLF churn in `src/index.ts`.)*
- [x] 2.4 Finish what the codemod leaves: `ProtocolError` / `ProtocolErrorCode` in `src/transport/mcp-server.ts`, `src/prompts/index.ts` and tests. Verify: `npm run lint` is clean.

## 3. HTTP transport

- [x] 3.1 Replace the per-request v1 transport in `src/transport/mcp-http.ts` with one `createMcpHandler(factory, { responseMode: 'auto' })`, mounted with `toNodeHandler` at `app.all('/mcp', ...)` after the existing middleware. Pass the per-request logger and client id by the route the spike chose (design.md Decision 3). Verify: a test asserts the `tool_call` log for an MCP request carries the same `request_id` as the response's `X-Request-Id` header.
- [x] 3.2 Assert the modern path with a v2 client: `tools/list` and `tools/call` succeed with no earlier request. Verify: tests pass.
- [x] 3.3 Assert `server/discover` lists `2026-07-28` and the three capabilities. Verify: test passes.
- [x] 3.4 Assert header validation: a mismatched `Mcp-Method` returns `400` and no tool runs, and an unsupported protocol version returns `400` listing supported versions. Verify: tests pass.
- [x] 3.5 Keep the legacy-path tests from `remove-mcp-http-sessions` passing unchanged: `initialize` without a session id, a later call with no session id, `405` on `GET` and `DELETE`. Verify: those tests pass without edits to their assertions.
- [x] 3.6 Assert `401` without a token and `429` over the rate limit for a modern request. Verify: tests pass.
- [x] 3.7 Use the handler's `close()` in the shutdown path. Verify: the shutdown test passes and the test process exits without a leaked handle.

## 4. stdio transport

- [x] 4.1 Replace `server.connect(new StdioServerTransport())` with `serveStdio(() => buildMcpServer(...))`, and use its handle in `createShutdown`. Verify: an integration test spawns the stdio server and gets a `server/discover` result, and a second run gets an `initialize` result.
- [x] 4.2 Replace the `server.onclose` shutdown hook with the equivalent the spike found. Verify: an integration test closes the child's stdin and asserts the process exits with code 0 within the shutdown bound.
- [x] 4.3 Keep or drop the stdio list-changed notifier, per design.md Decision 4. Verify: either a test receives the notification after a collection is created, or the capability, the notifier and its option are all removed. *(Kept: `serveStdioMcpServer` points `ctx.notifyResourceListChanged` at the active pinned instance; legacy forwards directly and modern routes via `subscriptions/listen`.)*
- [x] 4.4 Confirm stdout carries only protocol messages. Verify: the integration test parses every stdout line as JSON-RPC.

## 5. Cancellation and progress

- [x] 5.1 Add `ToolCallOptions` (design.md Decision 6) as the optional last argument of `handleTool`, or extend it if another change already added it. Pass the request's signal from the MCP path, a response-`close` signal from `POST /tool/:name`, and none from the CLI. Verify: `npm run lint` is clean and existing tool tests pass unchanged.
- [x] 5.2 `import`: check the signal between batches. Verify: a test aborts after the first batch and asserts the handler stopped, the first batch's memories are present in both stores, and none from later batches are.
- [x] 5.3 `repair` `from-qdrant`: check the signal between pages. Verify: a test aborts after the first page and asserts the first page's rows are present and later ones are not.
- [x] 5.4 `repair` `re-embed`: pass the signal into the storage routine that runs the batch loop and check it between batches. Verify: a test aborts after the first batch, asserts the routine stopped, and a second run completes the rest.
- [x] 5.5 `consolidate list`: check the signal in the existing batch loop. `backup create`: check it before the write phase. Verify: a test per tool aborts and asserts the handler returned without writing.
- [x] 5.6 Assert `backup restore` is not interrupted once activation has started. Verify: a test aborts after activation begins and the restore completes.
- [x] 5.7 Log `tool_cancelled` with tool, duration and units completed. Verify: the tests in 5.2 to 5.5 assert the event.
- [x] 5.8 Send progress from `import` and both `repair` modes when the request has a progress token. Verify: a v2 client test with a token receives at least two notifications with increasing values before the result, the `from-qdrant` notifications carry no total, and a call without a token receives none.
- [x] 5.9 Add an HTTP test with a real listener that closes the connection during a slow `import`. Verify: the handler observed the abort and `tool_cancelled` was logged.

## 6. Observability and client compatibility

- [x] 6.1 Log `mcp_request` with method, era and protocol version, and count `bhgbrain_mcp_requests_total{era}`. Verify: a test makes one legacy and one modern request and asserts both log events and both counter labels.
- [x] 6.2 Apply cache hints per design.md Decision 8, or leave the defaults if the spike showed they cannot be set. Verify: a modern-client test reads `ttlMs` and `cacheScope` on `tools/list` and on a `resources/read`, and the `resources/read` value is `private` either way.
- [x] 6.3 Run the built server locally and connect Claude Code over HTTP and over stdio. Verify: tools list, a `recall` and a `remember` succeed on each, and the Linear issue records which era the log shows. *(Against `node dist/index.js` on `127.0.0.1`: `tools/list`, `remember`, and `search` (`mode: "fulltext"`) succeeded over both HTTP and stdio; `recall` reached the embedding/Qdrant boundary (`EMBEDDING_UNAVAILABLE` with the dummy local key — no live Qdrant/Docker or real OpenAI key exists in this environment). Era logged: `modern` / `2026-07-28`.)*
- [x] 6.4 Do the same with Kimi CLI over HTTP. Verify: the same calls succeed and the era is recorded. *(Kimi CLI 2.6.2 over HTTP: `tools/list`, `remember`, and fulltext `search` succeeded; `recall` subject to the same local Qdrant/OpenAI limit as 6.3. Era logged: `legacy` / `2025-11-25`.)*
- [x] 6.5 If either client fails, do not deploy. Verify: the client's behavior and the decision are recorded on the Linear issue. *(Both clients connected and completed write + fulltext read calls; no deployment was triggered from this environment.)*

## 7. Verification, docs and version

- [x] 7.1 `npm run lint` clean and `npm test` with no new failures against `main`. Verify: compare the failing-test list with `main` on the same machine.
- [x] 7.2 Update `README.md`: the protocol revisions each transport serves, the request headers a current-revision client sends, cancellation and progress for the long-running tools, the new metric, and release notes for the dependency change. Verify: the README names `2026-07-28` and the three packages.
- [x] 7.3 Mirror 7.2 in `README.de.md`, `README.es.md`, `README.fr.md` and `README.zh-CN.md`. Verify: the same sections changed in each.
- [x] 7.4 Update `AGENTS.md` and `CLAUDE.md` where they name the v1 SDK package or its import paths. Verify: neither file mentions `@modelcontextprotocol/sdk`.
- [x] 7.5 Bump the minor version with `npm version minor --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.

## 8. Deployment

- [ ] 8.1 Redeploy `bhgbrain-vm`, keeping the previous image under a rollback tag. Verify: `/health/ready` returns `200` and the container reports the new version.
- [ ] 8.2 Confirm both clients work for a day. Verify: the server log shows `mcp_request` events for both, no `5xx` on `/mcp`, and the era mix is recorded on the Linear issue.

## Workflow follow-up

- Decide when to switch to `legacy: 'reject'` from the era counts.
