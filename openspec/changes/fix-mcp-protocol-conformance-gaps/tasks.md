## 1. Error codes

- [x] 1.1 In `src/transport/mcp-server.ts`, map `NOT_FOUND` to `ErrorCode.InvalidParams` in `mcpErrorCodeFor`, export the function, and update its doc comment to cite the `2026-07-28` resources rule. Verify: a test in `src/transport/mcp-server.test.ts` reads a missing `memory://<id>` and asserts code `-32602`, and fails on the pre-change code.
- [x] 1.2 Add tests for the other two branches: a malformed URI returns `-32602`, and an `INTERNAL` envelope returns `-32603`. Verify: tests pass.

## 2. Capability declaration

- [x] 2.1 Add a `resourceListChanged?: boolean` option to `BuildMcpServerOptions` (default `false`) and declare `resources: { listChanged: true }` only when it is set. Verify: change the existing test at `src/transport/mcp-server.test.ts:272` to pass the option, and add a case that builds with default options and asserts `resources` has no `listChanged`.
- [x] 2.2 Move the stdio server construction out of `main()` in `src/index.ts` into a small exported function that builds the server with `resourceListChanged: true` and assigns `ctx.notifyResourceListChanged`. Verify: `main()` calls it, and `npm run lint` is clean.
- [x] 2.3 Add the test the stdio wiring never had: build the stdio server through that function with an in-memory transport pair, create a collection through the tool path, and assert the client receives `notifications/resources/list_changed`. Verify: the test passes, and fails if the notifier assignment is removed.
- [x] 2.4 Assert the HTTP `initialize` result has `capabilities.resources` without `listChanged`. Verify: a test in `src/transport/http.test.ts` passes.

## 3. Authentication challenge

- [x] 3.1 In `createAuthMiddleware` (`src/transport/middleware.ts`), set `WWW-Authenticate: Bearer realm="bhgbrain"` on the missing-header `401` and `Bearer realm="bhgbrain", error="invalid_token"` on the wrong-token `401`. Verify: tests in `src/transport/middleware.test.ts` assert both header values and that neither contains `resource_metadata`.
- [x] 3.2 Add an `http.test.ts` assertion that an unauthenticated `POST /mcp` returns the header. Verify: the test passes, and the existing "rejects tool calls without or with invalid auth" test still passes.

## 4. Prompt hardening

- [x] 4.1 In `buildSessionContextResult` (`src/prompts/index.ts`), check `isErrorEnvelope(payload)` and throw `McpError` with `mcpErrorCodeFor`. Verify: a test in `src/prompts/index.test.ts` uses a resource handler double that returns a `NOT_FOUND` envelope and an `INTERNAL` envelope and asserts `-32602` and `-32603`. The test carries a comment that the real inject path does not return envelopes today.
- [x] 4.2 Assert the success path is unchanged. Verify: existing prompt tests pass without edits.
- [ ] 4.3 With a deliberately wrong token, note what Claude Code and Kimi CLI show the user before this change and after it. Verify: both observations are on the Linear issue. If either client's message gets worse, drop the `error` parameter and keep the bare `Bearer` challenge.

## 5. SDK update

- [ ] 5.1 Read the `@modelcontextprotocol/sdk` release notes for 1.31.0 through 1.32.2 and list anything that touches `StreamableHTTPServerTransport`, `Server`, or error codes. Verify: the list is in a comment on the Linear issue.
- [x] 5.2 Run `npm install @modelcontextprotocol/sdk@^1.32.2`. Verify: `npm ls @modelcontextprotocol/sdk` shows 1.32.2 and `package-lock.json` changed with `package.json`.
- [x] 5.3 Run the transport tests. Verify: every test in `src/transport/http.test.ts` passes without edits. If one fails because of the SDK, revert 5.2 and record the reason on the Linear issue.

## 6. Verification, docs and version

- [x] 6.1 `npm run lint` clean and `npm test` with no new failures against `main`. Verify: compare the failing-test list with `main` on the same machine.
- [x] 6.2 Update `README.md` where it describes resource errors, the `resources` capability and the `401` response. Verify: a search of the README for `listChanged`, `-32600` and `401` shows text that matches the new behavior.
- [x] 6.3 Mirror 6.2 in `README.de.md`, `README.es.md`, `README.fr.md` and `README.zh-CN.md`. Verify: the same passages changed in each.
- [x] 6.4 Bump the patch version with `npm version patch --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.
