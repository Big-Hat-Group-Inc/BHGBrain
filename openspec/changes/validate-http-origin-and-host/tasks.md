## 1. Settings and error code

- [x] 1.1 Add `security.allowed_origins` and `security.allowed_hosts` (string arrays, default `[]`) to the config schema in `src/config/index.ts`, with a comment stating the rule each one feeds. Verify: a config test loads a file without the keys and one with them, and rejects a non-array value.
- [x] 1.2 Add `FORBIDDEN` to the `ErrorCode` union (`src/domain/types.ts`) and map it to `403` in `ERROR_STATUS` (`src/errors/index.ts`). Verify: `npm run lint` passes (the `Record<ErrorCode, number>` type forces the mapping) and the errors unit test covers the new code.

## 2. Middleware

- [x] 2.1 Add `createOriginHostMiddleware(config, logger, metrics)` to `src/transport/middleware.ts` implementing the `Origin` rule. Parse the header as a URL and compare the hostname exactly. Treat a missing `allowed_origins` as empty. Verify: unit tests in `src/transport/middleware.test.ts` cover absent, `http://localhost:5173`, `http://127.0.0.1`, `http://[::1]:8080`, an allow-listed origin, `null`, an unparseable value, `http://localhost.attacker.example`, `http://127.0.0.1.attacker.example` and `http://localhost@attacker.example`.
- [x] 2.2 Implement the `Host` rule in the same middleware, keyed on whether a token is configured (read the same environment variable the auth middleware reads, once, at construction): no token means loopback names plus `allowed_hosts`, port ignored, missing header refused; token means checked only when `allowed_hosts` is non-empty. Treat a missing `allowed_hosts` as empty. Verify: unit tests cover both modes on a loopback bind and on `0.0.0.0`, `Host: [::1]:3721`, a missing `Host`, and an allow-listed name.
- [x] 2.3 Exempt `/health/live` and `/health/ready` from the `Host` rule, not from the `Origin` rule. Verify: a test with no token sends `Host: 10.0.0.12:3721` to both probes and gets their normal answers, and the same request with a foreign `Origin` gets `403`.
- [x] 2.4 Log `origin_rejected` / `host_rejected` at `warn` with the value and path, and increment `bhgbrain_http_origin_rejected_total{reason}`. Verify: unit test asserts the log payload and the counter call.
- [x] 2.5 Register the middleware in `createHttpServer` directly after the request-context middleware. Verify: an `http.test.ts` test shows a refused request still carries `X-Request-Id` and never reaches the auth middleware (no `auth_failed` log, no `401`).

## 3. Route-level tests

- [x] 3.1 In `src/transport/http.test.ts`, with no token, assert `403` for a foreign `Origin` on `POST /mcp`, `POST /tool/recall`, `GET /resource` and `GET /health/live`, and assert the mocked tool and resource handlers were not called. Verify: tests fail on the pre-change code.
- [x] 3.2 Add the rebinding case twice: `GET /resource?uri=memory://list` with `Host: attacker.example:3721` and no `Origin` returns `403` with no token on a `127.0.0.1` config, and returns `403` with no token on a `0.0.0.0` config with `allow_unauthenticated_http` set. Verify: both tests fail on the pre-change code.
- [x] 3.3 Assert an authenticated request with an arbitrary `Host` is served when `allowed_hosts` is empty. Verify: test passes.
- [x] 3.4 Run the existing transport tests. supertest sends `Host: 127.0.0.1:<port>` and no `Origin`, and the hand-built test configs have no `allowed_*` keys. Verify: every existing test in `src/transport/http.test.ts` passes without being edited. If one needs editing, record which and why on the Linear issue.
- [x] 3.5 `npm run lint` clean and `npm test` with no new failures against `main`. Verify: compare the failing-test list with `main` on the same machine.

## 4. Docs and version

- [x] 4.1 Update `README.md`: the two settings in the config reference, a short "Origin and Host checks" paragraph that states the token rule, the new metric, a troubleshooting line for `403` with `FORBIDDEN`, and a release note for the breaking case (an open server reached by a non-loopback name). Verify: the config block in the README matches the schema's shape.
- [x] 4.2 Mirror 4.1 in `README.de.md`, `README.es.md`, `README.fr.md` and `README.zh-CN.md`. Verify: each file has the same new settings and paragraph as `README.md`.
- [x] 4.3 Add a row to the troubleshooting table in `docs/deploy-azure-vm-tailscale.md` for `403 FORBIDDEN`, and a note that `security.allowed_hosts` is optional there because a token is set. Verify: the table is intact.
- [x] 4.4 Bump the patch version with `npm version patch --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.

## 5. Deployment check

- [ ] 5.1 Before redeploying, run the built server locally, once with a token and once without, and connect Claude Code and Kimi CLI each time. Verify: both connect and list tools in both modes, and the server log has no `origin_rejected` or `host_rejected` event. If either client sends an `Origin`, record its value on the Linear issue before deciding how to handle it.
- [ ] 5.2 Redeploy `bhgbrain-vm`. Verify: `/health/ready` returns `200` over the tailnet, both clients reconnect, and `curl -H "Origin: http://attacker.example" http://bhgbrain:3721/health/live` returns `403`.
