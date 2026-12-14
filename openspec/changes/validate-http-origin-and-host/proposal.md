## Why

The HTTP server does not check the `Origin` or `Host` header on any route. The MCP specification says servers MUST validate `Origin` on every incoming connection to prevent DNS rebinding, and MUST answer `403` when a present `Origin` is not acceptable. This holds in the revision the server implements (`2025-11-25`) and in the current one (`2026-07-28`). See finding F-3 in `docs/mcp-eval-2026-12-13.md`.

The gap matters wherever the server runs without a token:

- **Local default.** With no `BHGBRAIN_TOKEN`, the server binds to `127.0.0.1` and skips authentication (`src/transport/middleware.ts:57`).
- **Container run open.** The image binds `0.0.0.0`, the repository's `docker-compose.yml` publishes it on the host's `127.0.0.1`, and `BHGBRAIN_ALLOW_UNAUTHENTICATED=true` runs it with no token (`docker-entrypoint.sh`).

In both, a web page the user visits can use DNS rebinding to make its own hostname resolve to the local machine. The browser then treats the page and the server as the same site, and the page can call `/mcp`, `/tool/:name` and `/resource` to read, change or delete memories. A loopback binding does not stop this.

An earlier design (`adopt-streamable-http-mcp-transport`, "DNS-rebinding options unused") relied on the loopback default and bearer auth. That holds when a token is set. It does not hold when one is not.

When a token is configured, a rebinding page cannot authenticate, so the risk is low. That is the case on `bhgbrain-vm`.

## What Changes

- Every HTTP route rejects a request whose `Origin` header is present and not allowed, with `403` and the standard JSON error envelope. Requests with no `Origin` header, which is every CLI and agent client known today, are unaffected.
- Allowed origins are loopback origins (`http://localhost`, `http://127.0.0.1`, `http://[::1]`, any port) plus any listed in a new `security.allowed_origins` setting. `Origin: null` is rejected. The host is compared exactly, so `http://localhost.attacker.example` is not a loopback origin.
- **When no token is configured**, every route except the two health probes also rejects a request whose `Host` header is not a loopback name or listed in a new `security.allowed_hosts` setting. This holds whatever address the server is bound to. It catches rebinding requests that carry no `Origin`, such as a same-site `GET /resource`.
- **When a token is configured**, the `Host` check runs only if `security.allowed_hosts` is non-empty.
- **BREAKING for one case:** an unauthenticated server that is reached by a non-loopback name (for example an open container reached over a LAN as `http://nas:3721`) answers `403` until that name is added to `security.allowed_hosts`.
- Rejections are logged (`origin_rejected`, `host_rejected`) with the offending value, and counted in a metric.
- README (all five languages) and the Azure VM guide describe the two settings.

No change to authentication. The unauthenticated loopback default stays as it is.

## Capabilities

### New Capabilities
- `http-request-origin-validation`: which `Origin` and `Host` header values the HTTP server accepts, in which authentication modes, and how it answers a request it refuses.

### Modified Capabilities

## Impact

- Affected code: `src/transport/middleware.ts` (new middleware), `src/transport/http.ts` (registration ahead of auth), `src/config/index.ts` (two settings under `security`), `src/domain/types.ts` and `src/errors/index.ts` (a `FORBIDDEN` code), tests in `src/transport/http.test.ts` and `src/transport/middleware.test.ts`.
- Behavior: a browser page from a non-loopback origin can no longer call BHGBrain. An unauthenticated server refuses an unexpected `Host`.
- Compatibility risk: a client that sends a non-loopback `Origin` gets `403` until its origin is added to `security.allowed_origins`. No such client is known. The rejection log names the value.
- Deployment: `bhgbrain-vm` has a token and no host list, so only the `Origin` check applies there. No VM config change is required.
- Rollback: the server writes a fully defaulted `config.json` on first boot. A file first written by this version contains the two new settings, and the previous version's strict schema refuses it. Rolling back such an install means deleting the two keys from the file. A file that existed before the upgrade is not rewritten and is unaffected, which is the case on the VM.
- Relationship to `adopt-mcp-sdk-v2`: the v2 SDK's HTTP entry point (`createMcpHandler`) checks neither header, so this middleware stays the server's own. A separate optional v2 helper for Express allows loopback origins by default. This design uses the same default so behavior does not change if that helper is adopted later.
- Docs: `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md`, `docs/deploy-azure-vm-tailscale.md`; patch version bump via `npm version patch`.
- Tracking: Linear BIG-1262.
