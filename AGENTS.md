# AGENTS.md - BHGBrain Development Guide

## Project Overview

BHGBrain is a persistent, vector-backed memory system for MCP (Model Context Protocol) clients. It provides long-term memory across sessions, repositories, and MCP clients like Claude CLI, Codex, and Gemini.

**Key Technologies:**
- TypeScript with Node.js (>=22.0.0)
- ES modules (`"type": "module"`)
- SQLite for metadata storage (via `node:sqlite`'s `DatabaseSync`, Node's built-in
  native binding — requires Node >=22; WAL journaling, commit-level durability, bundled
  FTS5)
- Qdrant for vector storage (client `@qdrant/js-client-rest` `~1.19.0`; requires Qdrant
  server ≥ 1.10 for the `query` API the adapter uses in `src/storage/qdrant.ts` - keep the
  client range and server floor in `README.md` § Prerequisites in sync with each other)
- OpenAI or Azure Foundry for embeddings (selectable via `embedding.provider`)
- Express.js for HTTP transport
- MCP TypeScript SDK v2 (`@modelcontextprotocol/server` + `@modelcontextprotocol/node`,
  serving protocol revision `2026-07-28` alongside stateless `2025`-era clients;
  `@modelcontextprotocol/client` for tests)
- Vitest for testing

## Essential Commands

```bash
# Development
npm run dev              # Run with tsx (development)
npm run build            # Compile TypeScript to dist/
npm run start            # Run compiled code

# Testing
npm test                 # Run all tests once
npm run test:watch       # Run tests in watch mode
npm run test:coverage    # Run tests with V8 coverage against the ratcheted
                          # thresholds in vitest.config.ts (fails below them)

# Evaluation
npm run eval              # Golden-set retrieval eval (recall@k/MRR report against src/eval/fixtures)

# Build & Type Checking
npm run lint             # Type check (tsc --noEmit) + eslint src
```

## Versioning

Bump `package.json`'s `version` with `npm version <patch|minor>` (or `major`) —
never hand-edit the field. `npm version` rewrites `package.json` **and**
`package-lock.json`'s root `version` in the same atomic step, which is what keeps
the lockfile from drifting off the manifest (a real drift the project hit: lock
`1.6.0` vs manifest `1.12.0` across six releases, fixed by
`refresh-dependency-and-node-baseline`). It also creates a `v<version>` git tag by
default; pass `--no-git-tag-version` if a commit/tag pair isn't wanted yet. Run it
from a clean working tree with the version-worthy changes already committed.

## Codebase Structure

```
src/
├── index.ts              # Main entry point, MCP server setup
├── config/               # Configuration management with Zod schemas
├── storage/              # SQLite + Qdrant data layer
├── embedding/            # Embedding providers (OpenAI + Azure Foundry)
├── pipeline/             # Write pipeline (extraction → decision → store)
├── bootstrap/            # Onboarding: section definitions, session state
├── search/               # Hybrid semantic + fulltext search
├── tools/                # MCP tool handlers and schemas
├── resources/            # MCP resource handlers
├── prompts/              # MCP prompts (bootstrap-interview, session-context)
├── transport/            # HTTP server and middleware
├── health/               # Health checks, metrics, logging
├── backup/               # Backup/restore with retention
├── errors/               # Error handling utilities
├── domain/               # Domain logic (normalization, schemas)
├── resilience/           # Circuit breakers for external dependencies
├── cli/                  # CLI entry point
└── version.ts            # PACKAGE_VERSION read from package.json at startup
```

## Key Design Patterns

### Dual Transport Support
- **HTTP Transport**: Default mode, Express server with authentication. Serves real
  MCP via Streamable HTTP at `POST /mcp` on SDK v2 (`McpHttpHandler` in
  `src/transport/mcp-http.ts`): `isLegacyRequest` routes `2025`-era POSTs to a fresh
  `Server` + `WebStandardStreamableHTTPServerTransport`
  (`sessionIdGenerator: undefined`, `enableJsonResponse: true`), and everything else
  to `createMcpHandler` (`legacy: 'reject'`, `responseMode: 'auto'`), adapted with
  `toNodeHandler` from `@modelcontextprotocol/node`. Per-request log/client/abort
  context travels via `AsyncLocalStorage` (`src/transport/mcp-request-context.ts`).
  No `Mcp-Session-Id` is issued or required; `GET /mcp` and `DELETE /mcp` answer
  `405`. Alongside it sit the REST convenience endpoints (`POST /tool/:name`,
  `GET /resource`).
