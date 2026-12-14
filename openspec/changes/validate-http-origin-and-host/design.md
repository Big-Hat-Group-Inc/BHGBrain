## Context

`createHttpServer` (`src/transport/http.ts`) registers, in order: request context, response hygiene, compression, the JSON body parser, `/health/live`, then auth, rate limiting and the size limit, then every other route. Nothing reads `Origin` or `Host`.

Whether a request is authenticated depends on one thing: whether a bearer token is configured (`createAuthMiddleware`, `src/transport/middleware.ts:25-81`). The bind address does not decide it. A loopback server can have a token. A non-loopback server can run without one when `security.allow_unauthenticated_http` is set, which is what `BHGBRAIN_ALLOW_UNAUTHENTICATED=true` does in the container (`docker-entrypoint.sh`). The container binds `0.0.0.0` and the repository's compose file publishes it on the host's `127.0.0.1`, so an open container is reachable from a browser on the same machine exactly as a local install is.

A DNS rebinding request reaches the server with the attacker's hostname in `Host`. A `POST` from a browser also carries `Origin`. A same-origin `GET` usually carries no `Origin`. So `Origin` alone does not cover `GET /resource`, and `Host` alone is not what the specification names. An unauthenticated server needs both.

Tests build their config by hand and cast it (`src/transport/http.test.ts:108`), so a setting added to the schema is `undefined` there unless the code defaults it.

## Goals / Non-Goals

**Goals:**
- Meet the specification's `Origin` rule on every route, not only `/mcp`.
- Close the DNS rebinding path into any server that runs without a token, whatever it is bound to.
- Keep every client that works today working without configuration.
- One implementation that survives the SDK v2 migration unchanged.

**Non-Goals:**
- Changing the unauthenticated loopback default. Other local processes can still call a token-less local server. That is the existing trust model for local mode.
- CORS support for browser clients. No `Access-Control-*` headers are added.
- Checking `Host` on an authenticated server by default.

## Decisions

1. **One middleware in the server, not the SDK option.**
   - A single Express middleware covers `/mcp`, `/tool/:name`, `/resource`, `/health*` and `/metrics`. The REST routes are as exposed as `/mcp`, and the SDK's own option does not see them.
   - Alternative considered: set `enableDnsRebindingProtection` on the SDK transport. Rejected. It protects one route, and the v2 entry point has no such option.

2. **Register it first.**
   - Right after the request-context middleware, before compression, body parsing, `/health/live` and auth. A refused request never reaches the token comparison or a handler, and the `403` still carries `X-Request-Id`.

3. **`Origin` rule, always on: absent passes, loopback passes, allow-list passes, everything else is `403`.**
   - Absent: CLI and agent clients send none. The specification's rule is about a header that is "present and invalid".
   - The header is parsed as a URL and its hostname compared exactly against `localhost`, `127.0.0.1` and `[::1]`. A prefix or substring test is wrong: `http://localhost.attacker.example` and `http://127.0.0.1.attacker.example` must be refused. A value that does not parse is refused.
   - `Origin: null` is refused.
   - `security.allowed_origins` is an exact-match list of full origins (`scheme://host[:port]`), default empty.
   - Alternative considered: refuse every present `Origin` unless allow-listed. Rejected. It would break local browser tools for no gain against rebinding.

4. **`Host` rule keyed on whether a token is configured, not on the bind address.**
   - No token configured: `Host` must be `localhost`, `127.0.0.1` or `[::1]`, with any port, or be listed in `security.allowed_hosts`. A missing `Host` header is refused. This applies on every binding.
   - Token configured: `Host` is checked only when `security.allowed_hosts` is non-empty.
   - Why the token and not the binding: an attacker's page cannot present the token, so an authenticated server is not exposed to rebinding. An unauthenticated one is, including the open container published on the host's loopback, which a bind-address rule would miss because the server sees itself bound to `0.0.0.0`.
   - This also avoids breaking an authenticated loopback install that sits behind a proxy and is reached by another name.
   - `security.allowed_hosts` entries are host names without a port. The port is ignored when comparing.
   - Alternative considered: key the rule on a loopback bind address. Rejected for the two reasons above. It was the first draft of this design.

5. **The two health probes are exempt from the `Host` rule.**
   - `/health/live` and `/health/ready` return process and dependency status and no stored data. Orchestrators probe them by IP address, so a `Host` rule would make a healthy unauthenticated container look dead.
   - They are not exempt from the `Origin` rule. A probe sends no `Origin`.

6. **Settings default in code as well as in the schema.**
   - The middleware treats a missing `allowed_origins` or `allowed_hosts` as an empty list, so hand-built test configs and any caller that bypasses the schema get the safe default.

7. **Refusal shape: `403` with the shared error envelope.**
   - Body: `{ "error": { "code": "FORBIDDEN", "message": "...", "retryable": false } }`. `FORBIDDEN` is added to the `ErrorCode` union and mapped to `403` in `ERROR_STATUS`, which is the only exhaustive map over that union.
   - The message says which header was refused and names the setting to change. It does not echo the allow-list.

8. **Observability.**
   - Log `origin_rejected` or `host_rejected` at `warn` with the header value and path.
   - Counter `bhgbrain_http_origin_rejected_total` with a `reason` label (`origin` or `host`).

## Risks / Trade-offs

- [A client sends a non-loopback `Origin`] → It gets `403`. The log names the origin and one config entry fixes it. Task 5.1 checks the clients in use before the VM is redeployed.
- [An open server is reached by a non-loopback name] → `403` until the name is in `security.allowed_hosts`. This is the breaking case named in the proposal. The log line and the README say what to set. Running open on a network is already something the server warns about at startup.
- [An authenticated server has no `Host` check by default] → Accepted. The token is the control. `security.allowed_hosts` is there for operators who want both.
- [Browsers already limit this attack] → Some browsers restrict public pages from reaching loopback addresses. That lowers the risk for their users. It does not remove the specification's requirement, and it is not something the server can rely on.
- [Rollback of a freshly written config] → See proposal.md, Impact.

## Migration Plan

1. Land the middleware, settings and tests.
2. Update the READMEs and the VM guide, bump the patch version.
3. Redeploy `bhgbrain-vm`. Confirm Claude Code and Kimi CLI still connect.

Rollback is a redeploy of the previous image, plus removing the two new keys from `config.json` if this version wrote that file.
