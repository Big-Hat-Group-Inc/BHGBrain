## Why

BHGBrain speaks MCP revision `2025-11-25` on the v1 TypeScript SDK. The current revision is `2026-07-28`, and the SDK's stable line is v2. See findings F-1 and F-8 in `docs/mcp-eval-2026-12-13.md`.

- **A current-revision client cannot connect.** The v2 upgrade guide says a server that hands requests to a `StreamableHTTPServerTransport`, or calls `server.connect(new StdioServerTransport())`, "serves 2025-era clients only". Both of this server's transports do that. Today's clients work because they fall back to the old protocol. No date is published for when they stop.
- **The v1 SDK is in maintenance.** It is promised fixes "for at least six months after the v2 release (2026-07-27)". That is a minimum, not an end date, and it runs to about 2027-01-27.
- **Long-running tools cannot be cancelled.** `import`, `repair`, `consolidate` and `backup` keep working after the client goes away. The current revision says a server MUST treat a client disconnect as cancellation of the request.

This change is the protocol and SDK upgrade only. Removing protocol sessions is `remove-mcp-http-sessions`, which runs on the v1 SDK and lands first. After it, nothing session-related is left to migrate.

## What Changes

- **BREAKING (dependency):** replace `@modelcontextprotocol/sdk` with `@modelcontextprotocol/server` and `@modelcontextprotocol/node` (v2). `@modelcontextprotocol/client` is added as a development dependency for tests.
- The HTTP endpoint serves `2026-07-28` requests: version and capabilities per request, `server/discover` answered, the new request headers validated.
- The same endpoint keeps serving `2025`-era clients, statelessly, as it does after `remove-mcp-http-sessions`.
- stdio serves both eras through the SDK's stdio entry point.
- A long-running tool call stops at its next safe point when its client disconnects or cancels. `import` and `repair` report progress when the client asks for it.
- Each MCP request is logged with the protocol era it used (`legacy` or `modern`), so an operator can see when old-protocol clients have gone.
- README (all five languages), `AGENTS.md` and `CLAUDE.md` are updated. Minor version bump.

No change to tools, resources, prompts, their schemas, authentication, rate limiting, or the REST endpoints.

## Capabilities

### New Capabilities
- `mcp-current-revision-support`: which protocol revisions each transport accepts, how a current-revision request is validated, and how the two eras are told apart in the logs.
- `mcp-request-cancellation`: what a long-running tool call does when its client disconnects or cancels, and when it reports progress.

### Modified Capabilities

## Impact

- Affected code: `src/transport/mcp-http.ts` (the per-request handler becomes a mount of the v2 handler), `src/transport/mcp-server.ts` (v2 imports, method-string handlers, request context, error classes), `src/transport/http.ts` (route wiring), `src/index.ts` (stdio entry and its shutdown hook), `src/prompts/index.ts` (error class names), `src/tools/index.ts`, `src/tools/import.ts`, and the storage routine that runs the re-embed loop (abort signal, progress), tests across `src/transport/` and `src/tools/`.
- Dependencies: `@modelcontextprotocol/server` 2.x and `@modelcontextprotocol/node` (Node 20+, Zod 4.2+, both already met). `@modelcontextprotocol/sdk` is removed. Check whether anything else in the tree still provides the JSON Schema validator the tests use once it is gone.
- Clients: Claude Code and Kimi CLI must be tested against the new endpoint before the VM is redeployed.
- Depends on: `remove-mcp-http-sessions` (hard: this design assumes a sessionless HTTP transport).
- Build after, not blocked by: `validate-http-origin-and-host` (the v2 HTTP entry point checks neither `Origin` nor `Host`, as the v1 code does not today, so that middleware should already be in front of `/mcp`), `fix-mcp-protocol-conformance-gaps` (error codes carry over), and `add-server-instructions-and-tool-metadata` (so instructions move once).
- Shares the tool-call options object with `confine-backup-restore-path` and `separate-read-and-write-tool-actions`. Whichever is built first introduces it. See design.md Decision 6.
- Work this replaces: the SDK 1.32.2 bump from `fix-mcp-protocol-conformance-gaps`, and the per-request v1 transport from `remove-mcp-http-sessions`.
- Operations: `bhgbrain-vm` must be redeployed.
- Docs: `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md` (supported protocol revisions, the new request headers, cancellation and progress, the new metric), `AGENTS.md`, `CLAUDE.md`. Minor version bump via `npm version minor`.
- Tracking: Linear BIG-1266.