- **Stdio Transport**: MCP stdio protocol for CLI integration — `serveStdioMcpServer`
  (`src/transport/mcp-stdio.ts`) uses `serveStdio` from `@modelcontextprotocol/server/stdio`
  (`legacy: 'serve'`), so both transports build servers through `buildMcpServer`
  (`src/transport/mcp-server.ts`), register handlers by method string
  (`server.setRequestHandler('tools/call', (req, ctx) => ...)`), and return the same
  `SERVER_INSTRUCTIONS` (`src/transport/instructions.ts`, ≤ 1,500 chars) in
  `server/discover` (`2026-07-28`) and `initialize` (`2025`-era).
- **Protocol revision & errors**: Serves `2026-07-28` (handshake-free, `server/discover`,
  `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` header validation) and `2025`-era
  clients. Protocol errors use `ProtocolError` / `ProtocolErrorCode` from
  `@modelcontextprotocol/server` (not v1's `McpError` / `ErrorCode`). Each MCP request
  logs `mcp_request` (`method`, `era`, `protocol_version`) and increments
  `bhgbrain_mcp_requests_total{era}`.
- **Cancellation & progress**: `ToolCallOptions` (`src/tools/index.ts`) carries
  `signal` and `onProgress` alongside `caller`. `import`, `repair` (`from-qdrant`,
  `re-embed`, via `StorageManager.reembedMismatchedVectors`, and `reconcile`, via
  `StorageManager.reconcileVectorSyncFlags` + `reconcileVectorsFromSqlite`),
  `consolidate list`, and
  `backup create` check the signal only between batches/pages (never mid-write), log
  `tool_cancelled` with `units_completed`, and emit `notifications/progress` through
  `ctx.mcpReq.notify` when `_meta.progressToken` is present. `backup restore` is not
  interrupted once activation starts.
- Configured via `transport.http.enabled` and `--stdio` flag
- **Tool metadata**: Every tool in `src/tools/schemas.ts` declares an `outputSchema`
  with root `type: "object"`; multi-shape tools use `anyOf` (never `oneOf`) with open
  `additionalProperties`. `src/tools/schemas.test.ts` checks description lengths
  (80–600 chars), a `tools/list` size ceiling, and validates every result variant
  through a real SDK `Client` against real SQLite handlers.

### Storage Architecture
- **SQLite**: Metadata, collections, audit logs, configuration
- **Qdrant**: Vector embeddings for semantic search
- **StorageManager**: Unified interface coordinating both stores

### Memory Model
```typescript
interface Memory {
  id: UUID;
  namespace: string;     // Isolation boundary
  collection: string;    // Grouping within namespace
  type: 'episodic' | 'semantic' | 'procedural';
  category?: string;     // Persistent policy context
  content: string;       // Normalized text
  summary: string;       // <= 120 chars
  tags: string[];
  source: 'cli' | 'api' | 'agent' | 'import';
  importance: number;    // [0,1]
  // ... timestamps, access tracking, etc.
}
```

### Write Pipeline
1. **Extraction**: Optional AI-powered content analysis
2. **Decision**: ADD/UPDATE/DELETE/NOOP based on deduplication
3. **Storage**: Atomic save to SQLite + Qdrant

## Testing Patterns

- **Framework**: Vitest with globals enabled
- **Structure**: Co-located `.test.ts` files
- **Mocking**: vi.fn() for dependencies
- **Database**: Temporary SQLite per test with proper cleanup
- **Coverage**: V8 provider, excludes test files

Example test structure:
```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleTool } from './index.js';

describe('feature', () => {
  let ctx: ToolContext;
  
  beforeEach(() => {
    ctx = { /* mock context */ };
  });
  
  it('should handle specific case', async () => {
    // Test implementation
  });
});
```

## Configuration System

- **Schema**: Zod validation with defaults (`src/config/index.ts`)
- **Format**: JSON (`config.json`)
- **Path resolution** (`resolveConfigPath`; `fix-container-config-path` / BIG-1277):
  1. `--config=<path>`, when passed to the server. `ensureDataDir(config, configPath)`
     writes only to that file — never a second `config.json` in the data directory —
     and skips persistence with a `config_write_skipped` warning if the explicit
     target (or its parent mount) is missing or read-only.
  2. `$BHGBRAIN_DATA_DIR/config.json` when `BHGBRAIN_DATA_DIR` is set (in Docker:
     `/data/config.json`; on the Azure VM host: `/opt/bhgbrain/data/config.json`).
  3. Platform default: `%LOCALAPPDATA%\BHGBrain\config.json` (Windows) or
     `~/.bhgbrain/config.json` (Linux/macOS).
  `loadFileConfig`/`loadConfig` and `ensureDataDir` always resolve the same file,
  in both the server and the CLI. The server's `startup` log event records
  `config_path`, `embedding_provider`, `embedding_model`, and `embedding_dimensions`.

### Config vs. environment

Most settings (including **embedding provider/model/dimensions**) live **only** in
`config.json`. The environment supplies just two things:

1. **Secrets**, referenced indirectly by `*_api_key_env` keys. The config stores the
   *name* of the env var to read, not the secret itself:
   - `embedding.api_key_env` → defaults to `OPENAI_API_KEY`
   - `embedding.azure.api_key_env` → defaults to `AZURE_FOUNDRY_API_KEY`
   - `qdrant.api_key_env` → null by default; set to `"QDRANT_API_KEY"` for Qdrant Cloud
   - `pipeline.extraction_model_env` → defaults to `BHGBRAIN_EXTRACTION_API_KEY`. Also
     the credential source for multi-query expansion's LLM paraphrase/HyDE phase
     (`search.query_expansion.llm_paraphrase`, see `add-multi-query-expansion`) —
     `LLMQueryExpansionProvider` resolves the same env var, falling back to
     `OPENAI_API_KEY` when it's unset (`src/search/query-expansion.ts`).
2. **Runtime overrides** applied by `applyEnvOverrides()` — a fixed set only:
   `BHGBRAIN_DATA_DIR`, `BHGBRAIN_HTTP_HOST`, `BHGBRAIN_HTTP_PORT`,
   `BHGBRAIN_QDRANT_MODE`, `BHGBRAIN_QDRANT_URL`, `BHGBRAIN_REQUIRE_LOOPBACK`,
   `BHGBRAIN_ALLOW_UNAUTHENTICATED`, `BHGBRAIN_LOG_LEVEL`, plus `BHGBRAIN_DEVICE_ID`.

Setting an env var outside these two categories has **no effect**. See `.env.example`
for the full, documented variable list.

### Embedding providers

Selected via `embedding.provider` in `config.json`:

- **`openai`** (default) — `src/embedding/index.ts`; key from `OPENAI_API_KEY`.
- **`azure-foundry`** — `src/embedding/azure-foundry.ts`; requires
  `embedding.azure.resource_name`. Endpoint is derived as
  `https://<resource_name>.openai.azure.com`; key from `AZURE_FOUNDRY_API_KEY`.
  Note the per-model dimension constraints enforced by the Zod schema
  (e.g. `text-embedding-3-small` ≤ 1536, `text-embedding-3-large` ≤ 3072).

### Entra (managed identity) auth for Azure AI Foundry

`add-entra-auth-for-foundry` (BIG-1281) lets every model call authenticate
with a Microsoft Entra token from a managed identity instead of a stored key:

- `embedding.azure.auth: "api-key" | "entra"` (default `"api-key"`) selects the
  embedding credential mode; in `entra` mode the provider sends
  `Authorization: Bearer <token>` (no `api-key` header) and `api_key_env` is
  not read. `llm.auth: "api-key" | "entra"` (default `"api-key"`) does the
  same for all six chat features at once (they keep targeting `llm.base_url`;
  on Foundry the feature model must equal the deployment name).
- Tokens come from one shared, memoized provider (`src/llm/token-provider.ts`,
  `@azure/identity`'s `ManagedIdentityCredential` with the user-assigned
  client ID passed explicitly) that caches and refreshes before expiry.
  `entra.scope` (default `https://cognitiveservices.azure.com/.default`, the
  scope the Azure-native spike confirmed for `<resource>.openai.azure.com`)
  and `entra.client_id` (default null = system-assigned) live in the
  top-level `entra` config section.
- The token is applied in exactly one place — `executeLlmRequest` /
  `executeSingleLlmRequest` (`src/llm/client.ts`) resolve it per attempt via
  the `tokenProvider` option and set the Authorization header themselves.
  Token-acquisition failures classify like provider errors (429/5xx
  retryable, other 4xx/no-status not) with a bounded message that never
  carries a token, key, or authorization header. A missing/failed identity
  never crashes startup: it surfaces as classified embedding failures and a
  `degraded` `embedding` health component.
- `scripts/azure/Deploy-AzureFoundry.ps1 -ManagedIdentityPrincipalId ... -DisableKeyAuth`
  assigns `Cognitive Services OpenAI User` idempotently, optionally deploys a
  chat model, switches the account to Entra-only, and writes
  `embedding.azure.auth: "entra"` via `Set-BhgBrainAzureConfig.ps1 -AuthMode`.

Every `EmbeddingProvider` exposes `provider`/`model`/`dimensions` plus a derived
`identity` string (`formatEmbeddingIdentity`, `<provider>/<model>@<dimensions>`),
stamped on every vector-producing write onto both the `memories.embedding_model`
SQLite column and the Qdrant payload (`StorageManager.writeMemory`/`updateMemory`/
`reconcileVectorsFromSqlite`; see `toQdrantPayload`). The store's expected identity is
tracked in the singleton `embedding_state` SQLite table (`getExpectedEmbeddingIdentity`/
`adoptEmbeddingIdentityIfAbsent`/`setExpectedEmbeddingIdentity`); a mismatch against the
active configuration degrades the `embedding` health component
(`HealthService.checkEmbeddingIdentityMismatch`) and, while
`embedding.refuse_writes_on_model_mismatch` (default `true`) is set, causes
`StorageManager.ensureEmbeddingIdentityCompatible` to refuse vector-producing writes
with a `CONFLICT` naming the `repair` tool's `mode: "re-embed"` path
(`StorageManager.reembedMismatchedVectors`, also reachable via
`bhgbrain repair --re-embed`). See `openspec/changes/stamp-embedding-provenance` and
the README's "Embedding Model Migration" section.

## Error Handling

- **Structured Errors**: Consistent error format with codes
- **MCP Integration**: Errors properly serialized for MCP clients
- **Validation**: Input validation at tool entry points
- **Logging**: Structured logging with Pino

## Security Considerations

- **Authentication**: Bearer token for HTTP transport, compared with a constant-time
  check (`crypto.timingSafeEqual`) to avoid leaking timing information about the secret
- **Rate Limiting**: IP-based with configurable limits, keyed on `req.ip` as derived per
  `security.trust_proxy` (default `false` — direct socket peer, loopback-accurate;
  `true` — honors `X-Forwarded-For`, only safe behind a trusted reverse proxy).
  Limiter state is scoped per middleware/server instance, not module-global, so
  independent instances (including in tests) never share buckets. A request with no
  derivable client IP fails closed (HTTP 400) rather than sharing a fallback bucket.
- **Input Validation**: Size limits, sanitization
- **Network Binding**: Loopback-only by default
- **Operator Action Exposure**: `security.expose_admin_tools` (default `false`)
  withholds `repair` and `backup restore` from MCP (HTTP and stdio) and REST callers.
  `dispatch` enforces this via `ToolCallOptions.caller` (absent means `'mcp'`; the CLI
  passes `'cli'`, MCP `'mcp'`, REST `'rest'`), and `getToolsForConfig(config)` in
  `src/tools/schemas.ts` drives both `tools/list` and tool-name recognition in
  `buildMcpServer`. `backup create` and `backup list` remain callable; the CLI and
  direct `BackupService.create()` calls are unaffected.
- **Origin / Host validation**: `createOriginHostMiddleware`
  (`src/transport/middleware.ts`, registered directly after request context)
  refuses a present non-loopback `Origin` not listed in
  `security.allowed_origins` with `403 FORBIDDEN` on every route. When no bearer
  token is configured, it also requires a loopback `Host` (or one in
  `security.allowed_hosts`) on any bind address, except on `/health/live` and
  `/health/ready`; with a token, `Host` is checked only when
  `security.allowed_hosts` is non-empty. Refusals log `origin_rejected` /
  `host_rejected` and increment `bhgbrain_http_origin_rejected_total{reason}`.
- **Backup Restore Path Confinement**: Even with `security.expose_admin_tools: true`,
  `backup restore` from any non-CLI caller (`mcp`, `rest`, or unstated) goes through
  `BackupService.resolveRestorePath` (`src/backup/index.ts`), which resolves real paths
  and requires a regular file inside `join(config.data_dir, 'backups')` before
  `restore()` opens it. Outside paths (`..`, symlinks), non-regular files, and
  unresolvable paths all get the same `INVALID_INPUT` (`"Backup path must be inside the
  backups directory"`) without revealing whether an outside path exists; missing files
  inside the directory still report `Backup file not found`. `caller: 'cli'` skips
  confinement so `bhgbrain backup restore <path>` keeps accepting any readable path.
  See `openspec/changes/confine-backup-restore-path`.
- **Audit Logging**: All operations logged

## OpenSpec Integration

This project uses OpenSpec for change management:
- Changes tracked in `openspec/changes/`
- Skills available via `/opsx:` commands
- Each change has: proposal, design, tasks, and specs

When implementing features, check existing OpenSpec changes first:
```bash
openspec list --json
```

## Common Gotchas

1. **ES Modules**: Always use `.js` extensions in imports
2. **Dual Transport**: Test both HTTP and stdio modes
3. **Namespace Scoping**: Operations are namespace-scoped by default
4. **Collection Delete**: Requires `force: true` for non-empty collections
5. **Memory Types**: Use correct type (`episodic`/`semantic`/`procedural`)
6. **Embedding Dimensions**: Must match Qdrant configuration
7. **Zod Validation**: All config must pass Zod schema validation
8. **Fulltext search runs on FTS5/BM25, with a probed LIKE fallback**:
   `node:sqlite`'s bundled SQLite build compiles in the `fts5` virtual-table module
   (`migrate-sqlite-to-native-engine` replaced the old `sql.js` engine, which did not),
   so `SqliteStore.isFts5Available()` probes `true` in normal operation.
   `fullTextSearch` (`src/storage/sqlite.ts`) branches on that probe: when `true` it
   queries the `memories_fts` FTS5 virtual table (`porter unicode61` tokenizer,
   `bm25(memories_fts, 1.0, 2.0, 2.0)` ranking negated so higher rank still means more
   relevant) via `fullTextSearchFts5`; when `false` it falls back unchanged to the
   legacy `LIKE`-based term-frequency matcher via `fullTextSearchLike`, and the
   `sqlite` health component/startup log surface the fallback. `ensureFtsSchema()`
   (called from `openDatabase()`) idempotently migrates a legacy plain `memories_fts`
   table to FTS5 on startup, backfilling from `memories` — the source of truth — inside
   one transaction. User query terms are sanitized into a safe MATCH expression
   (`buildFts5MatchExpression`, double-quoted phrases joined with `AND`) so FTS5
   operator syntax embedded in a query can never be parsed as an operator. See
   `openspec/changes/upgrade-fulltext-to-fts5`.
9. **Tool safety annotations and the read-only split**: A tool is `readOnlyHint: true`
   only if none of its actions changes stored data. Otherwise it is
   `destructiveHint: true` if any action can remove or overwrite stored content with
   no way to get it back through the server's own tools — so `remember`, `import`,
   `review`, `consolidate`, and `revisions` are destructive (`remember`/`import` dedup
   can hard-delete a memory; archive keeps only summary/tags; non-T0 content updates
   keep no revision snapshot). Routine reads live in the five read-only tools
   (`collections_list`, `category_get`, `revisions_list`, `review_list`, `relate_list`),
   not as actions on the write tools. Every tool action's class and code reference are
   recorded in `TOOL_ACTION_CLASSIFICATION` in `src/tools/schemas.test.ts`, and a test
   derives and verifies the hints from that table. See
   `openspec/changes/separate-read-and-write-tool-actions`.

## Quick Start for New Features

1. Check OpenSpec for existing proposals
2. Create necessary types in domain schemas
3. Add tool handlers in `tools/index.ts`
4. Implement storage operations
5. Add comprehensive tests
6. Update resource handlers if needed
7. Test both transport modes