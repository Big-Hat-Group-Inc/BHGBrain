# BHGBrain

Persistent, vector-backed memory for MCP clients (Claude, Codex, OpenClaw, etc.).

BHGBrain stores memories in SQLite (metadata + fulltext search) and Qdrant (semantic vectors), exposing them over the Model Context Protocol (MCP) via stdio, plus a REST API over HTTP. It is designed to give AI agents a durable, searchable second brain that persists across sessions - with full lifecycle management, automatic deduplication, tiered retention, and hybrid search.

---

## Table of Contents

1. [Overview & Architecture](#overview--architecture)
2. [Prerequisites](#prerequisites)
3. [Qdrant Setup](#qdrant-setup)
4. [Installation](#installation)
5. [Configuration](#configuration)
6. [Environment Variables](#environment-variables)
7. [Running the Server](#running-the-server)
8. [MCP Client Configuration](#mcp-client-configuration)
9. [Multi-Device Memory](#multi-device-memory)
   - [How It Works](#how-it-works)
   - [Device Identity Resolution](#device-identity-resolution)
   - [Shared Qdrant, Local SQLite](#shared-qdrant-local-sqlite)
   - [Repair and Recovery](#repair-and-recovery)
   - [Embedding Model Migration](#embedding-model-migration)
10. [Memory Management](#memory-management)
   - [Memory Data Model](#memory-data-model)
   - [Memory Types](#memory-types)
   - [Namespaces and Collections](#namespaces-and-collections)
   - [Retention Tiers](#retention-tiers)
   - [Tier Lifecycle - Assignment, Promotion, Sliding Window](#tier-lifecycle--assignment-promotion-sliding-window)
   - [Deduplication](#deduplication)
   - [Auto-Tagging](#auto-tagging)
   - [Content Provenance](#content-provenance)
   - [Content Normalization](#content-normalization)
   - [Importance Scoring](#importance-scoring)
   - [Categories - Persistent Policy Slots](#categories--persistent-policy-slots)
   - [Decay, Cleanup, and Archiving](#decay-cleanup-and-archiving)
   - [Memory Distillation](#memory-distillation)
   - [Pre-Expiry Warnings](#pre-expiry-warnings)
   - [Resource Limits and Capacity Budgets](#resource-limits-and-capacity-budgets)
11. [Search](#search)
    - [Semantic Search](#semantic-search)
    - [Fulltext Search](#fulltext-search)
    - [Hybrid Search](#hybrid-search)
    - [Recall vs Search - Differences](#recall-vs-search--differences)
    - [Filtering](#filtering)
    - [Score Thresholds and Tier Boosts](#score-thresholds-and-tier-boosts)
12. [Backup & Restore](#backup--restore)
13. [Health & Metrics](#health--metrics)
14. [Security](#security)
15. [MCP Resources](#mcp-resources)
16. [MCP Prompts](#mcp-prompts)
17. [Onboarding](#onboarding)
18. [CLI Reference](#cli-reference)
19. [MCP Tools Reference](#mcp-tools-reference)
20. [Docker](#docker)
21. [Upgrading](#upgrading)
22. [Behavior Notes](#behavior-notes)

---

## Overview & Architecture

BHGBrain is a persistent memory server built on the Model Context Protocol. It stores everything AI agents learn, decide, and observe across sessions - then makes that knowledge available via semantic recall, fulltext search, and injected context.

### Dual-Store Architecture

```mermaid
graph TD
    subgraph Client["MCP Client<br/><i>Claude Desktop / OpenClaw / Codex</i>"]
    end

    Client -->|"MCP (stdio) or REST (HTTP)"| Server

    subgraph Server["BHGBrain Server"]
        WP["Write Pipeline"]
        SS["Search Service"]
        RH["Resource Handler<br/><i>memory:// URIs</i>"]

        subgraph Storage["Storage Manager"]
            subgraph SQLite["SQLite (node:sqlite)"]
                S1["metadata"]
                S2["fulltext (FTS)"]
                S3["categories"]
                S4["audit log"]
                S5["revisions"]
                S6["archive"]
            end
            subgraph Qdrant["Qdrant (vector store)"]
                Q1["embeddings (1536d)"]
                Q2["cosine similarity"]
                Q3["payload indexes"]
            end
        end

        WP --> Storage
        SS --> Storage
        RH --> Storage
    end

    Server -.->|"embed content"| OpenAI["OpenAI Embedding API<br/><i>text-embedding-3-small</i>"]

    classDef client fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef server fill:#f0f4f8,stroke:#4a90d9,color:#333
    classDef component fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef sqlite fill:#e8a838,stroke:#b8841c,color:#fff
    classDef qdrant fill:#d94a6e,stroke:#a83050,color:#fff
    classDef external fill:#8b5cf6,stroke:#6d3fc4,color:#fff

    class Client client
    class WP,SS,RH component
    class S1,S2,S3,S4,S5,S6 sqlite
    class Q1,Q2,Q3 qdrant
    class OpenAI external
```

- **SQLite** (via `node:sqlite`'s native `DatabaseSync`, WAL-journaled with commit-level durability) is the **system of record** for all memory metadata, fulltext search index, categories, audit trail, revision history, and archive records.
- **Qdrant** holds semantic vector embeddings for similarity search. Qdrant is always written after SQLite succeeds; failures are tracked via the `vector_synced` flag and surfaced in the health endpoint.
- **OpenAI text-embedding-3-small** (default, configurable) generates 1536-dimensional embeddings for every memory.
- **Atomic writes** ensure database files are never partially written - all disk I/O uses write-to-temp-then-rename.
- **Deferred flush** batches access metadata updates (up to 5 seconds) to avoid per-request database flushes on read-heavy paths.

---

## Prerequisites

| Requirement | Version | Notes |
|---|---|---|
| Node.js | ≥ 22.0.0 | LTS recommended |
| Qdrant | ≥ 1.10 | Must be running before starting BHGBrain. The bundled client (`@qdrant/js-client-rest` `~1.19.0`) calls the `query` API introduced in Qdrant 1.10; older servers will fail semantic search. |
| OpenAI API key | - | For embeddings (`text-embedding-3-small` by default). Server starts in degraded mode if missing. |

---

## Qdrant Setup

BHGBrain **requires an external Qdrant instance**. Even in the default `embedded` mode, the server connects to `http://localhost:6333` - there is no bundled Qdrant binary. You must run it yourself.

### Option A: Docker (recommended)

```bash
# Loopback-only publish: Qdrant has no authentication of its own, so binding
# to every interface (-p 6333:6333) would serve your stored vectors/payloads
# to the whole LAN. Widen only behind your own authenticated reverse
# proxy/firewall.
docker run -d \
  --name qdrant \
  --restart unless-stopped \
  -p 127.0.0.1:6333:6333 \
  -v qdrant_storage:/qdrant/storage \
  qdrant/qdrant
```

Verify it's running:

```bash
curl http://localhost:6333/health
# → {"title":"qdrant - vector search engine","version":"..."}
```

### Option B: Docker Compose

```yaml
services:
  qdrant:
    image: qdrant/qdrant
    restart: unless-stopped
    # Loopback-only: Qdrant has no authentication of its own, so binding to
    # every interface would serve your stored vectors/payloads to the whole
    # LAN. Widen only behind your own authenticated reverse proxy/firewall.
    ports:
      - "127.0.0.1:6333:6333"
    volumes:
      - qdrant_storage:/qdrant/storage

volumes:
  qdrant_storage:
```

### Option C: Native binary

Download from [https://github.com/qdrant/qdrant/releases](https://github.com/qdrant/qdrant/releases) and run:

```bash
./qdrant
```

### Option D: Qdrant Cloud (external mode)

Set `qdrant.mode` to `external` in your config and point `external_url` at your cloud cluster URL. Set `qdrant.api_key_env` to the name of the environment variable holding your Qdrant API key.

```jsonc
{
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

For Azure, `embedding.model` is the deployment name sent upstream, not the public model-family label. By default Azure credentials are loaded once at startup from `AZURE_FOUNDRY_API_KEY`; rotating that secret requires a restart or explicit config reload. Alternatively, set `embedding.azure.auth` to `"entra"` to call Foundry with a Microsoft Entra token from a managed identity — then no API key is stored or read at all (see [Azure Entra ID (managed identity)](#azure-entra-id-managed-identity) below).

`embedding.model` MUST be one of the supported models — `text-embedding-ada-002`, `text-embedding-3-small`, or `text-embedding-3-large` — for **both** `openai` and `azure-foundry`. This is enforced at startup: an unsupported or typo'd model (or a deployment name that doesn't match a supported model family, for Azure) fails config validation immediately with an error listing the supported models, rather than starting and silently producing wrong-dimension vectors.

> **Provisioning from scratch?** The PowerShell scripts in [`scripts/azure/`](./scripts/azure/README.md) stand up an Azure AI Foundry / Azure OpenAI resource, deploy an embedding model (with the deployment name set to match the model name, as required), and wire BHGBrain's `config.json` + `AZURE_FOUNDRY_API_KEY` for you — starting from nothing but an Azure subscription.

---

## Installation

Install from npm (no clone required):

```bash
npx @kkaminsk/bhgbrain --help
# or install globally
npm install -g @kkaminsk/bhgbrain
bhgbrain --help
```

To build from source:

```bash
git clone https://github.com/Big-Hat-Group-Inc/BHGBrain.git
cd BHGBrain
npm install
npm run build
```

To install your local checkout globally as a CLI:

```bash
npm install -g .
bhgbrain --help
```

---

## Configuration

BHGBrain resolves its configuration file in this order:

1. **`--config=<path>`**, when passed to the server (`node dist/index.js --config=/path/to/config.json`).
2. **`$BHGBRAIN_DATA_DIR/config.json`**, when the `BHGBRAIN_DATA_DIR` environment variable is set — in Docker this is **`/data/config.json`** (on the [Azure VM guide](docs/deploy-azure-vm-tailscale.md)'s host bind mount, `/opt/bhgbrain/data/config.json`).
3. **Platform default**, when neither is set:
   - **Windows:** `%LOCALAPPDATA%\BHGBrain\config.json`
   - **Linux/macOS:** `~/.bhgbrain/config.json`

The file is created automatically on first run with all defaults applied. Edit it to customise behaviour and restart the process: the server and CLI read the same file they write to, so in a container (or anywhere `BHGBRAIN_DATA_DIR` is set) edits to `$BHGBRAIN_DATA_DIR/config.json` take effect on restart. When `--config=<path>` is used, the server never writes a second `config.json` into the data directory; if that file is on a read-only mount, `device.id` resolution stays in memory and startup logs `config_write_skipped`.

To check which file a running server loaded and which embedding settings took effect, inspect the `startup` log event (`config_path`, `embedding_provider`, `embedding_model`, `embedding_dimensions`):

```bash
docker compose logs bhgbrain | grep '"event":"startup"'
```

### Full Configuration Reference

```jsonc
{
  // Data directory (absolute path). Defaults to platform-appropriate location.
  "data_dir": null,

  // Device identity for multi-device setups (see Multi-Device Memory section)
  "device": {
    // Stable device identifier. Auto-generated from hostname if omitted.
    // Pattern: ^[a-zA-Z0-9._-]{1,64}$
    // Can also be set via BHGBRAIN_DEVICE_ID environment variable.
    "id": null
  },

  // Shared OpenAI-compatible chat/embedding request boundary: one base URL
  // and retry envelope every migrated feature (extraction, reranking,
  // summarization, query expansion, contradiction detection, distillation,
  // and OpenAI embeddings — Azure embeddings keep their derived per-resource
  // endpoint) resolves through, instead of each hardcoding
  // "https://api.openai.com/v1" and its own retry logic. Point base_url at
  // a validated OpenAI-compatible gateway to route every one of those
  // features through it at once. See "Outbound AI Request Policy" below.
  "llm": {
    "base_url": "https://api.openai.com/v1",
    // Authentication for every chat feature against base_url:
    // "api-key" (default) — each feature resolves its own API key env var
    //   exactly as documented in "Environment Variables".
    // "entra" — every chat feature sends a Microsoft Entra token from the
    //   managed identity instead; the per-feature key env vars are not read.
    //   Point base_url at a Foundry resource's /openai/v1 endpoint and set
    //   each enabled feature's model to a deployment name. See the top-level
    //   "entra" section and "Azure Entra ID (managed identity)" below.
    "auth": "api-key",
    "retry": {
      "max_attempts": 3,
      "backoff_ms": 200,
      // Caps both the exponential backoff envelope and a provider's
      // Retry-After guidance.
      "max_backoff_ms": 2000
    }
  },

  // Microsoft Entra (managed identity) authentication for Azure AI Foundry —
  // used when embedding.azure.auth or llm.auth is "entra". No API key is
  // stored or read in that mode.
  "entra": {
    // Token scope requested from the managed identity. Default confirmed
    // against the <resource>.openai.azure.com endpoint (Microsoft's keyless
    // guide names https://ai.azure.com/.default, which is for Foundry
    // project-scoped inference endpoints, not this one).
    "scope": "https://cognitiveservices.azure.com/.default",
    // Client ID of a user-assigned managed identity; null (default) uses the
    // system-assigned identity.
    "client_id": null
  },

  // Embedding provider configuration
  "embedding": {
    // Provider: "openai" or "azure-foundry"
    "provider": "openai",
    // Model name (for OpenAI) or Azure deployment name (for Azure).
    // Must be one of the supported models: "text-embedding-ada-002",
    // "text-embedding-3-small", "text-embedding-3-large". An unsupported
    // value fails config validation at startup for either provider.
    "model": "text-embedding-3-small",
    // Vector dimensions produced by the model. Must match the model's output.
    // IMPORTANT: Changing this after collections are created requires recreating collections.
    "dimensions": 1536,
    // Request timeout in milliseconds
    "request_timeout_ms": 30000,
    // Maximum inputs per embedding request (chunking threshold). Honored by
    // both providers — every embedding request (OpenAI included) is split
    // into batches of at most this many inputs and reassembled in order.
    "max_batch_inputs": 2048,
    // Retry configuration for transient failures
    "retry": {
      "max_attempts": 3,
      "backoff_ms": 1000,
      // Caps the exponential backoff envelope, same role as llm.retry.max_backoff_ms above.
      "max_backoff_ms": 10000
    },
    // Every vector is stamped with a provider-qualified identity
    // (`<provider>/<model>@<dimensions>`) at write time. If the store's
    // recorded expected identity (adopted on the first write after startup)
    // differs from this configuration — e.g. after changing provider or
    // model — the `embedding` health component degrades and, while this
    // flag is true, vector-producing writes are refused with an error
    // naming the `repair` tool's re-embed mode. Set to false only if you
    // intentionally want writes to mix embedding spaces. See
    // "Embedding Model Migration" below.
    "refuse_writes_on_model_mismatch": true,
    // Name of the environment variable holding the OpenAI API key (ignored for Azure)
    "api_key_env": "OPENAI_API_KEY",
    // Azure-specific configuration (required when provider = "azure-foundry")
    "azure": {
      // Azure resource name used to construct the endpoint URL
      "resource_name": "my-foundry-resource",
      // Name of the environment variable holding the Azure API key (not read
      // when auth is "entra")
      "api_key_env": "AZURE_FOUNDRY_API_KEY",
      // Credential mode: "api-key" (default) sends the api-key header;
      // "entra" sends a managed-identity bearer token instead and no API
      // key is required. See the "entra" section above.
      "auth": "api-key"
    }
  },

  // Qdrant connection configuration
  "qdrant": {
    // "embedded" = connect to localhost:6333
    // "external" = connect to external_url (Qdrant Cloud, remote instance, etc.)
    "mode": "embedded",
    // Only used for embedded mode (currently unused - Qdrant must be started externally)
    "embedded_path": "./qdrant",
    // External Qdrant URL (used when mode = "external")
    "external_url": null,
    // Env var name containing the Qdrant API key (used when mode = "external")
    "api_key_env": null,
    // Client-side (AbortController-based) deadline for every request-path,
    // cleanup, scan, and administrative Qdrant call — all routed through the
    // shared circuit breaker. The upstream client's own default is 300000ms.
    "operation_timeout_ms": 10000,
    // Separate, intentionally shorter deadline used only by the health probe
    // (its own dedicated client instance, never routed through the breaker).
    // Must not exceed operation_timeout_ms.
    "health_timeout_ms": 3000,
    // Bounds for a collectionless (namespace-wide) search/recall query's
    // fan-out across every collection in the namespace.
    "fanout": {
      // Target collections beyond this count are deterministically truncated.
      "max_collections": 25,
      // How many of those target collections are queried concurrently.
      "concurrency": 5,
      // Per-collection result cap applied only while genuinely fanning out
      // (more than one target); a single explicit `collection` search always
      // uses the caller's full `limit`.
      "per_target_limit": 50
    }
  },

  // Transport configuration
  "transport": {
    "http": {
      // Enable HTTP transport
      "enabled": true,
      // Host to bind. Use 127.0.0.1 for loopback-only (default, secure).
      // Non-loopback requires BHGBRAIN_TOKEN to be set (or allow_unauthenticated_http).
      "host": "127.0.0.1",
      // Port to listen on
      "port": 3721,
      // Name of the env var holding the bearer token for HTTP auth
      "bearer_token_env": "BHGBRAIN_TOKEN",
      // Socket timeouts applied to the underlying http.Server (ms). Defaults
      // are proxy-safe: keep-alive above the common 60s reverse-proxy idle
      // timeout, and headers timeout above that (Node requires
      // headers_timeout_ms > keep_alive_timeout_ms to avoid ECONNRESET
      // races — config validation rejects a value that doesn't satisfy this).
      "keep_alive_timeout_ms": 65000,
      "headers_timeout_ms": 66000,
      // Time allowed to fully receive a request and send the response; does
      // not cut short an in-flight tool call on POST /mcp.
      "request_timeout_ms": 300000
      // The former "mcp_session" block (idle_timeout_ms / max_sessions /
      // sweep_interval_ms) was removed with the HTTP MCP session machinery.
      // A config file that still contains it loads: the block is ignored,
      // and the server logs one config_deprecated event at startup if any
      // value differed from its old default.
    },
    "stdio": {
      // Enable MCP stdio transport
      "enabled": true
    }
  },

  // Default values applied when not specified by callers
  "defaults": {
    // Default namespace for all operations
    "namespace": "global",
    // Default collection for all operations
    "collection": "general",
    // Default result limit for recall operations
    "recall_limit": 5,
    // Default minimum semantic similarity score (0-1) for recall
    "min_score": 0.6,
    // Max memories included in auto-inject payload
    "auto_inject_limit": 10,
    // Maximum characters in tool response payloads
    "max_response_chars": 50000,
    // Per-namespace cap on memories with pinned: true (see remember/tag and
    // memory://inject docs)
    "pin_limit_per_namespace": 20
  },

  // Backup *file* retention (distinct from memory-level `retention` below)
  "backup": {
    "retention": {
      // Keep at most this many backups; the oldest beyond this count are
      // pruned after every successful `backup create`. null disables this bound.
      "max_count": 30,
      // Prune backups older than this many days, regardless of count.
      // null disables this bound.
      "max_age_days": 90
    }
  },

  // Memory retention and lifecycle settings
  "retention": {
    // Days of zero access after which a memory becomes a stale candidate
    "decay_after_days": 180,
    // Maximum SQLite database size in gigabytes before health reports degraded
    "max_db_size_gb": 2,
    // Maximum total memories before health reports over-capacity
    "max_memories": 500000,
    // Percentage of max_memories at which health reports degraded
    "warn_at_percent": 80,

    // Per-tier TTL in days (null = never expires)
    "tier_ttl": {
      "T0": null,    // Foundational: never expires
      "T1": 365,     // Institutional: 1 year without access
      "T2": 90,      // Operational: 90 days without access
      "T3": 30       // Transient: 30 days without access
    },

    // Per-tier capacity budgets (null = unlimited)
    "tier_budgets": {
      "T0": null,      // No cap on foundational knowledge
      "T1": 100000,    // 100k institutional memories
      "T2": 200000,    // 200k operational memories
      "T3": 200000     // 200k transient memories
    },

    // Access count threshold to auto-promote a memory one tier
    "auto_promote_access_threshold": 5,

    // When true, each access resets the TTL clock (sliding window)
    "sliding_window_enabled": true,

    // When true, expired memories are written to the archive table before deletion
    "archive_before_delete": true,

    // Cron schedule for the background cleanup job (default: 2am daily), evaluated in UTC
    "cleanup_schedule": "0 2 * * *",

    // When true, the server process runs `cleanup_schedule` automatically via an
    // internal scheduler (same execution path as `bhgbrain gc`). Set false to
    // rely solely on manual `bhgbrain gc` runs or an external cron trigger.
    "scheduled_cleanup_enabled": true,

    // Days before expiry at which memories are flagged as expiring_soon
    "pre_expiry_warning_days": 7,

    // Qdrant segment compaction threshold (compact when this fraction of a segment is deleted)
    "compaction_deleted_threshold": 0.10,

    // Bounds on the two insert-only history tables (audit_log, memory_revisions),
    // enforced by the same scheduled cleanup (bhgbrain gc / scheduled_cleanup_enabled)
    // that runs the rest of retention above. `null` disables the corresponding
    // prune (the previous "keep forever" behavior). audit_log_max_entries keeps
    // the newest N rows by timestamp; revisions_per_memory_max keeps the highest
    // N revisions per memory. Defaults are generous — a store must be genuinely
    // long-lived before either prune drops a row. A dry-run GC (`bhgbrain gc
    // --dry-run`) never prunes.
    "audit_log_max_entries": 50000,
    "revisions_per_memory_max": 20,

    // Scheduled memory distillation: clusters related, still-active T2/T3
    // episodic memories and consolidates each qualifying cluster into one
    // durable T1 semantic memory via an LLM call, archiving the sources with
    // lineage (see "Memory Distillation" below). Off by default and inert
    // without a configured extraction API key.
    "distillation": {
      // Master switch. false (default): the scheduler never starts and
      // `bhgbrain distill` still runs on demand but skips every cluster
      // (no_key) unless an extraction API key is configured.
      "enabled": false,

      // Cron schedule for the background distillation job, evaluated in UTC.
      // Defaults an hour after cleanup_schedule so a freshly-archived-by-GC
      // store isn't also mid-distillation at the same moment.
      "schedule": "0 3 * * *",

      // Cosine similarity floor for two T2/T3 episodic memories to be
      // clustered together. Conservative by design — a false merge is not
      // reversible once sources are archived.
      "similarity_threshold": 0.85,

      // A cluster smaller than this is left alone (too weak a signal).
      "min_cluster_size": 3,

      // A cluster larger than this is deterministically split into
      // max_cluster_size-sized chunks rather than distilled as one.
      "max_cluster_size": 20,

      // Upper bound on clusters distilled (LLM calls made) per scheduled tick.
      "max_clusters_per_run": 10,

      // Timeout for the per-cluster distillation LLM call, enforced via the
      // shared request executor's AbortController (see "Outbound AI Request
      // Policy" below). Higher than the cheap-model defaults
      // (pipeline.extraction_timeout_ms/summarization_timeout_ms) since a
      // distillation prompt bundles a whole cluster's memory contents.
      // Bounds worst-case latency of one scheduled tick's per-cluster calls.
      "llm_timeout_ms": 10000
    }
  },

  // Deduplication settings
  "deduplication": {
    // Enable semantic deduplication on write
    "enabled": true,
    // Cosine similarity threshold above which new content is considered an UPDATE of existing content.
    // Tier-specific adjustments are applied on top (see Deduplication section below).
    "similarity_threshold": 0.92,
    // How many of the top-10 fetched similarity candidates the classifier evaluates
    // for corroboration (1-10; NOOP/DELETE/direct-UPDATE always use only the closest).
    "candidate_window": 5,
    // Independent kill switch for the corroboration path below; false restores
    // pre-widening single-candidate-only classification regardless of the other
    // three settings here.
    "corroboration_enabled": true,
    // Minimum number of window candidates (including the closest) that must score
    // within corroboration_margin of the update threshold to escalate ADD to UPDATE.
    "corroboration_count": 2,
    // How far below the update threshold a candidate can score and still count
    // toward corroboration.
    "corroboration_margin": 0.03
  },

  // Resilience settings (circuit breakers for external dependencies)
  "resilience": {
    "circuit_breaker": {
      // Consecutive failures before the breaker opens
      "failure_threshold": 5,
      // Milliseconds to keep the breaker open before allowing a half-open probe
      "open_window_ms": 30000,
      // Successful probes required to close the breaker from half-open
      "half_open_probe_count": 1
    }
  },

  // Search configuration
  "search": {
    // Active results use the caller's limit. When include_archived is true,
    // matching archive summaries are appended under this separate cap.
    "archive_result_limit": 5,
    // Weights used for Reciprocal Rank Fusion (RRF) in hybrid mode
    // Must sum to 1.0
    "hybrid_weights": {
      "semantic": 0.7,
      "fulltext": 0.3
    },
    // Composite ranking: orders results by relevance x a prior derived from
    // importance, access frequency, and tier-aware recency decay (see
    // "Composite Ranking" below). Set enabled: false to restore pure-relevance
    // ordering (the pre-ranking behavior).
    "ranking": {
      "enabled": true,
      "w_importance": 0.3,
      "w_access": 0.2,
      "access_norm": 50,
      // Per-day exponential decay rate by retention tier. T0 is 0 (never decays).
      "decay_per_day": {
        "T0": 0,
        "T1": 0.002,
        "T2": 0.008,
        "T3": 0.02
      }
    },
    // Opt-in LLM rerank stage for `recall` only (see "Rerank" below). Disabled
    // by default: when enabled, sends the query and each candidate's text to
    // the configured LLM for a relevance judgment, replacing `score` (never
    // `semantic_score`, so min_score filtering is unaffected) for scored
    // candidates. Requires its own BHGBRAIN_RERANK_API_KEY.
    "rerank": {
      "enabled": false,
      "provider": "openai",
      // How many of recall's (already-ranked) candidates to send to the LLM
      // per call. 1-50.
      "candidate_pool": 20,
      "model": "gpt-4o-mini",
      "model_env": "BHGBRAIN_RERANK_API_KEY",
      // Any failure (timeout, non-2xx, malformed response) degrades to the
      // pre-rerank order rather than failing the recall call.
      "timeout_ms": 3000
    },
    // Maximal Marginal Relevance diversity reordering, applied after composite
    // ranking (see "MMR Diversity Reranking" below). Set enabled: false to
    // restore composite-relevance-only ordering exactly.
    "mmr": {
      "enabled": true,
      "lambda": 0.7,
      "candidate_pool_multiplier": 3,
      "candidate_pool_cap": 50
    },
    // Multi-query expansion: semantic search/recall embed and search more than
    // one representation of the query, merging candidates by id (max score
    // wins) before ranking (see "Multi-Query Expansion" below).
    "query_expansion": {
      "enabled": true,
      // Upper bound on total variants searched (original + keyword-stripped +
      // LLM-generated), regardless of llm_paraphrase.variant_count.
      "max_variants": 2,
      // Deterministic, no-model variant: the query with English stopwords
      // removed, searched alongside the original whenever it differs and is
      // non-empty.
      "keyword_stripped": true,
      // Opt-in, model-backed variant generation. Off by default: this is the
      // first live-path LLM chat dependency and adds latency/cost per call.
      "llm_paraphrase": {
        "enabled": false,
        // "paraphrase": reword the query. "hyde": generate a hypothetical
        // answer passage and embed that instead (can improve recall, at the
        // cost of possible hallucinated specifics - see README below).
        "mode": "paraphrase",
        "variant_count": 2,
        // Chat-completion request timeout; any failure (timeout, non-2xx,
        // missing key) degrades silently to the no-model variants above.
        "timeout_ms": 3000
      }
    }
  },

  // Security settings
  "security": {
    // Reject non-loopback HTTP bindings by default (fail-closed)
    "require_loopback_http": true,
    // Explicitly allow unauthenticated external HTTP (logs a high-visibility warning)
    "allow_unauthenticated_http": false,
    // Expose operator actions (`repair` and `backup restore`) to MCP and REST
    // callers. Default false keeps them CLI-only; `backup create` and
    // `backup list` stay available over MCP and REST either way.
    "expose_admin_tools": false,
    // Extra full origins (scheme://host[:port]) accepted in the Origin header
    // alongside loopback origins on every route (see Origin and Host Checks).
    "allowed_origins": [],
    // Extra host names (no port) accepted in the Host header. Always enforced
    // alongside loopback names when no bearer token is set; enforced when a
    // token is set only if this list is non-empty (see Origin and Host Checks).
    "allowed_hosts": [],
    // Redact token values in structured logs
    "log_redaction": true,
    // Max requests per minute per client IP for HTTP transport
    "rate_limit_rpm": 100,
    // Hard cap on the rate limiter's client-bucket map (see Rate Limiting).
    "rate_limit_max_buckets": 10000,
    // Maximum HTTP request body size in bytes
    "max_request_size_bytes": 1048576,
    // Express "trust proxy" setting. false (default) = req.ip is the direct
    // socket peer (loopback-accurate). A positive integer = trust exactly
    // that many reverse-proxy hops (req.ip honors X-Forwarded-For from the
    // right-most untrusted entry). An array of strings = trust only hops
    // matching those IPs/subnets. The legacy boolean true ("trust every
    // hop") is no longer accepted — see Proxy Trust.
    "trust_proxy": false
  },

  // Auto-inject payload budget (for memory://inject and memory://inject/{hint})
  "auto_inject": {
    // Budget quantity, interpreted per budget_unit below
    "max_chars": 30000,
    // Token budget (null = unlimited, character budget applies)
    "max_tokens": null,
    // Fraction of the budget reserved for the memory section, so category
    // content can no longer consume the entire payload before a single
    // memory is injected. 0 restores the pre-existing behavior where
    // categories may use the whole budget.
    "memory_budget_fraction": 0.4,
    // 'chars' (default): max_chars is a character budget, unchanged from
    // before this option existed. 'tokens': max_chars is treated as an
    // estimated token budget (chars/4, no tokenizer dependency), scaling
    // every section's effective character budget by 4x.
    "budget_unit": "chars",
    // Greedy near-duplicate suppression within the hint-selected memory
    // section: a candidate exceeding deduplication.similarity_threshold
    // similarity to an already-selected memory is skipped. Pinned memories
    // are exempt in both directions.
    "dedup_suppression": true,
    // Whether pinned memories are always included in the memory section
    // (see defaults.pin_limit_per_namespace, and remember/tag's `pinned`
    // parameter). false disables the step entirely; the pin cap is still
    // enforced at write time regardless.
    "pinned_enabled": true
  },

  // Observability settings
  "observability": {
    // Enable in-process metrics collection
    "metrics_enabled": false,
    // Use structured JSON logging (via pino)
    "structured_logging": true,
    // Log level: "debug" | "info" | "warn" | "error"
    "log_level": "info"
  },

  // Ingestion pipeline settings
  "pipeline": {
    // Enable LLM-backed multi-candidate extraction: splits multi-fact `remember`
    // content into atomic candidate memories before dedup/write. Defaults to
    // false — opt in deliberately, since enabling it spends an LLM call (cost +
    // latency) on every sufficiently long `remember`. When false, or when no API
    // key resolves, extraction always emits exactly one candidate (today's
    // behavior).
    "extraction_enabled": false,
    // Chat-completions model used for extraction
    "extraction_model": "gpt-4o-mini",
    // Env var name for the extraction model API key; falls back to OPENAI_API_KEY
    "extraction_model_env": "BHGBRAIN_EXTRACTION_API_KEY",
    // Content shorter than this (chars) skips the LLM call entirely and goes
    // straight to single-candidate extraction
    "extraction_min_chars": 120,
    // Candidates beyond this cap are dropped (not merged), logged, and counted
    "extraction_max_candidates": 6,
    // Extraction request timeout in milliseconds, enforced via AbortController
    "extraction_timeout_ms": 4000,
    // When true, fall back to checksum + full-text-similarity dedup if embedding is unavailable
    "fallback_to_threshold_dedup": true,
    // Enable an optional LLM-backed summarization tier: a cheap chat-completion
    // call produces the memory's `summary` field instead of the free, built-in
    // extractive summarizer. Defaults to false — like extraction, this is a new
    // external call with cost/latency implications, opt in deliberately. Any
    // failure (missing key, non-2xx, timeout, network error) falls back to the
    // extractive tier for that write; summarization never blocks or fails a
    // `remember`/`revert` call.
    "summarization_enabled": false,
    // Chat-completions model used for summarization
    "summarization_model": "gpt-4o-mini",
    // Env var name for the summarization model API key. Defaults to the same
    // variable as extraction_model_env (both are cheap-model write-path calls
    // against the same OpenAI account) — point it elsewhere for a separate
    // key. Like extraction_model_env, falls back to OPENAI_API_KEY when
    // unset.
    "summarization_model_env": "BHGBRAIN_EXTRACTION_API_KEY",
    // Summarization request timeout in milliseconds, enforced via AbortController
    "summarization_timeout_ms": 3000,
    // Deterministic, dependency-free content tagging: derives additional tags
    // from code-shaped tokens, file paths, repo shorthand (owner/repo), and
    // @mentions found in the normalized content, and unions them with any
    // caller-supplied tags. No LLM call, no network. false restores exact
    // pre-feature behavior (candidate tags are exactly the caller-supplied
    // tags). See "Auto-Tagging" below.
    "auto_tag_enabled": true,
    // Upper bound on auto-derived tags added per memory, before merging with
    // caller-supplied tags and trimming to the 20-tag-per-memory cap
    // (trimming always prefers caller-supplied tags).
    "auto_tag_max_per_memory": 6
  },

  // Controls the quality tier used to generate each memory's `summary` field.
  // true (default): a dependency-free extractive summarizer scores every
  // sentence in the content by term frequency and picks the most representative
  // one (falling back further to the LLM tier above when
  // pipeline.summarization_enabled is true and it resolves). false: the
  // cheapest possible path — summary is just the first line of content,
  // truncated to 120 chars — regardless of pipeline.summarization_enabled.
  "auto_summarize": true
}
```

### Azure Entra ID (managed identity)

BHGBrain can call Azure AI Foundry with a Microsoft Entra token from a managed
identity instead of a stored API key. This is the keyless mode: nothing to
provision in the environment, nothing to rotate, and no key can leak into
logs. It works for embeddings and for every chat feature.

- **Embeddings:** set `embedding.azure.auth` to `"entra"`. The provider sends
  `Authorization: Bearer <token>` instead of the `api-key` header, and
  `AZURE_FOUNDRY_API_KEY` is not read.
- **Chat features** (extraction, summarization, rerank, query expansion,
  contradiction detection, distillation): set `llm.auth` to `"entra"` and point
  `llm.base_url` at the Foundry resource, e.g.
  `https://<resource_name>.openai.azure.com/openai/v1`. Every chat feature then
  authenticates with the managed identity instead of its per-feature API key,
  and its `model` must equal a deployment name on that resource.
- **Identity:** the machine or container needs a managed identity (system-
  assigned by default; set `entra.client_id` for a user-assigned one) holding
  the **Cognitive Services OpenAI User** role on the Foundry account. The token
  scope defaults to `https://cognitiveservices.azure.com/.default`
  (`entra.scope`); tokens are refreshed before they expire.
- **Failures:** a missing identity or missing role never crashes the server —
  the `embedding` health component reports `degraded` and the affected feature
  fails (or degrades) per its own contract. No token, key, or authorization
  header ever appears in logs or error bodies.
- **Provisioning:** `scripts/azure/Deploy-AzureFoundry.ps1 -ManagedIdentityPrincipalId <object-id> [-ChatModel <model>] [-DisableKeyAuth]`
  assigns the role, optionally deploys a chat model, can switch the account to
  Entra-only authentication, and writes `embedding.azure.auth: "entra"` into
  `config.json` (no key persisted). See
  [`scripts/azure/README.md`](./scripts/azure/README.md).

With the default `"api-key"` modes, behaviour is exactly as before this
feature existed.

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `OPENAI_API_KEY` | Yes (for OpenAI provider) | — | OpenAI API key. Server starts in **degraded mode** if missing — semantic search and ingestion will fail, but fulltext search and category reads still work. |
| `AZURE_FOUNDRY_API_KEY` | Yes (for Azure provider with `embedding.azure.auth = "api-key"`, the default) | — | Azure API key for Azure OpenAI-compatible embeddings endpoint. Not read at all with `embedding.azure.auth = "entra"` (managed-identity token). |
| `BHGBRAIN_TOKEN` | Required for non-loopback HTTP | — | Bearer token for HTTP authentication. Server **refuses to start** if the host is non-loopback and this is unset (unless `allow_unauthenticated_http: true`). |
| `QDRANT_API_KEY` | Required for Qdrant Cloud | — | Set `qdrant.api_key_env` in config to the name of this variable. The default config field name is `QDRANT_API_KEY`. |
| `BHGBRAIN_DEVICE_ID` | No | Auto-generated from hostname | Override the device identifier for multi-device setups. See [Device Identity Resolution](#device-identity-resolution). |
| `BHGBRAIN_EXTRACTION_API_KEY` | No | Falls back to `OPENAI_API_KEY` | API key for the LLM extraction model, used when `pipeline.extraction_enabled` is `true`. Also the default value of `pipeline.summarization_model_env` (used when `pipeline.summarization_enabled` is `true`) — point that field at a different variable if you want a separate key for summarization; whichever variable `summarization_model_env` names, it falls back to `OPENAI_API_KEY` the same way `extraction_model_env` does. Also read by multi-query expansion's LLM paraphrase/HyDE phase (`search.query_expansion.llm_paraphrase.enabled`, see [Multi-Query Expansion](#multi-query-expansion)) and contradiction detection (`pipeline.contradiction_detection.enabled`, see [Deduplication](#deduplication)), both of which resolve the key from `pipeline.extraction_model_env` the same way, falling back to `OPENAI_API_KEY` when unset. |
| `BHGBRAIN_RERANK_API_KEY` | No | — (**no** fallback to `OPENAI_API_KEY`) | API key for the opt-in `recall` rerank stage, used when `search.rerank.enabled` is `true`. Unlike `BHGBRAIN_EXTRACTION_API_KEY`, this has no implicit fallback — enabling reranking is a deliberate, separately-keyed opt-in that never silently consumes the embedding or extraction key/budget. See [Rerank](#rerank). |

Generate a secure bearer token:

```bash
bhgbrain server token
# or without the CLI:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Running the Server

### stdio mode (MCP over stdin/stdout)

This is the default mode used by MCP clients like Claude Desktop. The `--stdio` flag explicitly requests stdio transport.

```bash
# Development (no build required)
npm run dev

# Production via CLI
node dist/index.js --stdio

# With a custom config file
node dist/index.js --stdio --config=/path/to/config.json
```

> **Log routing in stdio mode:** When `--stdio` is active, all structured logs (pino) are automatically redirected to **stderr**. This is required because stdout is exclusively reserved for the MCP JSON-RPC protocol. Mixing log output into stdout would corrupt the MCP handshake and cause clients to fail to load the server. To capture logs when running in stdio mode, redirect stderr: `node dist/index.js --stdio 2>bhgbrain.log`

### HTTP mode

> This transport serves real MCP over HTTP — the **Streamable HTTP** transport at
> `/mcp`, so multiple MCP clients can share one long-running server process — alongside
> a plain REST convenience API (`POST /tool/:name`, `GET /resource`) for scripts,
> health probes, and the CLI. See
> [MCP Client Configuration](#mcp-client-configuration) for how to point a
> Streamable-HTTP-capable client at `/mcp`.

HTTP is enabled by default on `127.0.0.1:3721`. Set `BHGBRAIN_TOKEN` before starting if you want authenticated access:

```bash
export OPENAI_API_KEY=sk-...
export BHGBRAIN_TOKEN=<your-token>
node dist/index.js
```

The server listens at `http://127.0.0.1:3721` by default. Available HTTP endpoints:

| Endpoint | Auth Required | Description |
|---|---|---|
| `GET /health/live` | No | Liveness: terse, no dependency I/O — safe to poll at any rate |
| `GET /health/ready` | No | Readiness: cached SQLite/Qdrant check; 503 when a required dependency is degraded |
| `GET /health` | Yes | Full diagnostic snapshot (embedding, retention, schedulers, circuit breakers, etc.) |
| `POST /mcp` | Yes | MCP Streamable HTTP on MCP SDK v2: serves `2026-07-28` (no handshake) and `2025`-era clients statelessly — no session id is issued or required |
| `GET /mcp` | Yes | `405` — the stateless transport offers no standalone event stream |
| `DELETE /mcp` | Yes | `405` — there is no session to terminate |
| `POST /tool/:name` | Yes | REST convenience: invoke a named MCP tool directly |
| `GET /resource?uri=...` | Yes | REST convenience: read an MCP resource by URI directly |
| `GET /metrics` | Yes | Prometheus-format metrics (if `metrics_enabled: true`) |

Every `POST /mcp` request is served on its own: each gets a fresh, in-memory
MCP server and transport sharing the same underlying storage as the REST
endpoints, and nothing is retained after the response closes. No
`Mcp-Session-Id` is issued or required — a request that carries one (left over
from before the upgrade) is served with the header ignored — so an idle client,
a server restart, or a never-initialized client never needs to re-`initialize`.
`GET /mcp` and `DELETE /mcp` answer `405`. See
[Health & Metrics](#health--metrics) for the full sessionless details.

**Protocol revisions (`2026-07-28` and `2025`-era):** BHGBrain runs on MCP SDK v2
(`@modelcontextprotocol/server` and `@modelcontextprotocol/node`). A `2026-07-28`
client sends `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: <method>`, and — for
`tools/call`, `resources/read`, and `prompts/get` — `Mcp-Name: <name>` on every
request, with no prior `initialize` handshake; a request whose headers contradict
its JSON-RPC body (or names an unsupported version) is refused with `400` before
any tool runs. `2025`-era clients (for example Kimi CLI today) that open with
`initialize` (such as `2025-11-25`) keep working statelessly with plain JSON
replies. Both stdio (`--stdio`) and HTTP serve both eras, and every MCP request
logs `mcp_request` with its `era` (`modern` or `legacy`). Long-running tool calls
(`import`, `repair`, `consolidate list`, `backup create`) stop at their next safe
point if the client disconnects or cancels, and `import` and `repair` stream
`notifications/progress` when the request carries a `_meta.progressToken`.

Health check examples:

```bash
curl http://127.0.0.1:3721/health/live
curl http://127.0.0.1:3721/health/ready
curl -H "Authorization: Bearer <your-token>" http://127.0.0.1:3721/health
```

Tool call example over HTTP:

```bash
curl -X POST http://127.0.0.1:3721/tool/remember \
  -H "Authorization: Bearer <your-token>" \
  -H "Content-Type: application/json" \
  -d '{"content": "Our auth service uses JWT with 1h expiry", "type": "semantic", "tags": ["auth", "architecture"]}'
```

---

## MCP Client Configuration

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "bhgbrain": {
      "command": "node",
      "args": ["C:/path/to/BHGBrain/dist/index.js"],
      "env": {
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### Claude Desktop (globally installed CLI)

```json
{
  "mcpServers": {
    "bhgbrain": {
      "command": "bhgbrain",
      "args": ["server", "start"],
      "env": {
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### OpenClaw / mcporter (Streamable HTTP transport)

BHGBrain's HTTP server speaks real MCP at `/mcp` via the **Streamable HTTP**
transport (see [HTTP mode](#http-mode)) — start the server once and point every MCP
client at the same URL so they share one long-running process and one SQLite/Qdrant
backend, instead of each client spawning its own isolated `--stdio` child:

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "http",
      "url": "http://127.0.0.1:3721/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

Start the server first (`node dist/index.js` or `bhgbrain server start`) with
`BHGBRAIN_TOKEN` set to the same value used in the header above.

#### stdio transport (spawn-per-client alternative)

Clients that only support stdio (or that must not share a running server) can still
spawn their own `bhgbrain-server --stdio` child process. This is fully supported, but
each client that does this gets its own isolated process — no state is shared with
other clients until it's written through to SQLite/Qdrant.

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "stdio",
      "command": "bhgbrain-server",
      "args": ["--stdio"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "QDRANT_API_KEY": "..."
      }
    }
  }
}
```

Or against a source checkout rather than the globally installed binary:

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "stdio",
      "command": "node",
      "args": ["/path/to/BHGBrain/dist/index.js", "--stdio"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "QDRANT_API_KEY": "..."
      }
    }
  }
}
```

> **Running OpenClaw inside WSL or a container with the stdio transport?** BHGBrain
> must be installed in that same environment. stdio means the client spawns the server
> as a child process, so the server cannot live in a separate distro or container. The
> Streamable HTTP transport above avoids this entirely — point clients in any
> environment at the same `http://host:3721/mcp` URL. To share memory across separate
> server instances instead, give each install its own SQLite and point them all at the
> same Qdrant cluster — see [Multi-Device Memory](#multi-device-memory).

---

## Multi-Device Memory

BHGBrain supports running multiple instances across different machines (e.g., a primary workstation and a cloud dev box) that share the same Qdrant Cloud backend. Each instance maintains its own local SQLite database while reading from and writing to a shared vector store.

### How It Works

```mermaid
graph TD
    subgraph DevA["Device A (Workstation)"]
        SA["SQLite (local)<br/>device_id: ws-1"]
    end

    subgraph DevB["Device B (Cloud PC)"]
        SB["SQLite (local)<br/>device_id: w365"]
    end

    SA -->|"write + read"| QC
    SB -->|"write + read"| QC

    subgraph QC["Qdrant Cloud (shared backend)"]
        V["vectors"]
        CP["content payload"]
        DI["device_id index"]
    end

    SA -.->|"fallback search<br/>for Device B memories"| QC
    SB -.->|"fallback search<br/>for Device A memories"| QC

    classDef device fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef sqlite fill:#e8a838,stroke:#b8841c,color:#fff
    classDef qdrant fill:#d94a6e,stroke:#a83050,color:#fff

    class SA,SB sqlite
    class V,CP,DI qdrant
```

Every memory write stores the full content in both SQLite (local) and the Qdrant payload (shared). This means:

- **No single point of failure**: If a device's SQLite is lost, content can be recovered from Qdrant.
- **Cross-device visibility**: All devices see all memories via Qdrant, even if their local SQLite only has a subset.
- **Provenance tracking**: Every memory is tagged with the `device_id` of the instance that created it.

### Device Identity Resolution

Each BHGBrain instance resolves a stable `device_id` on startup, using this priority order:

1. **Environment variable**: `BHGBRAIN_DEVICE_ID` — takes precedence over a persisted value, matching the "env vars win" contract used for every other `BHGBRAIN_*` override (see [Config vs. environment](#configuration)). When it overrides a previously persisted `device.id`, the new value is re-persisted.
2. **Explicit/persisted config**: `device.id` field in `config.json`
3. **Auto-generated**: Derived from `os.hostname()`, lowercased and sanitized to `[a-zA-Z0-9._-]`

On first run, the resolved ID is persisted to `config.json` so it remains stable across restarts, even if the hostname changes later. `config.json` is rewritten only when the device id was newly synthesized or changed by an env override — a steady-state boot with an already-persisted, unchanged id performs no write.

```jsonc
// config.json — device section
{
  "device": {
    "id": "cpc-kevin-98f91"   // auto-generated from hostname, or set explicitly
  }
}
```

The `device_id` appears in:
- Every Qdrant payload (as a keyword-indexed field)
- Every SQLite memory record
- Search results (so callers can identify which device created a memory)

### Shared Qdrant, Local SQLite

Each device maintains its own SQLite database independently. There is no sync protocol between devices — Qdrant is the shared layer.

**What each device sees:**

| Source | Device A sees | Device B sees |
|---|---|---|
| Device A's memories (via local SQLite) | ✅ Full record | ❌ Not in local SQLite |
| Device A's memories (via Qdrant fallback) | ✅ Full record | ✅ Content from Qdrant payload |
| Device B's memories (via local SQLite) | ❌ Not in local SQLite | ✅ Full record |
| Device B's memories (via Qdrant fallback) | ✅ Content from Qdrant payload | ✅ Full record |

When a search returns a memory that exists in Qdrant but not in the local SQLite, BHGBrain constructs the result from the Qdrant payload instead of silently dropping it. This means both devices get full search results regardless of which device created the memory.

### Repair and Recovery

```mermaid
flowchart TD
    START["repair tool invoked"] --> SCROLL["Scroll all bhgbrain_*<br/>Qdrant collections"]
    SCROLL --> LOOP{"Next point?"}
    LOOP -->|Yes| CHECK{"Point ID exists<br/>in local SQLite?"}
    CHECK -->|Yes| SKIP1["Skip<br/><i>already_in_sqlite++</i>"]
    SKIP1 --> LOOP
    CHECK -->|No| CONTENT{"Has content<br/>in Qdrant payload?"}
    CONTENT -->|No| SKIP2["Skip<br/><i>skipped_no_content++</i><br/><i>(pre-1.3 memory)</i>"]
    SKIP2 --> LOOP
    CONTENT -->|Yes| INSERT["Insert into SQLite<br/><i>Preserve original device_id</i><br/><i>recovered++</i>"]
    INSERT --> LOOP
    LOOP -->|"No more points"| REPORT["Report Stats<br/><i>collections scanned</i><br/><i>points scanned</i><br/><i>recovered / skipped / errors</i>"]

    classDef start fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef skip fill:#6c757d,stroke:#495057,color:#fff
    classDef recover fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef report fill:#8b5cf6,stroke:#6d3fc4,color:#fff

    class START start
    class SKIP1,SKIP2 skip
    class INSERT recover
    class REPORT report
```

The `repair` tool reconstructs a device's local SQLite from Qdrant. Use it after:

- Setting up a new device that shares an existing Qdrant backend
- Recovering from SQLite data loss
- Migrating to a new machine

> **CLI-only by default:** `security.expose_admin_tools` defaults to `false`, so
> `repair` is not offered to MCP or REST callers. Run it from the command line
> (`bhgbrain repair --from-qdrant`, `bhgbrain repair --re-embed`, or
> `bhgbrain repair --reconcile`), or set
> `security.expose_admin_tools: true` to enable it over MCP and REST (see
> [Operator Tool Exposure](#operator-tool-exposure)).

```json
// Preview what would be recovered (no changes)
{ "dry_run": true }

// Recover all memories from Qdrant into local SQLite
{ "dry_run": false }

// Recover only memories created by a specific device
{ "device_id": "cpc-kevin-98f91", "dry_run": false }
```

The repair tool:
- Scrolls all points across all `bhgbrain_*` Qdrant collections
- Inserts any memory with `content` in its Qdrant payload that is missing from local SQLite
- Preserves the original `device_id` provenance (or tags with the local device's ID if none exists)
- Reports: collections scanned, points scanned, recovered, skipped (no content), errors

**Note**: Memories stored before the content-in-Qdrant feature was added (pre-1.3) do not have content in their Qdrant payload and cannot be recovered via repair. Only metadata (tags, type, importance) survives for those entries.

**Automatic hydration on every startup, resumably.** The same recovery also runs
automatically on every server startup (not just `repair --from-qdrant`), scoped per
Qdrant collection rather than gated on the local memory count: each collection's
outcome is durably recorded (`complete` or `failed`) in local SQLite, so a collection
that fails to hydrate (a transient network/Qdrant error, not a per-point data issue —
see the note above) is retried on the *next* startup instead of a successfully-hydrated
earlier collection permanently masking the failure. A collection already recorded
`complete` is skipped (not rescrolled) on the automatic path, so a fully-hydrated store
pays only for a cheap Qdrant collection-list call on every boot, not a full rescan —
`bhgbrain repair --from-qdrant`, in contrast, always does a full rescan of every
collection regardless of recorded state, since that command is itself a deliberate
recovery request. `health://status`'s `components.bootstrap_hydration` reports
`"degraded"` for as long as any collection is recorded `failed`, naming it, so a stuck
collection is visible without reading logs.

### Embedding Model Migration

Every vector is stamped at write time with a provider-qualified identity —
`<provider>/<model>@<dimensions>` (e.g. `openai/text-embedding-3-small@1536`) — on
both the SQLite row and the Qdrant payload. The store also remembers this identity as
its expectation, adopted the first time it is written after startup.

This exists because mixing embedding spaces is silent corruption: if you change
`embedding.provider` or `embedding.model` in `config.json` while dimensions stay the
same (e.g. switching to an Azure deployment of the same model family), nothing at the
Qdrant layer detects it — new vectors land in the same collection as old ones, cosine
similarity across the two spaces is meaningless, and both recall relevance and
deduplication (the closest-candidate and candidate-window scores feeding the 0.92/0.98 thresholds) silently corrode.
A dimension change fails loudly with an opaque Qdrant error instead; provenance
stamping makes the same class of problem loud and actionable in both cases.

**What happens after a model change:**

1. On the next startup (or health check), the store's recorded expected identity no
   longer matches the active configuration. The `embedding` health component degrades
   with a message naming both identities, and a structured `embedding_identity_mismatch`
   warning is logged.
2. While `embedding.refuse_writes_on_model_mismatch` is `true` (the default),
   vector-producing writes (remember, tag-triggered re-embeds, restore reconciliation)
   fail with an actionable `CONFLICT` error naming the re-embed path. Reads keep
   working — recall and search still serve the old vectors, just at degraded health.
3. Run the migration:

   ```bash
   bhgbrain repair --re-embed              # migrate stale-stamped rows
   bhgbrain repair --re-embed --dry-run    # preview how many rows would be re-embedded
   bhgbrain repair --re-embed --include-legacy   # also sweep up pre-provenance rows (no stamp at all)
   ```

   Or, when `security.expose_admin_tools: true` is set, via the `repair` MCP/REST
   tool with `mode: "re-embed"` (see
   [MCP Tools Reference](#mcp-tools-reference)). The migration re-embeds mismatched
   memories in bounded, resumable batches — the stamp itself is the progress marker,
   so an interrupted run resumes without repeating completed rows, and a single
   memory's embed/upsert failure is isolated rather than aborting the batch.
4. Once no stale-stamped rows remain, the store's expected identity updates
   automatically and the `embedding` health degradation clears — no restart needed.

**Notes:**
- Legacy rows written before provenance stamping have no stamp (`null`) and are
  treated as "unknown" — excluded from re-embed unless `--include-legacy` /
  `include_legacy: true` is passed, so a first upgrade doesn't trigger a surprise
  full-corpus re-embed (and its embedding API cost) on its own.
- Re-embedding is always operator-initiated — it is never triggered automatically,
  because it calls the paid embedding API once per migrated memory.
- Set `embedding.refuse_writes_on_model_mismatch` to `false` only if you intentionally
  want writes to proceed and mix embedding spaces (e.g. a deliberate, monitored
  migration window) — the stamp still records what happened.
- Archived memories are never re-embedded; their vectors are already gone by design
  (see [Decay, Cleanup, and Archiving](#decay-cleanup-and-archiving)).

### Multi-Device Configuration Example

**Device A** (`config.json`):
```jsonc
{
  "device": { "id": "workstation" },
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

**Device B** (`config.json`):
```jsonc
{
  "device": { "id": "cloud-pc" },
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

Both point to the same Qdrant cluster. Each gets its own `device_id`. All memories flow to the same vector collections and are visible to both instances.

---

## Memory Management

This section describes the complete memory lifecycle - from ingestion through classification, deduplication, access tracking, promotion, decay, and eventual expiration or permanent retention.

### Memory Data Model

Every memory stored in BHGBrain is a `MemoryRecord` with the following fields:

| Field | Type | Description |
|---|---|---|
| `id` | `string (UUID)` | Globally unique identifier |
| `namespace` | `string` | Scoping namespace (e.g., `"global"`, `"project/alpha"`, `"user/kevin"`) |
| `collection` | `string` | Sub-grouping within a namespace (e.g., `"general"`, `"architecture"`, `"decisions"`) |
| `type` | `"episodic" \| "semantic" \| "procedural"` | Memory type (see Memory Types) |
| `category` | `string \| null` | Category name if this memory is attached to a persistent policy category |
| `content` | `string` | The full memory content (up to 100,000 characters) |
| `summary` | `string` | Auto-generated first-line summary (up to 120 characters) |
| `tags` | `string[]` | Free-form tags (alphanumeric + hyphens, max 20 tags, max 100 chars each). Includes both caller-supplied tags and any content-derived tags auto-tagging adds — see [Auto-Tagging](#auto-tagging). |
| `source` | `"cli" \| "api" \| "agent" \| "import" \| "distillation"` | How the memory was created. `"distillation"` is written only by the scheduled distillation job (see [Memory Distillation](#memory-distillation)) |
| `checksum` | `string` | SHA-256 hash of normalized content (used for exact deduplication) |
| `embedding` | `number[]` | Vector embedding (not stored in SQLite; lives in Qdrant) |
| `importance` | `number (0-1)` | Importance score (default 0.5) |
| `retention_tier` | `"T0" \| "T1" \| "T2" \| "T3"` | Lifecycle tier governing TTL and cleanup behavior |
| `expires_at` | `string (ISO 8601) \| null` | Expiry timestamp (null for T0 - never expires) |
| `decay_eligible` | `boolean` | Whether the memory participates in TTL cleanup (false for T0) |
| `review_due` | `string (ISO 8601) \| null` | T1 review date (set to created_at + 365 days; reset on access) |
| `access_count` | `number` | Number of times this memory has been retrieved |
| `last_accessed` | `string (ISO 8601)` | Timestamp of most recent retrieval |
| `last_operation` | `"ADD" \| "UPDATE" \| "DELETE" \| "NOOP"` | Most recent write operation applied |
| `merged_from` | `string \| null` | ID of the memory this was merged from (dedup UPDATE path) |
| `derived_from` | `string[] \| null` | IDs of the archived T2/T3 episodic source memories this memory was distilled from. Set only by the distillation job; `null` for every ordinary write (see [Memory Distillation](#memory-distillation)) |
| `archived` | `boolean` | Whether this memory is soft-archived (excluded from search/recall) |
| `vector_synced` | `boolean` | Whether the Qdrant vector is in sync with SQLite state |
| `pinned` | `boolean` | Whether this memory is always included in [`memory://inject`](#memoryinject---session-context-injection) payloads, bounded by `defaults.pin_limit_per_namespace`; has no effect on `search`/`recall` |
| `device_id` | `string \| null` | Identifier of the BHGBrain instance that created this memory (see [Multi-Device Memory](#multi-device-memory)) |
| `created_at` | `string (ISO 8601)` | Creation timestamp |
| `updated_at` | `string (ISO 8601)` | Last update timestamp |
| `last_accessed` | `string (ISO 8601)` | Last retrieval timestamp |

#### SQLite Schema

The `memories` table has comprehensive indexes for efficient filtering:

```sql
CREATE INDEX idx_memories_namespace   ON memories(namespace);
CREATE INDEX idx_memories_collection  ON memories(namespace, collection);
CREATE INDEX idx_memories_checksum    ON memories(namespace, checksum);
CREATE INDEX idx_memories_type        ON memories(namespace, type);
CREATE INDEX idx_memories_category    ON memories(category);
CREATE INDEX idx_memories_tier        ON memories(namespace, collection, retention_tier);
CREATE INDEX idx_memories_expiry      ON memories(decay_eligible, expires_at);
CREATE INDEX idx_memories_review_due  ON memories(retention_tier, review_due);
CREATE INDEX idx_memories_archived    ON memories(archived);
CREATE INDEX idx_memories_vector_sync ON memories(vector_synced);
CREATE INDEX idx_memories_pinned      ON memories(namespace, pinned);
```

#### Qdrant Payload Indexes

Each Qdrant collection maintains the following payload indexes for efficient vector-side filtering:

- `namespace` (keyword)
- `type` (keyword)
- `retention_tier` (keyword)
- `decay_eligible` (boolean)
- `expires_at` (integer — stored as Unix epoch seconds)
- `device_id` (keyword)

---

### Memory Types

Every memory is classified into one of three semantic types. The type is used for filtering in recall and search, and it influences the default retention tier assigned during ingestion.

| Type | Meaning | Typical Contents | Default Tier |
|---|---|---|---|
| `episodic` | A specific event, observation, or occurrence at a point in time | Meeting outcomes, debugging sessions, task context, what happened during a sprint | `T2` (operational) |
| `semantic` | A fact, concept, or piece of knowledge not tied to a specific time | How a system works, what a term means, a configuration value, a data model | `T2` (operational) |
| `procedural` | A process, workflow, or how-to instruction | Runbooks, deployment steps, coding standards, how to perform a task | `T1` (institutional) |

**How type affects tier assignment:**
- `source: agent` + `type: procedural` → auto-assigned `T1` (institutional)
- `source: agent` + `type: episodic` → auto-assigned `T2` (operational)
- `source: cli` (any type) → auto-assigned `T2` (operational)
- `source: import` with T0 content signals → `T0` regardless of type

If you do not provide a type, the pipeline defaults to `"semantic"`.

---

### Namespaces and Collections

**Namespaces** are top-level scoping identifiers that isolate memories from different contexts, users, or projects. All tool operations require a namespace (default: `"global"`).

- Namespace pattern: `^[a-zA-Z0-9/-]{1,200}$` - alphanumeric characters, hyphens, and forward slashes
- Examples: `"global"`, `"project/alpha"`, `"user/kevin"`, `"tenant/acme-corp"`
- Memories in different namespaces are never returned in each other's searches
- Each namespace+collection pair maps to a separate Qdrant collection (named `bhgbrain_{namespace}_{collection}`)

**Collections** are sub-groups within a namespace. They allow you to partition memories by topic or purpose without creating entirely separate namespaces.

- Collection pattern: `^[a-zA-Z0-9-]{1,100}$`
- Examples: `"general"`, `"architecture"`, `"decisions"`, `"onboarding"`
- Collections are tracked in the SQLite `collections` table with their embedding model and dimensions locked at creation time - you cannot mix embedding models within a collection
- Use the `collections` MCP tool to list, create, or delete collections

**Isolation guarantees:**
- SQLite queries always filter by `namespace` first
- Qdrant searches include a `namespace` payload filter even when searching a specific collection
- Deleting a collection removes all associated memories from both SQLite and Qdrant

---

### Retention Tiers

Every memory is assigned a **retention tier** at ingestion time that governs its entire lifecycle - how long it lives, how it's cleaned up, how strictly it's deduplicated, and whether it ever expires.

| Tier | Label | Default TTL | Decay Eligible | Examples |
|---|---|---|---|---|
| `T0` | **Foundational** | Never (permanent) | No | Architecture references, legal requirements, company policies, compliance mandates, accounting standards, ADRs, security runbooks |
| `T1` | **Institutional** | 365 days from last access | Yes (with review_due tracking) | Software design decisions, API contracts, deployment runbooks, coding standards, vendor agreements, procedural knowledge |
| `T2` | **Operational** | 90 days from last access | Yes | Project status, sprint decisions, meeting outcomes, technical investigations, current task context |
| `T3` | **Transient** | 30 days from last access | Yes | Trouble tickets, email summaries, daily reports, ad-hoc debugging sessions, short-lived task notes |

**Key properties by tier:**

- **T0**: `expires_at` is always `null`. `decay_eligible` is always `false`. T0 memories cannot be automatically cleaned up. Updates to T0 memories trigger a revision snapshot in the `memory_revisions` table (append-only history). T0 memories never decay in composite ranking (`decay_per_day.T0` defaults to `0`), giving them a durable ranking edge across all search modes.

- **T1**: `review_due` is set to `created_at + 365 days` and reset on each access. Memories approaching their `expires_at` are flagged with `expiring_soon: true` in search results.

- **T2**: The default tier for most memories. 90-day sliding window - every access resets the TTL clock.

- **T3**: The most aggressive tier. Pattern-matched transient content (tickets, emails, standup notes) is automatically classified here. 30-day sliding window.

**Capacity budgets:**

| Tier | Default Budget | Notes |
|---|---|---|
| T0 | Unlimited | Foundational knowledge must always fit |
| T1 | 100,000 | Institutional knowledge |
| T2 | 200,000 | Operational memories |
| T3 | 200,000 | Transient memories |

When a tier budget is exceeded, the health endpoint reports `degraded` and the cleanup job prioritizes that tier on the next cycle.

---

### Tier Lifecycle - Assignment, Promotion, Sliding Window

#### Tier Assignment

Tier assignment happens during the write pipeline, in this priority order:

1. **Explicit caller override:** If `retention_tier` is passed to the `remember` tool, it is used unconditionally.

2. **Category-based:** If the memory is attached to a category (via the `category` field), it is always `T0`. Categories represent persistent policy slots and never expire.

3. **Source + type heuristics:**
   - `source: agent` + `type: procedural` → `T1`
   - `source: agent` + `type: episodic` → `T2`
   - `source: cli` → `T2`

4. **Content pattern matching for transient signals (→ T3):**
   - Jira/ticket references: `JIRA-1234`, `incident-456`, `case-789`
   - Email metadata: `From:`, `Subject:`, `fw:`, `re:`
   - Temporal markers: `today`, `this week`, `by friday`, `standup`, `meeting minutes`, `action items`
   - Quarter references: `Q1 2026`, `Q3 2025`

5. **T0 keyword signals (→ T0 for imports):**
   If `source: import` and the content or tags contain any of:
   `architecture`, `design decision`, `adr`, `rfc`, `contract`, `schema`, `legal`, `compliance`, `policy`, `standard`, `accounting`, `security`, `runbook`
   → assigned `T0`.

6. **T0 keyword signals (→ T0 for any source):**
   The same T0 keywords are checked for all sources (the T3 transient patterns are checked first). If a T0 keyword matches without a transient pattern, the memory is `T0`.

7. **Default:** `T2` - the safe, forgiving default.

```mermaid
flowchart TD
    START["Memory Ingested"] --> Q1{"Explicit<br/>retention_tier<br/>provided?"}
    Q1 -->|Yes| USE["Use provided tier"]
    Q1 -->|No| Q2{"Has category?"}
    Q2 -->|Yes| T0A["T0 — Foundational"]
    Q2 -->|No| Q3{"source:agent +<br/>type:procedural?"}
    Q3 -->|Yes| T1A["T1 — Institutional"]
    Q3 -->|No| Q4{"source:agent +<br/>type:episodic?"}
    Q4 -->|Yes| T2A["T2 — Operational"]
    Q4 -->|No| Q5{"Transient pattern<br/>match?<br/><i>JIRA-1234, From:, standup...</i>"}
    Q5 -->|Yes| T3A["T3 — Transient"]
    Q5 -->|No| Q6{"T0 keyword<br/>match?<br/><i>architecture, compliance...</i>"}
    Q6 -->|Yes| T0B["T0 — Foundational"]
    Q6 -->|No| T2B["T2 — Default"]

    classDef t0 fill:#dc3545,stroke:#a71d2a,color:#fff
    classDef t1 fill:#e8a838,stroke:#b8841c,color:#fff
    classDef t2 fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef t3 fill:#6c757d,stroke:#495057,color:#fff
    classDef decision fill:#f0f4f8,stroke:#4a90d9,color:#333

    class T0A,T0B t0
    class T1A t1
    class T2A,T2B,USE t2
    class T3A t3
```

#### Tier Metadata Computed at Assignment

```typescript
{
  retention_tier: "T2",               // assigned tier
  expires_at: "2026-06-14T12:00:00Z", // created_at + TTL days
  decay_eligible: true,               // false only for T0
  review_due: null                    // set for T1 only
}
```

For T1 memories, `review_due` is set to `created_at + tier_ttl.T1` (default 365 days) and is reset on every retrieval.

#### Auto-Promotion on Access

When a memory in tier `T2` or `T3` reaches the access threshold (`auto_promote_access_threshold`, default 5), it is automatically promoted one tier:

- `T3` → `T2`
- `T2` → `T1`

Promotion cannot happen automatically to `T0`. Manual upgrade to `T0` is possible by passing `retention_tier: "T0"` on a subsequent `remember` call (which triggers the UPDATE path) or via the CLI's `bhgbrain tier set <id> T0`.

Promotion is **monotonic** - automatic demotion never occurs. Tier demotion requires explicit user action.

When a memory is promoted, its `expires_at` is recomputed from the new tier's TTL using the current timestamp as the sliding window anchor.

```mermaid
stateDiagram-v2
    [*] --> T3: New memory<br/>assigned T3

    T3: T3 — Transient<br/>TTL: 30 days
    T2: T2 — Operational<br/>TTL: 90 days
    T1: T1 — Institutional<br/>TTL: 365 days
    T0: T0 — Foundational<br/>TTL: ∞ (never)

    T3 --> T2: Auto-promote<br/>(5 accesses)
    T2 --> T1: Auto-promote<br/>(5 accesses)
    T1 --> T0: Manual only<br/>(explicit tier set)

    T3 --> Expired: TTL exceeded<br/>(no access in 30d)
    T2 --> Expired: TTL exceeded<br/>(no access in 90d)
    T1 --> Expired: TTL exceeded<br/>(no access in 365d)

    T3 --> T3: Access resets<br/>sliding window
    T2 --> T2: Access resets<br/>sliding window
    T1 --> T1: Access resets<br/>sliding window

    Expired --> Archive: archive_before_delete<br/>= true
    Expired --> Deleted: archive_before_delete<br/>= false
    Archive --> Deleted: Cleanup cycle

    [*] --> T2: Default assignment
    [*] --> T0: Category or<br/>explicit T0
    [*] --> T1: agent + procedural
```

#### Sliding Window Expiration

When `sliding_window_enabled: true` (the default), every successful retrieval via `recall`, `search`, or `memory://inject` resets the TTL clock:

```
new expires_at = max(current expires_at, now + tier_ttl)
```

This means an actively-used memory never expires, while a memory that is never retrieved hits its TTL and is cleaned up. Memories that are accessed once at the last minute get a full new TTL window from that access.

Access tracking is performed in batch after every search (up to 5-second deferred flush) to avoid synchronous database writes on the read path.

---

### Deduplication

BHGBrain prevents storing duplicate or near-duplicate content through a two-phase deduplication pipeline.

```mermaid
flowchart TD
    A["Incoming Content"] --> B["Content Normalization<br/><i>strip controls, collapse blanks</i>"]
    B --> C{"Secret Detected?"}
    C -->|Yes| REJECT["❌ REJECT<br/>INVALID_INPUT"]
    C -->|No| D["SHA-256 Checksum"]
    D --> E{"Exact Match<br/>in namespace?"}
    E -->|Yes| NOOP1["🔄 NOOP<br/>Return existing ID"]
    E -->|No| F["Embed Content<br/><i>OpenAI text-embedding-3-small</i>"]
    F --> G["Semantic Dedup<br/>Top-10 similarity search"]
    G --> H{"Highest Cosine<br/>Similarity Score"}
    H -->|"score ≥ noop threshold"| NOOP2["🔄 NOOP<br/>Near-duplicate found"]
    H -->|"score ≥ update threshold"| UPD["✏️ UPDATE Path"]
    H -->|"score < update threshold"| WIN{"candidate_window:<br/>N corroborators ≥<br/>(update − margin)?"}
    WIN -->|"Yes (≥ corroboration_count)"| CORR["✏️ UPDATE Path<br/>(corroborated)"]
    WIN -->|"No"| ADD["➕ ADD Path"]

    UPD --> U1["Merge tags (union)"]
    CORR --> U1
    U1 --> U2["Replace content"]
    U2 --> U3["importance = max(old, new)"]
    U3 --> U4["SQLite UPDATE"]
    U4 --> U5["Qdrant Upsert"]

    ADD --> A1["Tier Assignment"]
    A1 --> A2["SQLite INSERT"]
    A2 --> A3["Qdrant Upsert"]

    classDef reject fill:#dc3545,stroke:#a71d2a,color:#fff
    classDef noop fill:#6c757d,stroke:#495057,color:#fff
    classDef update fill:#e8a838,stroke:#b8841c,color:#fff
    classDef add fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef process fill:#4a90d9,stroke:#2c5f8a,color:#fff

    class REJECT reject
    class NOOP1,NOOP2 noop
    class UPD,CORR,U1,U2,U3,U4,U5 update
    class ADD,A1,A2,A3 add
    class A,B,C,D,E,F,G,H,WIN process
```

#### Phase 1: Exact Deduplication (Checksum)

Before any embedding is generated, the normalized content is hashed with SHA-256. If a memory with the same namespace and checksum already exists (and is not archived), the operation returns `NOOP` immediately without any API calls.

```
checksum = SHA-256(normalizeContent(content))
```

#### Phase 2: Semantic Deduplication (Vector Similarity)

If no exact match is found, the content is embedded and the top 10 most similar existing memories in the collection are retrieved from Qdrant. Based on cosine similarity scores and the memory's assigned tier, one of four decisions is made:

| Decision | Condition | Effect |
|---|---|---|
| `NOOP` | Closest candidate's score ≥ noop threshold | Content is considered a duplicate; return the existing memory's ID without writing |
| `DELETE` | Closest candidate's score ≥ update threshold **and** the content explicitly invalidates the match (e.g. "no longer true", "correction:", "forget that") | The existing memory is deleted and the candidate is stored as a new memory referencing it via `merged_from` |
| `DELETE` (opt-in) | Closest candidate's score is in the update band, the phrase heuristic above did **not** fire, `pipeline.contradiction_detection.enabled` is `true`, and an LLM entailment check classifies the candidate as `contradict` relative to the matched memory | Same effect as the phrase-triggered `DELETE` above — the existing memory is deleted and the candidate is stored as a new memory referencing it via `merged_from` |
| `UPDATE` | Closest candidate's score ≥ update threshold | Content is an update of existing; merge tags, update content and checksum, preserve ID |
| `UPDATE` (corroborated) | Closest candidate's score < update threshold, **but** at least `deduplication.corroboration_count` candidates within the top `deduplication.candidate_window` (including the closest) score ≥ `update threshold − deduplication.corroboration_margin` | Several near-identical memories independently cluster near the threshold; merge into the highest-scoring candidate exactly as a direct `UPDATE` would |
| `ADD` | Closest candidate's score < update threshold and no corroborated cluster is found | Genuinely new memory; create with a new UUID |

The diagram above shows the NOOP/UPDATE/ADD paths; DELETE is a variant of the UPDATE path taken when either the phrase-based invalidation heuristic fires, or (opt-in, see below) an LLM entailment check classifies an update-band candidate as contradicting the existing memory. NOOP and DELETE are always decided against the single closest candidate only — corroboration never applies to them (see "Candidate window and corroboration" below).

**Contradiction detection (opt-in, default off):** the phrase heuristic above only catches candidates that explicitly say they're a correction ("no longer true", "correction:", ...). A same-topic candidate that conflicts without using one of those phrases — e.g. "We migrated to Postgres" arriving when the store already has "we use MySQL" — silently falls through to `UPDATE` and both facts coexist. Setting `pipeline.contradiction_detection.enabled: true` closes that gap: for candidates that land in the update band *and* don't already trip the phrase heuristic, the pipeline makes one LLM call (reusing the `pipeline.extraction_model` / `pipeline.extraction_model_env` credentials — no separate model or API key configuration) that classifies the candidate against the matched memory as `agree`, `refine`, or `contradict`. Only `contradict` changes behavior, routing to the same delete-and-replace path as the phrase heuristic; `agree`/`refine` fall through to the existing `UPDATE` merge, identical to today's behavior. The phrase heuristic is always checked first and short-circuits without an LLM call whenever it matches, so explicit corrections stay free and instant.

| `pipeline.contradiction_detection.*` field | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Turns the LLM entailment check on for update-band writes. Off by default: zero behavior change, zero extra latency/cost, until an operator opts in. |
| `timeout_ms` | `5000` | Upper bound on the entailment call. On timeout, network error, non-2xx response, or an unparseable/off-list classification, the pipeline fails open — proceeds exactly as if the feature were disabled for that write — and logs a `contradiction_check_degraded` warning rather than blocking or rejecting the write. |

**Trade-off to weigh before enabling:** today's gap is a false *negative* (a real contradiction goes undetected; both memories persist, and a later explicit correction still fixes it). An LLM misclassifying `refine` as `contradict` is a false *positive* that silently deletes a memory that was still true — and because delete-and-replace does not preserve the deleted memory's content in memory revision history, that loss is not trivially recoverable. The check is prompted conservatively (temperature 0, "not confident → not contradict") and ships default-off for this reason; enable it with that trade-off in mind.

**Tier-specific deduplication thresholds:**

The base `similarity_threshold` (default 0.92) is adjusted per tier because T0/T1 memories require stricter matching (near-duplicates may represent intentional versioning), and T3 is more aggressive:

| Tier | NOOP threshold | UPDATE threshold |
|---|---|---|
| `T0` | 0.98 | max(base, 0.95) |
| `T1` | 0.98 | max(base, 0.95) |
| `T2` | 0.98 | base (0.92) |
| `T3` | 0.95 | max(base, 0.90) |

**Candidate window and corroboration:**

The Qdrant similarity search already fetches the top 10 candidates, but by default the classifier only inspects the single closest one for NOOP/DELETE/direct-UPDATE decisions. When that closest candidate falls *below* the update threshold, the pipeline additionally checks whether several other candidates independently cluster near the same threshold — several near-restatements of the same fact should merge into one memory rather than each ADD-ing a fresh variant. Concretely: within the top `deduplication.candidate_window` candidates (default 5, capped at 10 — the ceiling already fetched), if at least `deduplication.corroboration_count` (default 2) of them score at or above `update threshold − deduplication.corroboration_margin` (default 0.03), the write classifies `UPDATE` against the highest-scoring of those candidates instead of `ADD`. This is a one-way escalation only: it can turn an `ADD` into an `UPDATE`, but never changes a `NOOP` or `DELETE` decision, and it always targets the highest-scoring candidate (no new tie-breaking logic). Set `deduplication.corroboration_enabled: false` to disable this path entirely and restore pre-widening single-candidate-only classification; this is independent of `deduplication.enabled`, which turns off semantic dedup altogether. When the corroboration path fires it emits a structured `corroborated_dedup` warning log (`targetId`, `topScore`, `corroborators`) so operators can monitor how often it triggers and tune the margin/count.

**UPDATE merge behavior:**
- Tags are unioned (existing tags ∪ new tags)
- Content is replaced with the new version
- Importance is set to `max(existing importance, new importance)`
- Retention tier and expiry are recalculated from the new content's classification

**Fallback behavior:**
If the embedding provider is unavailable and `pipeline.fallback_to_threshold_dedup: true`, the pipeline degrades to a vectorless dedup path instead of failing the write. Exact-checksum matches still short-circuit to `NOOP` as in Phase 1. For everything else, the pipeline uses SQLite full-text search over the same namespace/collection to find the closest existing memory and scores it with a deterministic word-overlap similarity (not the vector cosine score); at or above the `update` threshold the content is merged into that memory (`UPDATE`, with `vector_synced: false`), otherwise it is written as a new memory in SQLite only (`ADD`, `vector_synced: false`). Either way the memory is available for fulltext search but not semantic search until Qdrant sync is restored, and entering this path logs a structured `degraded_write` warning.

---

### Auto-Tagging

Most writes carry no caller-supplied tags, which leaves the `tags` filter on
`recall`/`search` and fulltext search's 2× tag-match weight with nothing to act on.
When `pipeline.auto_tag_enabled` is `true` (default), the write pipeline runs a
deterministic, dependency-free extractor over the normalized content of every
candidate — no LLM call, no network — and unions the results with any
caller-supplied tags. Extraction happens before dedup classification, so it never
changes whether a write is `ADD`/`UPDATE`/`DELETE`/`NOOP`.

**Extraction categories** (in priority order — higher-priority categories are kept
first if the combined tag set must be trimmed):

1. **Code-shaped tokens** — markdown inline-code spans (`` `useEffect` ``) and
   camelCase/PascalCase/`snake_case`/dotted identifiers (`extractionEnabled`,
   `search.ranking.enabled`), with a 5-character floor to cut noise from short
   accidental matches.
2. **File paths** — slash-separated paths ending in a recognized extension
   (`src/pipeline/index.ts`), plus a closed set of bare dotted filenames
   (`package.json`, `README.md`, `Dockerfile`, ...) matched without a directory.
3. **Repo shorthand** — two-segment `owner/repo`-shaped slash tokens whose trailing
   segment has no recognized extension (`bhgbrain/core`); a token whose trailing
   segment does have one is classified as a file path instead.
4. **@-mentions** — `@handle`-shaped tokens not immediately preceded by a word
   character, excluding email addresses (`jsmith@example.com` produces no mention
   tag).

**Slugification:** every matched token is normalized to satisfy `TagSchema`
(`^[a-zA-Z0-9-]+$`, max 100 chars) unchanged — lowercased, a leading `@` mapped to an
`at-` prefix (so `@jsmith` → `at-jsmith` instead of colliding with a plain word tag),
every run of other characters collapsed to a single `-`, leading/trailing `-`
trimmed, and truncated to 100 characters. Candidates that slugify to fewer than 2
characters are dropped. Examples: `src/pipeline/index.ts` → `src-pipeline-index-ts`,
`bhgbrain/core` → `bhgbrain-core`, `` `useEffect` `` → `useeffect`.

**Merging and caps:** auto-derived tags are deduplicated and unioned with
caller-supplied tags (`caller tags ∪ auto tags`, caller tags always listed first),
then trimmed to the existing 20-tag-per-memory cap — trimming always drops
auto-derived tags first, never a caller-supplied one. On `UPDATE`, auto-derived tags
flow into the existing tag-merge union exactly like any other candidate tag.

| Config field | Default | Meaning |
|---|---|---|
| `pipeline.auto_tag_enabled` | `true` | Kill switch. `false` restores exact pre-feature behavior: candidate tags are exactly the caller-supplied `tags` input. |
| `pipeline.auto_tag_max_per_memory` | `6` | Upper bound on auto-derived tags added per memory, applied before merging with caller-supplied tags. |

No schema or storage changes: auto-derived tags are stored as ordinary `tags` array
entries — same column, same fulltext 2× weighting, same `tags` filter push-down on
`recall`/`search`. `import` and `remember` both route through the same write
pipeline, so both benefit without separate wiring.

**Known imprecision:** pattern-based extraction occasionally tags ordinary
capitalized prose or brand names that happen to be camelCase/PascalCase-shaped
(e.g. `GitHub` → `github`) — this is accepted as inherent to a deterministic v1
extractor rather than semantic understanding; use the `tag` tool's `remove` action to
correct outliers, or set `pipeline.auto_tag_enabled: false` to disable extraction
entirely.

---

### Content Provenance

`remember`'s `origin`/`confidence` fields let a caller record *where a memory's
content came from* and *how much to trust it* — distinct from `embedding_model`
(see [Embedding Model Migration](#embedding-model-migration)), which records which
embedding model produced the *vector*, not where the belief came from.

- **`origin`** (`{ session_id?, tool?, repo?, branch? }`, all optional free-form
  strings) identifies the session/tool/repo/branch that produced a memory. `null`
  when the caller supplies nothing — the common case, and always the case for
  memories written before this field existed. Not derived automatically from the
  MCP transport: there is no standardized session/tool identity across clients
  (Claude CLI, Codex, Gemini, ...), so this is caller-supplied only.
- **`confidence`** (`number`, `[0, 1]`) is how much to trust a memory's content.
  When a `remember` call omits it, it defaults per-`source` from
  `pipeline.default_confidence` (config, defaults `cli: 1.0, api: 1.0, agent: 0.7,
  import: 0.5`) — an explicit user statement defaults to full trust, an agent's
  inference defaults lower. On a dedup **UPDATE**, `confidence` merges via
  `max(existing, incoming)` (a second confirmation never lowers trust, same policy
  as `importance`); `origin` is replaced only when the incoming call supplies one,
  otherwise the existing origin is kept.

Both fields are surfaced on every read path that already returns memory records —
`recall`, `search`, `memory://{id}`, `memory://list` — no new tool or resource.
Example `remember` call:

```json
{
  "content": "The user said the deploy window is Tuesdays 2-4pm UTC.",
  "origin": { "session_id": "sess-abc123", "tool": "claude-code", "repo": "BHGBrain", "branch": "main" },
  "confidence": 1.0
}
```

| Config field | Default | Meaning |
|---|---|---|
| `pipeline.default_confidence.cli` | `1.0` | Default `confidence` for `source: "cli"` writes that omit it. |
| `pipeline.default_confidence.api` | `1.0` | Default `confidence` for `source: "api"` writes that omit it. |
| `pipeline.default_confidence.agent` | `0.7` | Default `confidence` for `source: "agent"` writes that omit it. |
| `pipeline.default_confidence.import` | `0.5` | Default `confidence` for `source: "import"` writes that omit it. |

---

### Content Normalization

Before checksumming, embedding, or storing, all content goes through the normalization pipeline:

1. **Control character stripping:** ASCII control characters (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F, 0x7F) are removed. Line feed (0x0A) and carriage return (0x0D) are preserved.

2. **CRLF normalization:** `\r\n` → `\n`

3. **Trailing whitespace removal:** Spaces and tabs at the end of lines are stripped.

4. **Excessive blank line collapsing:** Three or more consecutive newlines are collapsed to two.

5. **Leading/trailing whitespace trimming:** The entire string is trimmed.

6. **Secret detection:** Before storage, content is checked against patterns for common credential formats:
   - `api_key=...`, `secret=...`, `token=...`, `password=...`
   - AWS access key IDs (`AKIA...`)
   - GitHub personal access tokens (`ghp_...`)
   - OpenAI API keys (`sk-...`)
   - PEM private keys (`-----BEGIN ... PRIVATE KEY-----`)

   If a secret is detected, the write is **rejected** with `INVALID_INPUT`:
   > `Content appears to contain credentials or secrets. Memory rejected for safety.`

7. **Summary generation:** The first line of the normalized content is extracted as the summary (truncated to 120 characters with `...` if longer). The summary is stored in SQLite and used for lightweight display without fetching full content.

---

### Importance Scoring

Every memory has an `importance` field - a float from 0.0 to 1.0.

**Default:** `0.5` if not provided by the caller.

**How it's used:**
- During deduplication UPDATE merges, importance is set to `max(existing, new)` - importance only increases through merges.
- Stale memory candidates (flagged by the consolidation pass) must have `importance < 0.5` and no category to be eligible for the stale marking pass. This protects high-importance memories from being marked stale.
- Future LLM-based extraction may assign importance based on content analysis.

**Setting importance:**
Pass `importance` explicitly in the `remember` tool. Values range from `0.0` (very low value, should decay aggressively) to `1.0` (critical, should be preserved).

```json
{
  "content": "Our HIPAA BAA requires all PHI to be encrypted at rest using AES-256",
  "type": "semantic",
  "tags": ["compliance", "hipaa", "security"],
  "importance": 0.9,
  "retention_tier": "T0"
}
```

---

### Categories - Persistent Policy Slots

Categories are a special storage mechanism for persistent, always-injected policy context. Unlike regular memories (which are retrieved via semantic search), category content is always included in the `memory://inject` resource payload.

Categories are designed for information that should always be present in the AI's context window: company values, architectural principles, coding standards, and similar standing policies.

#### Category Slots

Each category is assigned to one of four named slots:

| Slot | Purpose | Examples |
|---|---|---|
| `company-values` | Core principles, culture, brand voice | "We prioritize security over speed", "Never store PII in logs" |
| `architecture` | System architecture, component topology, key design decisions | Service map, API contracts, technology choices |
| `coding-requirements` | Coding standards, conventions, required patterns | "Always use async/await", "Use Zod for all validation", naming conventions |
| `custom` | Anything else that warrants always-on context | Project-specific rules, disambiguation guides, entity maps |

#### Category Behavior

- Categories are **always T0** - they never expire, never decay, and cannot be cleaned up by the retention system.
- Category content is stored as full text in SQLite (not embedded in Qdrant).
- In the `memory://inject` payload, category content is prepended before any regular memories.
- Categories support revisions - when you update a category with `category set`, the `revision` counter increments.
- Category names must be unique. You can have multiple categories per slot (e.g., `"api-contracts"` and `"database-schema"` both in the `"architecture"` slot).
- Category content can be up to 100,000 characters.

#### Managing Categories

```json
// List all categories
{ "action": "list" }

// Get a specific category
{ "action": "get", "name": "api-contracts" }

// Create or update a category
{
  "action": "set",
  "name": "coding-standards",
  "slot": "coding-requirements",
  "content": "## Coding Standards\n\n- Use TypeScript strict mode\n- All functions must have JSDoc comments\n- Tests required for all public APIs"
}

// Delete a category
{ "action": "delete", "name": "coding-standards" }
```

---

### Decay, Cleanup, and Archiving

#### Background Cleanup

The server runs a scheduled cleanup job (default: daily at 2:00 AM UTC, configurable via `retention.cleanup_schedule` as a cron expression; disable with `retention.scheduled_cleanup_enabled: false`). It runs on the same code path as the manual `bhgbrain gc` command, so scheduled and manual runs behave identically.

**Cleanup phases:**

1. **Identify expired memories:** Query SQLite for all memories where `decay_eligible = true` AND `expires_at < now()`. Only `T2`/`T3` are eligible for direct archive-and-delete:
   - `T0` is always excluded (T0 is never decay eligible).
   - `T1` is never directly deleted. Expired or `review_due`-past `T1` memories are surfaced as **review candidates** in the GC result instead, so an operator can decide whether to promote, re-save, or manually delete them — or, via MCP, list them with `review_list` and disposition them through the `review` tool (`action: "keep"` / `"archive"`; see [MCP Tools Reference](#mcp-tools-reference)).

2. **Archive before delete (if enabled):** For each `T2`/`T3` candidate, write a summary record to the `memory_archive` table and log a distinct `ARCHIVE` audit event:

   ```sql
   memory_archive {
     id            INTEGER (autoincrement)
     memory_id     TEXT    -- original memory UUID
     summary       TEXT    -- the memory's summary text
     tier          TEXT    -- tier it was in when deleted
     namespace     TEXT    -- namespace it belonged to
     created_at    TEXT    -- original creation timestamp
     expired_at    TEXT    -- when cleanup ran
     access_count  INTEGER -- total accesses during lifetime
     tags          TEXT    -- JSON array of tags
   }
   ```

   If archiving a given memory fails, that memory is skipped for deletion (never deleted without a durable archive row when archival is enabled) and the run is reported degraded rather than aborting or throwing.

3. **Delete from Qdrant:** Batch delete all expired point IDs from their respective Qdrant collections.

4. **Delete from SQLite:** Remove expired rows from the `memories` and `memories_fts` tables.

5. **Audit log:** Each confirmed deletion is recorded in the `audit_log` table with `operation: FORGET` and `client_id: "system"`. Archival, promotion, T0 revision, and archive restore each get their own distinct operation code (`ARCHIVE`, `PROMOTE`, `REVISE`, `RESTORE`) rather than collapsing into generic `ADD`/`UPDATE`/`FORGET` entries — every lifecycle-transition event's `details` column carries a JSON payload of `{memory_id, prior_tier, new_tier, actor, timestamp, action}`.

6. **Compaction (threshold-driven, not per-delete):** For each namespace/collection this run deleted from, once the deleted-vector ratio crosses `retention.compaction_deleted_threshold`, the run nudges Qdrant's segment optimizer to reclaim space via `optimizers_config.deleted_threshold`.

7. **History-table pruning:** `audit_log` (newest `retention.audit_log_max_entries` rows, by timestamp) and `memory_revisions` (highest `retention.revisions_per_memory_max` revisions per memory) are trimmed to their configured caps — both insert-only tables otherwise grow forever. Either cap set to `null` disables its prune. Skipped entirely on a dry run. Pruned counts are reported as `audit_pruned`/`revisions_pruned` in the GC result and logged in the `retention_gc` event.

8. **Flush:** SQLite is flushed atomically to disk after all deletions.

9. **Health signal:** If any archive or delete step failed partway through, the run's outcome is persisted and surfaces as a degraded `retention` component in `health://status` until the next clean GC run.

A GC run — manual or scheduled — never throws out to its caller: unexpected failures are caught, the in-progress lifecycle lock is always released, and the result is reported as `degraded: true` with whatever work completed intact.

#### T0 Revision History

When a T0 (foundational) memory is updated via the `remember` tool (triggering the UPDATE dedup path), the prior content is snapshotted into the `memory_revisions` table before the update is applied:

```sql
memory_revisions {
  id         INTEGER (autoincrement)
  memory_id  TEXT    -- the T0 memory's UUID
  revision   INTEGER -- incrementing revision number
  content    TEXT    -- full prior content
  updated_at TEXT    -- when the update occurred
  updated_by TEXT    -- client_id that performed the update
}
```

Only T0 memories have revision history. The vector embedding in Qdrant always reflects the current content only.

Revision history is readable via the `revisions_list` tool or the `memory://{id}/revisions` resource, newest first. `revisions` (`action: "revert"`) restores a memory's content to a chosen prior revision — re-embedding, re-upserting the vector, and appending (not rewriting) the revert itself as a new history entry — and records a `REVISE` audit event naming the source revision. See [MCP Tools Reference](#mcp-tools-reference) and [MCP Resources](#mcp-resources).

#### Stale Marking (Consolidation Pass)

The `bhgbrain gc --consolidate` command (or `RetentionService.runConsolidation()`) performs a secondary pass that marks memories as **stale** candidates:

- Any memory not accessed in the last `retention.decay_after_days` (default 180) days is flagged as a stale candidate.
- Only memories with `importance < 0.5` and no category are eligible.
- Stale memories are not deleted immediately; they become candidates for the next GC cleanup cycle.

#### Archive Search and Restore

Deleted memories (when `archive_before_delete: true`) can be inspected and restored
from the CLI:

```bash
bhgbrain archive list                 # List recently archived memories
bhgbrain archive search <query>       # Search archived summaries by text
bhgbrain archive restore <memory_id>  # Restore an archived memory
```

**Restore semantics:** A restored memory is re-created as a **new** memory (at its
original tier) from the archived summary text. The original content (if longer than
the summary) cannot be recovered - the archive stores only the 120-character summary.
The restored memory receives fresh timestamps and a new UUID, and is re-embedded in
Qdrant. The CLI's `archive restore` additionally deletes the archive row once restored.

MCP clients have an equivalent path: the `search` tool's `include_archived` parameter
finds archived memories by summary/tag term — each whitespace-separated query term
must independently match the retained summary or tags (marked `archived: true`, never
access-recorded) — and the `review` tool's `restore` action recreates an active memory
from an archived record — tagged `restored-from-archive`, with the archive row
**retained** (unlike the CLI path) so its origin stays inspectable. See
[MCP Tools Reference](#mcp-tools-reference).

---

### Memory Distillation

<a id="memory-distillation"></a>

A scheduled "sleep" job that turns clusters of related, still-active `T2`/`T3`
`episodic` memories into a single durable `T1` `semantic` memory — e.g. five separate
memories like "deployed via GitHub Actions", "switched CI to Actions", "Actions runner
pinned to node20" become one memory: "we deploy via GitHub Actions." **Off by default**
(`retention.distillation.enabled: false`) — this is the only feature in BHGBrain that
makes an outbound LLM call, and archiving sources loses their full content
irreversibly, so it requires deliberate opt-in.

**Enabling it:**

1. Set `retention.distillation.enabled: true` in `config.json`.
2. Provision an extraction API key: `pipeline.extraction_model_env` (default
   `BHGBRAIN_EXTRACTION_API_KEY`) must resolve to a set environment variable — no new
   env var is introduced; distillation reuses the same key already documented for
   `pipeline.extraction_enabled` and `search.rerank`.

**How it works (each scheduled tick, or `bhgbrain distill`):**

1. **Cluster:** For each namespace/collection holding `T2`/`T3` `episodic` memories,
   fetch their vectors from Qdrant and greedily union-find memories whose cosine
   similarity is `≥ retention.distillation.similarity_threshold` (default `0.85`) into
   connected components. Clusters smaller than `min_cluster_size` (default `3`) are
   left alone; clusters larger than `max_cluster_size` (default `20`) are split into
   `max_cluster_size`-sized chunks. At most `max_clusters_per_run` (default `10`)
   clusters — the largest first — are processed per run.
2. **Distill:** For each qualifying cluster, its members' contents (oldest to newest)
   are sent to the configured `pipeline.extraction_model` as one chat-completion call,
   asking for a single consolidated fact. On conflicting sources, the prompt asks the
   model to prefer the most recently updated one — a mitigation, not entailment-based
   contradiction detection. A cluster is **skipped** (never a hard failure of the job)
   when no API key is configured or the LLM call fails; skips are counted by reason
   (`no_key` / `llm_error`).
3. **Write:** The consolidated fact is written through the same `remember` write
   pipeline every other memory goes through — checksum dedup, embedding, audit
   logging — with `source: "distillation"`, `type: "semantic"`, `retention_tier: "T1"`,
   and `derived_from` set to the cluster's source memory ids. A cluster that re-forms
   after a prior distillation run **updates** the earlier distilled memory (via the
   normal dedup path) instead of creating a duplicate.
4. **Archive sources:** Only after the distilled memory is confirmed durably written
   are the cluster's source memories archived and deleted through the same
   `memory_archive` path GC uses, with a dedicated `DISTILL` audit entry (`action:
   "distill"`) referencing both the new memory id and the archived source ids. If
   archival/deletion fails after a successful distilled write, the write is **not**
   rolled back — sources are left active and the run is reported degraded (a still-
   active source is safe: the next run may re-cluster it, and the dedup path UPDATEs
   rather than duplicates).

```bash
bhgbrain distill                      # Run distillation
bhgbrain distill --dry-run            # Show candidate clusters (ids + summaries) without calling the LLM or writing/archiving anything
```

`health://status`'s `retention.distillation` field reports `last_run_at`,
`last_run_degraded`, and cumulative `distilled_total`/`skipped_total` counts, and
`bhgbrain_distill_*` counters/histograms follow the same naming convention as
`bhgbrain_gc_*` (see [Health & Metrics](#health--metrics)).

---

### Pre-Expiry Warnings

Memories approaching expiration (within `retention.pre_expiry_warning_days` days, default 7) are flagged in search results:

```json
{
  "id": "...",
  "content": "...",
  "retention_tier": "T2",
  "expires_at": "2026-03-22T12:00:00Z",
  "expiring_soon": true
}
```

The `expiring_soon` flag appears in:
- `recall` results
- `search` results
- The `memory://inject` resource payload

This allows AI agents to notice when memories are about to expire and decide whether to promote them (by re-saving with an explicit `retention_tier: "T1"` or `"T0"`).

---

### Resource Limits and Capacity Budgets

BHGBrain monitors capacity and surfaces warnings through the health system:

| Limit | Config Key | Default | Behavior when exceeded |
|---|---|---|---|
| Max total memories | `retention.max_memories` | 500,000 | Health reports `degraded`; cleanup job prioritizes cleanup |
| Max DB size | `retention.max_db_size_gb` | 2 GB | Health reports `degraded` (monitored, not enforced) |
| Warn threshold | `retention.warn_at_percent` | 80% | Health reports `degraded` when `count > max_memories * 0.8` |
| T1 budget | `retention.tier_budgets.T1` | 100,000 | Health reports `over_capacity: true`; retention component degrades |
| T2 budget | `retention.tier_budgets.T2` | 200,000 | Same |
| T3 budget | `retention.tier_budgets.T3` | 200,000 | Same |

T0 has no capacity budget. Foundational knowledge must always be preserved.

The health endpoint's `retention.over_capacity` field is `true` if any configured budget is exceeded. The `retention.counts_by_tier` object shows the current count in each tier, which you can compare against your configured budgets.

---

## Search

BHGBrain supports three search modes that can be used independently or combined.

### Semantic Search

Semantic search uses OpenAI embeddings and Qdrant vector similarity (cosine distance) to find memories that are conceptually similar to the query - even if they use different words.

**How it works:**
1. The query string is embedded using the same model as stored memories (`text-embedding-3-small`, 1536 dimensions).
2. Qdrant is queried for the nearest neighbors in the target collection.
3. Qdrant applies payload filters to exclude expired memories: only memories where `decay_eligible = false` (T0/T1) OR `expires_at > now()` are returned.
4. Results are ranked by cosine similarity score (0.0-1.0, higher is more similar).
5. Access metadata is updated for each returned memory (access_count++, last_accessed, sliding window expiry reset).

**When to use:** Conceptual queries, questions about how something works, retrieving architectural decisions without knowing exact keywords.

**Requirements:** Requires the embedding provider to be healthy. Returns `EMBEDDING_UNAVAILABLE` error if OpenAI is unreachable.

```json
// Semantic search via the search tool
{
  "query": "how does authentication work",
  "mode": "semantic",
  "namespace": "global",
  "limit": 10
}
```

---

### Fulltext Search

Fulltext search uses a real SQLite FTS5 index to find memories containing specific words or phrases, with English stemming and BM25 relevance ranking.

**How it works:**
1. The query is split into lowercase terms.
2. Each term is matched against the `memories_fts` FTS5 virtual table (`content`/`summary`/`tags` columns, `porter unicode61` tokenizer) as a literal phrase, joined with `AND` — every term must match, and FTS5 query syntax embedded in a term (`NEAR`, `*`, parens, `AND`/`OR`, column filters) is treated as inert literal text rather than parsed as an operator.
3. The `porter` tokenizer stems both the index and the query, so a query term matches other inflected forms of the same word (e.g. "runs" matches "running"; "deploy" matches "deployed") - not just exact substrings.
4. Results are ranked with `bm25()`, weighting `summary` and `tags` matches 2x above `content` matches (mirroring the pre-FTS5 term-frequency weighting).
5. Archived memories are excluded (the FTS table is kept in sync with the main memories table - archived rows are removed from FTS).
6. Access metadata is updated for returned results.

**Fallback:** if the running SQLite build has no `fts5` module compiled in (verified via a startup capability probe, not assumed), fulltext search degrades to a legacy `LIKE '%term%'` matcher with a hand-rolled term-frequency rank instead of erroring. This is visible, not silent: `health://status`'s `sqlite` component carries a `message`, and a `fts5_unavailable` warning is logged once at startup. See [Health Endpoints](#health-endpoints).

**When to use:** Exact keyword searches, searching for specific identifiers (memory IDs, project names, system names), when you know the exact terminology used.

**Requirements:** Works even when the embedding provider is unavailable (no Qdrant needed for fulltext).

```json
// Fulltext search via the search tool
{
  "query": "JIRA-1234 authentication",
  "mode": "fulltext",
  "namespace": "global",
  "limit": 10
}
```

---

### Hybrid Search

```mermaid
flowchart TD
    Q["Search Query"] --> P1 & P2

    subgraph Semantic["Semantic Search"]
        P1["Embed Query<br/><i>OpenAI API</i>"] --> QD["Qdrant<br/>Vector Search"]
        QD --> SR["Ranked Results<br/><i>by cosine similarity</i>"]
    end

    subgraph Fulltext["Fulltext Search"]
        P2["Tokenize Query"] --> FTS["SQLite FTS5<br/>MATCH + porter stemming"]
        FTS --> FR["Ranked Results<br/><i>by BM25</i>"]
    end

    SR --> RRF["RRF Fusion<br/><i>semantic: 0.7 / fulltext: 0.3</i>"]
    FR --> RRF
    RRF --> RANK["Composite Ranking<br/><i>relevance x importance/access/decay prior</i>"]
    RANK --> TOP["Return Top N Results"]
    TOP --> TRACK["Update Access Tracking<br/><i>count++, sliding window reset</i>"]

    classDef search fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef fusion fill:#8b5cf6,stroke:#6d3fc4,color:#fff
    classDef result fill:#5ba85b,stroke:#3d7a3d,color:#fff

    class P1,QD,SR,P2,FTS,FR search
    class RRF,RANK fusion
    class TOP,TRACK result
```

Hybrid search combines semantic and fulltext results using **Reciprocal Rank Fusion (RRF)**, a rank-based fusion algorithm that is robust to score scale differences between the two retrieval systems.

**How it works:**
1. Both semantic search and fulltext search run independently (in parallel where possible).
2. Each method retrieves up to `limit * 2` candidates.
3. RRF fusion combines the ranked lists:

   ```
   RRF_score(item) = (semantic_weight / (K + semantic_rank))
                   + (fulltext_weight  / (K + fulltext_rank))
   ```

   Where `K = 60` (standard RRF constant), `semantic_weight = 0.7`, `fulltext_weight = 0.3` (configurable via `search.hybrid_weights`).

4. Items appearing in only one list receive `0` contribution from the other.
5. The merged list is sorted by RRF score (descending).
6. **Composite ranking** (see below) is applied to every mode's results, including this RRF score, and the list is re-sorted by the composite score.
7. The top `limit` results are returned.

**Graceful degradation:** If the embedding provider is unavailable, hybrid search silently falls back to fulltext-only results rather than erroring.

**When to use:** Default for most queries - hybrid search provides the best recall because a memory might be returned by semantic matching even if the keywords don't match, or by fulltext even if the embedding is slightly off.

```json
// Hybrid search (default mode)
{
  "query": "authentication JWT expiry",
  "mode": "hybrid",
  "namespace": "global",
  "limit": 10
}
```

---

### Composite Ranking

Every search mode (`semantic`, `fulltext`, `hybrid`) orders its results by a composite score rather than relevance alone. Relevance (cosine similarity, FTS rank, or RRF score, depending on mode) is multiplied by a **prior** derived from signals every memory already carries - `importance`, `access_count`, and how recently it was updated - so that a memory confirmed useful many times, marked important, or edited recently outranks an equally-relevant stale look-alike.

```
final_score = relevance x (w_base + w_importance x importance + w_access x log1p(access_count) / log1p(access_norm))
                        x exp(-decay_per_day[tier] x age_days)
```

- `w_base` is a fixed `1.0` and is not configurable.
- `age_days` is measured from `updated_at`, so an `UPDATE` resets a memory's effective age - a freshly edited memory is "young" again.
- `T0` memories have a `decay_per_day` of `0` by default and therefore never decay, giving foundational knowledge a durable edge (this replaces the old flat `+0.1` T0 boost).
- Access frequency is log-damped (`log1p`) so a handful of extra recalls cannot dominate the ordering, and normalized by `access_norm` (default `50`) so the access term stays roughly comparable in scale to the importance term.

**Configuration** (`search.ranking` in `config.json`, see [Configuration](#configuration)):

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Set `false` to disable composite ranking entirely and restore pure-relevance ordering. |
| `w_importance` | `0.3` | Weight applied to a memory's `importance` (0-1). |
| `w_access` | `0.2` | Weight applied to the log-damped access count. |
| `access_norm` | `50` | Normalizes the access-count term; larger values require more accesses to reach the same boost. |
| `decay_per_day.T0` / `T1` / `T2` / `T3` | `0` / `0.002` / `0.008` / `0.02` | Per-tier exponential decay rate applied to `age_days`. `T2`'s default gives a half-life of roughly 87 days, aligned with its 90-day TTL. |

**What composite ranking does *not* affect:** the raw `semantic_score` and `fulltext_score` fields on each result, and the field `recall`'s `min_score` threshold applies to (`semantic_score`) - see [Recall vs Search](#recall-vs-search---differences). Composite ranking changes result *ordering*, never which memories clear the `min_score` gate.

---

### Rerank

`recall` supports an opt-in stage that re-scores its candidate pool with an LLM relevance judgment before `min_score` filtering and truncation to `limit`. Composite ranking and MMR (above) both derive their ordering entirely from the query embedding — a coarse proxy that reliably narrows the field to a plausible top 20 but routinely misorders that top 20. Reranking spends one extra LLM call per `recall` to judge the query and each candidate's *text* together, at the cost of added latency.

**Disabled by default.** Stock installs never make the extra call — `recall` is byte-for-byte unchanged until `search.rerank.enabled: true` is set.

**Ranking pipeline order:** relevance → composite prior → MMR diversity reorder → **rerank** (`recall` only) → `min_score` filtering and truncation to `limit`.

**How it works:**
1. When enabled, `recall` widens its fetched candidate pool to at least `search.rerank.candidate_pool`.
2. The top `candidate_pool` candidates (by pre-rerank score) are sent to the configured LLM in a single batched call, alongside the query text.
3. The LLM returns a relevance judgment in `[0, 1]` per candidate. Each successfully-scored candidate's `score` is replaced with the clamped judgment (its raw value is also exposed as `rerank_score` on the result), and the full list is re-sorted by the new `score`.
4. Any candidate the response omits, or that fails to parse, keeps its pre-rerank `score` rather than being dropped.
5. `min_score` and `limit` are then applied exactly as before — `min_score` is calibrated against `semantic_score`, which reranking never touches, so filtering and result membership are unaffected by whether reranking ran.

**Failure is always graceful:** a provider error, timeout, or malformed response degrades to the pre-rerank order — `recall` never fails because reranking failed. The degradation is observable via a `search_rerank_degraded` metric counter and a structured `rerank_degraded` warning log.

**Scoped to `recall` only:** `search` and `memory://inject`/`memory://inject/{hint}` are unaffected by `search.rerank` configuration in this release.

**Configuration** (`search.rerank` in `config.json`, see [Configuration](#configuration)):

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Set `true` to turn on the rerank stage for `recall`. |
| `provider` | `"openai"` | Rerank provider. Currently the only supported value. |
| `candidate_pool` | `20` | How many of `recall`'s (already-ranked) candidates to send to the LLM per call, `1`-`50`. |
| `model` | `"gpt-4o-mini"` | Chat-completions model used for scoring. |
| `model_env` | `"BHGBRAIN_RERANK_API_KEY"` | Name of the environment variable holding the API key. **No fallback** to `OPENAI_API_KEY` — see [Environment Variables](#environment-variables). |
| `timeout_ms` | `3000` | Request timeout; a timeout degrades to the pre-rerank order like any other failure. |

**Independent of the extraction pipeline:** reranking resolves its own `search.rerank.model`/`model_env` and never reads `pipeline.extraction_model`/`extraction_model_env` — it works regardless of whether `pipeline.extraction_enabled` is set.

---

### MMR Diversity Reranking

`recall` and `search` (in `semantic` and `hybrid` modes) apply a further reordering pass after composite ranking: **Maximal Marginal Relevance (MMR)**. Composite ranking alone can still return a top-K dominated by several near-duplicate memories - two facts at 0.85 cosine similarity, say, both survive write-time dedup (which only collapses ≥ 0.92) and both rank near the top together. MMR trades a configurable amount of top-ranked relevance for diversity so the returned page spends its slots on *distinct* facts instead.

**Ranking pipeline order:** relevance (cosine / FTS rank / RRF) → composite prior (importance/access/decay) → **MMR diversity reorder** → downstream `min_score` / type / tags filtering and truncation to the caller's `limit`.

**How it works:**
1. `recall`/`search` fetch a wider candidate pool than `limit` (see Candidate pool sizing below) so there is genuine headroom to diversify among.
2. Each candidate's composite score is min-max normalized across the fetched pool, so `lambda` means the same thing regardless of whether the pool's scores are cosine-scale (semantic mode) or RRF-scale (hybrid mode, typically two orders of magnitude smaller).
3. Starting from the highest-scoring candidate, MMR greedily selects the next candidate maximizing `lambda * normalized_relevance - (1 - lambda) * max_similarity_to_already_selected`, where similarity is cosine similarity against every already-selected candidate that carries a vector.
4. This is a **full-pool reorder, never a truncator** - every candidate fetched is still present afterward, only reordered. `min_score`, type/tags filtering, and truncation to `limit` all run downstream, unaffected in mechanism, so a `min_score` gate can never under-return results just because MMR ran first.
5. Candidates missing a vector (a fulltext-only match in hybrid mode, for example) are never penalized and never able to penalize others - they contribute `0` similarity.

**Fulltext mode is unaffected:** `mode: 'fulltext'` carries no vectors to diversify against, so MMR never runs regardless of `search.mmr.enabled`.

**Configuration** (`search.mmr` in `config.json`, see [Configuration](#configuration)):

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Set `false` to disable MMR entirely and restore composite-relevance-only ordering exactly. |
| `lambda` | `0.7` | Relevance/diversity trade-off, `0`-`1`. Close to `1` approximates pure composite-relevance ordering; close to `0` favors dissimilarity among candidates over relevance. |
| `candidate_pool_multiplier` | `3` | Widens the pool fetched from the store to `limit * candidate_pool_multiplier` when MMR is eligible, giving genuine diversity headroom beyond the caller's `limit`. |
| `candidate_pool_cap` | `50` | Upper bound on the widened pool size, regardless of `limit * candidate_pool_multiplier`. |

**Not the same as `memory://inject/{hint}`'s near-duplicate suppression:** that resource template (see [MCP Resources Reference](#mcp-resources-reference)) already has its own, separate near-duplicate mechanism - a hard threshold drop (reusing `deduplication.similarity_threshold`, default `0.92`) rather than MMR's continuous relevance/diversity trade-off. The two are intentionally independent: `search.mmr` configuration has no effect on `memory://inject/{hint}`, and vice versa.

---

### Multi-Query Expansion

`recall` and `search` (in `semantic` and `hybrid` modes) embed and search more than one representation of the query, not just the literal string. A conversational query like "how do we deploy" can embed far enough from a memory phrased "deployment runs via `docker-compose up -d`" that cosine similarity lands below `min_score`, even though the memory plainly answers the question. Query expansion widens the candidate pool searched for a single call so a memory like that still surfaces.

**Ranking pipeline order:** query expansion (variant embed/search + merge) → relevance (cosine / FTS rank / RRF) → composite prior → MMR diversity reorder → downstream `min_score` / type / tags filtering and truncation to the caller's `limit`. Expansion only changes which candidates enter the pipeline; every stage after it is unaffected in mechanism.

**Two independently gated phases:**

1. **Keyword-stripped variant (default on, no model).** Alongside the original query, a deterministic variant with a small fixed set of English stopwords removed (e.g. "how do we deploy" → "deploy") is embedded and searched too, whenever it differs from the original and is non-empty. An all-stopword query ("is it") or an already-content-word-only query ("deploy production") produces no extra variant. Both embeds go through one batched `embedBatch` call, so this phase costs one extra Qdrant round trip, not an extra embedding API call.
2. **LLM paraphrase / HyDE (default off, model-gated).** When `search.query_expansion.llm_paraphrase.enabled` is `true` *and* an API key resolves (from `pipeline.extraction_model_env`, falling back to `OPENAI_API_KEY`), a chat-completion call generates 1-3 additional variants - either reworded paraphrases of the query (`mode: "paraphrase"`, the default) or a hypothetical answer passage to embed instead (`mode: "hyde"`). HyDE can improve recall but risks pulling the embedding toward hallucinated specifics (tool names, numbers) the query never mentioned, so it is opt-in rather than the default. Any failure - missing key, non-2xx response, timeout - degrades silently to the phase-1 variants; a search call never fails because paraphrase generation failed.

**Merging:** candidates from every searched variant are merged by memory id, keeping the **max** score per id (not summed or averaged - a memory matched by two variants isn't inflated relative to one matched by only its best variant), then truncated back to the caller's `limit` before scoring/ranking continue. This means `semantic_score` on a result now means "best score across every variant searched," rather than "score against the literal query" - a change in what the field represents, though its numeric range and calibration against `min_score`/composite ranking are unchanged.

**Not applied to fulltext:** standalone `mode: "fulltext"` and hybrid's fulltext leg always search the single original query string - the FTS5/BM25 index (see [Fulltext Search](#fulltext-search)) applies porter stemming to every term, which closes most of the inflection gap query expansion exists for, but it does not strip stopwords, so an all-stopword query still returns nothing via the fulltext leg.

**Configuration** (`search.query_expansion` in `config.json`, see [Configuration](#configuration)):

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Kill switch for the whole feature. `false` restores the pre-expansion, single-embed-per-query cost profile exactly. |
| `max_variants` | `2` | Upper bound on the total variant count (original + keyword-stripped + LLM), independent of `llm_paraphrase.variant_count`. Variants beyond the cap are dropped, not queued. |
| `keyword_stripped` | `true` | Enables phase 1 (the deterministic no-model variant). |
| `llm_paraphrase.enabled` | `false` | Enables phase 2. Requires a resolvable API key or LLM expansion is silently skipped (logged once at startup, not per call). |
| `llm_paraphrase.mode` | `"paraphrase"` | `"paraphrase"` rewords the query; `"hyde"` generates a hypothetical answer passage to embed. |
| `llm_paraphrase.variant_count` | `2` | How many paraphrase/HyDE variants to request per call (1-3). |
| `llm_paraphrase.timeout_ms` | `3000` | Chat-completion request timeout; a timeout counts as a failure and degrades to phase 1. |

---

### Recall vs Search - Differences

BHGBrain exposes two tools for memory retrieval with different semantics:

| Aspect | `recall` | `search` |
|---|---|---|
| **Primary purpose** | Retrieve memories most relevant to current context | Explore and investigate the memory store |
| **Search mode** | Always semantic (vector similarity) | Configurable: `semantic`, `fulltext`, or `hybrid` (default) |
| **Result limit** | 1-20 (default 5) | 1-50 (default 10) |
| **Score filtering** | `min_score` filter applied (default 0.6) | No score filter |
| **Type filtering** | Optional `type` filter (`episodic`/`semantic`/`procedural`) | No type filter |
| **Tag filtering** | Optional `tags` filter (any matching tag) | No tag filter |
| **Namespace** | Required (default `global`) | Required (default `global`) |
| **Collection** | Optional - omit to search across all collections | Optional |
| **Access tracking** | Yes - every recall updates access_count and sliding window | Yes - same behavior |
| **Intended caller** | AI agents during task execution | Humans or admin agents doing investigation |

**Score filtering in recall:**
The `min_score` parameter (default 0.6) acts as a quality gate - it is applied to the `semantic_score` field (cosine similarity), not the composite-ranked `score`, since `recall` runs in semantic mode - only memories with cosine similarity ≥ 0.6 are returned. This prevents irrelevant results. You can lower `min_score` to retrieve more results at the cost of precision.

```json
// Recall example - semantic, filtered by type and tags
{
  "query": "authentication architecture decisions",
  "namespace": "global",
  "type": "semantic",
  "tags": ["auth", "architecture"],
  "limit": 5,
  "min_score": 0.6
}
```

---

### Filtering

Both `recall` and `search` support namespace and collection scoping, plus time-scoped (`after`/`before`) filtering. `recall` additionally supports type and tag filtering.

**Namespace filtering:** Always applied. All searches are scoped to a single namespace. There is no cross-namespace search.

**Collection filtering:** Optional. If omitted:
- In semantic search, the Qdrant collection `bhgbrain_{namespace}_general` is searched (the default collection for the namespace).
- In fulltext search, all memories in the namespace are searched regardless of collection.

**Type filtering (`recall` only):** Pass `"type": "episodic"` | `"semantic"` | `"procedural"` to restrict results to a single memory type. The filter is pushed down into the store (a Qdrant payload filter on the semantic path, a SQL predicate on the fulltext path) so `limit` counts matching memories instead of being spent on non-matching candidates before filtering runs. A defensive post-retrieval re-check still runs and is expected to be a no-op in steady state; if it ever removes a store-returned result, a `recall_zero_after_filter` counter increments so filter starvation stays observable.

**Tag filtering (`recall` only):** Pass `"tags": ["auth", "security"]` to restrict results to memories that have at least one of the specified tags (match-any). Like type filtering, this is pushed down into the store rather than applied only after retrieval.

**Time-scoped filtering (`recall` and `search`):** Pass `after` and/or `before` (ISO 8601 timestamps) to restrict results to memories whose `created_at` falls within the requested window - both bounds are inclusive, and either may be omitted for an open-ended window. Bounds compare against `created_at` (when the memory was first recorded), not `updated_at` (which drives the separate recency-decay signal in composite ranking) - "what did we decide last week" means filtering on when it was recorded, not when it was last touched. Like type/tags, the filter is pushed down into the store: a Qdrant `range` payload filter on `created_at` (backed by a `datetime` payload index) on the semantic/hybrid path, and `created_at >= ?` / `created_at <= ?` SQL predicates on the fulltext path - so `limit` counts in-window matches rather than being spent on out-of-window candidates before filtering runs. A malformed timestamp or an `after` later than `before` is rejected before any store is queried. A defensive post-retrieval re-check still runs (`recall_zero_after_filter` / `search_zero_after_filter`), mirroring type/tags.

---

### Score Thresholds and Composite Ranking

**`min_score` (recall only):** A minimum cosine-similarity score between 0 and 1, applied to the `semantic_score` field specifically - not the composite-ranked `score` - since `recall` hardcodes semantic mode and `min_score`'s default is calibrated for a cosine-similarity range, not hybrid RRF scores or the composite prior. Memories below this threshold are excluded from `recall` results. Default: 0.6.

**Expired memory exclusion:** Qdrant's vector search filter excludes memories where `decay_eligible = true AND expires_at < now()`. T0/T1 memories (decay_eligible = false) are never excluded by the vector-side filter. SQLite-side, the lifecycle service re-checks expiry on any memory returned from the vector store.

**Composite ranking (all modes):** `score` is relevance multiplied by an importance/access/recency prior - see [Composite Ranking](#composite-ranking) above. T0 (foundational) memories never decay by default, ensuring architecturally significant content stays durably ranked even as it ages.

---

## Backup & Restore

```mermaid
sequenceDiagram
    participant C as Caller
    participant S as BHGBrain Server
    participant DB as SQLite
    participant FS as Filesystem

    rect rgb(230, 245, 230)
        Note over C,FS: CREATE BACKUP
        C->>S: backup create
        S->>DB: VACUUM INTO a scratch export file
        S->>FS: Stream-hash the export (bounded memory)
        S->>S: Build JSON header<br/>(version, count, checksum, header_checksum)
        S->>FS: Stream header + export into a unique temp file,<br/>fsync, rename into place (backups/)
        FS-->>S: Success
        S->>S: Prune backups over count/age bounds
        S-->>C: path, size, memory_count
    end

    rect rgb(230, 235, 250)
        Note over C,FS: RESTORE BACKUP
        C->>S: backup restore (path)
        S->>S: Acquire cross-process restore lock
        S->>FS: Read .bhgb file; verify header_checksum + body checksum
        alt Checksum or version invalid
            S-->>C: ❌ INVALID_INPUT (live database untouched)
        else Checksum valid
            S->>FS: Write candidate to a scratch file;<br/>open it, run integrity_check + schema/count checks
            alt Candidate fails validation
                S-->>C: ❌ live database untouched
            else Candidate valid
                S->>DB: Checkpoint + close live connection
                S->>FS: Rename live db aside (pre-restore-*),<br/>rename candidate into place
                S->>DB: Reopen; re-verify record count
                alt Activation or post-activation check fails
                    S->>FS: Rename pre-restore image back; reopen
                    S-->>C: ❌ prior database restored and active
                else Activation succeeds
                    S->>S: Reconcile vectors: stream drift + surplus scan,<br/>prune vector-only orphans
                    S-->>C: memory_count, metadata_activated: true, vector_reconciliation
                end
            end
        end
    end
```

### Creating a Backup

```json
{ "action": "create" }
```

Or via CLI:
```bash
bhgbrain backup create
```

Backups capture the entire SQLite database (all memories, categories, collections, audit log, revisions, and archive records) as a single `.bhgb` file in the `backups/` subdirectory of your data directory. Creation streams the database export through hashing and disk output — peak memory stays bounded to a small, fixed number of chunks regardless of database size, rather than holding the whole export in memory at once.

**Backup file format:**
```
[4 bytes: header length (UInt32LE)]
[header bytes: JSON header]
[remaining bytes: SQLite database export]
```

The JSON header (format version 2) contains:
```json
{
  "version": 2,
  "memory_count": 1234,
  "checksum": "<sha256 of db data>",
  "created_at": "2026-03-15T12:00:00Z",
  "embedding_model": "text-embedding-3-small",
  "embedding_dimensions": 1536,
  "header_checksum": "<sha256 of the canonical fields above>"
}
```

`header_checksum` authenticates the header's own fields (so a tampered `memory_count`/`checksum`/embedding fields is rejected before restore trusts them for anything destructive) and is verified in addition to the body checksum. Version-1 backups (no `header_checksum`) remain readable through a compatibility parser that never trusts their unauthenticated fields destructively; any other version is rejected with `INVALID_INPUT` before restore touches the active database.

**What is NOT in the backup:**
- Qdrant vector data is **not** included. After restoring from a backup, vectors are reconciled against drift (see below) rather than bundled into the archive — this keeps backups small and portable.

**Backup integrity:** the body's SHA-256 checksum and the header's own `header_checksum` are both verified before any header field is used destructively. A corrupted or truncated file, or one whose header was tampered with independently of the body, fails restore with `INVALID_INPUT` before the active database is touched.

**Durable commit:** backup files (and the restored database image) are written to a unique temporary file with restrictive `0600` permissions, `fsync`ed, renamed into place, and the containing directory is `fsync`ed too where the filesystem supports it — a process or host crash after backup creation reports success never leaves a partial file at the final path, and an interrupted write never clobbers another writer's in-progress temp file.

**Backup metadata** is tracked in the SQLite `backup_metadata` table so `backup list` can return information about historical backups.

**Backup file retention:** after every successful `backup create`, backups beyond the configured count or age are pruned (file and metadata row together). Configure via `backup.retention` in `config.json`:

```json
{
  "backup": {
    "retention": {
      "max_count": 30,
      "max_age_days": 90
    }
  }
}
```

Either bound alone is enough to prune a backup; set a bound to `null` to disable it (both `null` disables retention entirely — not recommended, since backup storage otherwise grows unbounded and proportional to database size). A backup whose file delete fails is left in metadata so the next pass retries it, rather than losing track of it. A backup beyond the bounds whose file is *already* gone has its stale metadata row cleaned up and is flagged separately from a genuine delete. `backup list` also flags (`missing: true`) any backup whose file is gone but whose metadata row hasn't been cleaned up yet, rather than presenting it as a restorable backup.

### Listing Backups

```json
{ "action": "list" }
```

Returns:
```json
{
  "backups": [
    {
      "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb",
      "size_bytes": 2048576,
      "memory_count": 1234,
      "created_at": "2026-03-15T12:00:00Z",
      "missing": false
    }
  ]
}
```

### Restoring from Backup

Restore is an operator action. With the default `security.expose_admin_tools: false`,
run it from the command line:

```bash
bhgbrain backup restore /home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb
```

When `security.expose_admin_tools: true` is set, MCP and REST callers can also call
`backup` with:

```json
{
  "action": "restore",
  "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb"
}
```

**Path confinement:** Over MCP and REST (when `security.expose_admin_tools: true`),
`path` accepts only a regular file inside the server's backups directory
(`<data_dir>/backups`) — either a bare file name from `backup list` or the full path
returned by `backup create`. Paths that resolve outside that directory (including via
`..` or a symbolic link) or that are not regular files are refused with `INVALID_INPUT`
(`"Backup path must be inside the backups directory"`) without opening the file, and
that refusal is identical whether or not the outside path exists. A missing file inside
the backups directory reports `Backup file not found`. The CLI
(`bhgbrain backup restore <path>`) is exempt: it can restore from any readable path,
so an operator can restore a backup copied from elsewhere.

**Restore process:**
1. Acquire the cross-process restore lock (see below) and validate the file exists, its format version is supported, and both the header and body checksums match.
2. Write the candidate database to a scratch file and validate it *before* touching the live database: open it, run `PRAGMA integrity_check`, confirm the schema is readable, and confirm its record count matches the header's `memory_count`. A candidate that fails any of these leaves the live database completely untouched.
3. Checkpoint and close the live connection, rename the live database file *aside* to a unique pre-restore path (not overwritten in place), rename the validated candidate into its place, and reopen.
4. Re-verify the reopened database's record count. If activation or this post-activation check fails, the pre-restore image is renamed back into place and reopened — restore always leaves a working database, live and reopened, never a half-swapped or corrupt one.
5. Reconcile vectors against actual drift and vector-only surplus (see below) and return `{ memory_count: <count>, metadata_activated: true, vector_reconciliation: {...} }`.

**Restore is live:** The restored database is immediately active. There is no need to restart the server. The response includes `metadata_activated: true` to confirm this.

**Rollback guarantee:** a reported restore failure — whether from pre-activation validation, the live/candidate file swap, or the post-activation record-count check — always leaves the prior database recoverable and reopened, never a database that is missing, half-written, or silently wrong. The error message says explicitly whether the prior database was restored (`"...the prior database was restored and is active"`) versus never touched at all (`"...before any change to the active database"`).

**Cross-process exclusion:** an exclusive lock file (`<data_dir>/.restore.lock`) is held for the whole restore, and every SQLite mutation (in this process or another) checks for it — an overlapping restore from another CLI invocation or server process, or an ordinary write racing an active restore, fails visibly with a retryable `CONFLICT` (`"Backup restore is already active for this data directory"` or `"Storage lifecycle operation in progress: restore (held by another process)"`) instead of writing to a database image that is about to be renamed away or replaced.

**Vector reconciliation is drift-only, bounded, and bidirectional.** Restore does not unconditionally clear and re-embed the whole corpus: it streams every managed Qdrant collection once (never buffering a whole collection in memory) and compares each point's checksum against the restored SQLite row, marking only memories that are new or whose content changed for re-embedding. It also identifies **vector-only surplus** — Qdrant points with no corresponding row in the restored SQLite image at all, left behind when the backup predates them — and deletes them in bounded batches, scoped to this device's own points (or legacy points that predate device stamping) so another device's legitimate cross-device search fallback is never touched. A surplus point that fails to delete is left as retryable orphan work and keeps `vector_reconciliation` degraded rather than being silently reported healthy, so it can never resurface in recall as a non-expiring payload fallback. When the embedding model/dimensions changed since the backup was created, restore falls back to a full rebuild instead; when Qdrant's existing state simply can't be *read* (a transient outage, not a model change), it conservatively re-embeds the corpus without clearing anything, and is reported as its own `inspection-failed` cause rather than being mislabeled as a model change. If the restored image still flags memories `vector_synced = 0` even though every checksum matched (stale flags carried inside the backup), restore verifies those rows against Qdrant before reporting — confirmed vectors flip the flag without re-embedding, and only a genuine remainder is handed to the bounded background task. The restore response's `unsynced_vectors` always reflects the rows SQLite actually holds unsynced, never fewer. Once this check completes, the restore lock is released — `vector_reconciliation.state` is `"reconciled"` immediately if nothing drifted, no surplus remains, and no stale flags survived verification, or `"reconciling"` if re-embedding the drifted/missing subset continues in a bounded background task (a timeout and batch cap per pass, with automatic retries on transient failures) after the call has already returned. Poll `health://status` (`components.vector_reconciliation`) to watch it finish.

---

## Health & Metrics

### Health Endpoints

HTTP health is split three ways so a cheap, high-frequency liveness probe, a bounded
readiness check, and the full authenticated diagnostic snapshot each have the right
cost and access-control shape (bound-qdrant-http-runtime):

```bash
GET /health/live   # unauthenticated, no dependency I/O — restart/liveness decisions
GET /health/ready   # unauthenticated, cached dependency check — 503 when not ready
GET /health          # authenticated, full diagnostic snapshot
# or via CLI (full diagnostic snapshot, same as GET /health):
bhgbrain health
```

- **`GET /health/live`** — `{ "status": "ok", "uptime_seconds": 86400 }`. Synchronous,
  touches no dependency at all (not even SQLite), so it stays cheap under any probe
  rate. Always `200`. Use this for orchestrator restart decisions (it is what the
  Docker image's own `HEALTHCHECK` polls — see [Docker](#docker)).
- **`GET /health/ready`** — checks only the two dependencies a request cannot function
  without: SQLite (a local `SELECT 1`) and Qdrant (a bounded, cached vector-query
  probe — see below). Returns `{ "ready": true|false, "components": { "sqlite": {...},
  "qdrant": {...} } }`, `200` when ready and `503` when either is unhealthy. Registered
  *after* rate limiting (unlike `/health/live`), and the Qdrant probe itself is cached,
  so a burst of unauthenticated readiness polling cannot turn into a burst of fresh
  Qdrant requests.
- **`GET /health`** — the full diagnostic snapshot (embedding, retention, schedulers,
  circuit breakers, per-tier counts, etc.), now requiring the same Bearer auth as every
  other route. Shares the same cached Qdrant probe as `/health/ready`.

Returns a `HealthSnapshot` from `GET /health`:

```json
{
  "status": "healthy",
  "components": {
    "sqlite": { "status": "healthy" },
    "qdrant": { "status": "healthy" },
    "embedding": { "status": "healthy" },
    "vector_reconciliation": {
      "status": "healthy",
      "state": "reconciled",
      "unsynced_vectors": 0,
      "drift_cause": null,
      "qdrant_points_total": 1234,
      "sqlite_memory_count": 1234,
      "checked_at": "2026-03-01T00:00:00.000Z"
    },
    "retention": { "status": "healthy" },
    "capacity": {
      "status": "healthy",
      "db_size_bytes": 8388608,
      "db_size_limit_bytes": 2147483648,
      "db_size_percent": 0.4,
      "memory_count": 1234,
      "memory_count_limit": 500000,
      "memory_count_percent": 0.2
    },
    "schedulers": { "status": "healthy" },
    "bootstrap_hydration": { "status": "healthy" }
  },
  "memory_count": 1234,
  "db_size_bytes": 8388608,
  "uptime_seconds": 86400,
  "retention": {
    "counts_by_tier": {
      "T0": 42,
      "T1": 310,
      "T2": 882,
      "T3": 0
    },
    "expiring_soon": 5,
    "archived_count": 128,
    "unsynced_vectors": 0,
    "over_capacity": false,
    "cleanup_lag_seconds": 120
  },
  "circuitBreakers": {
    "openai_embedding": "closed",
    "qdrant": "closed"
  }
}
```

`components.retention` also goes `"degraded"` (with a message) when the most recent GC run — scheduled or manual — reported a partial failure (an archive or delete step failed), independent of tier-capacity pressure. It clears back to `"healthy"` on the next clean GC run.

`components.capacity` evaluates `retention.max_db_size_gb`/`retention.max_memories` (the hard caps) AND `retention.warn_at_percent` (an early-warning threshold, default 80%) against the store's current byte size and memory count — it goes `"degraded"` once either crosses the warning percentage, with a message distinguishing "approaching" the limit from having actually "reached" it, so an operator has advance notice before writes are affected. `db_size_percent`/`memory_count_percent` are always reported, healthy or not.

`components.vector_reconciliation.state` is one of `"reconciled"` (healthy — SQLite and the vector store agree), `"reconciling"` (a restore or bounded background re-embed is actively in progress), `"pending"` (SQLite metadata needs vectors and nothing is currently reconciling it — auto-retry exhausted, or a repair run is needed), or `"surplus_suspected"` (the vector store reports materially more managed points than SQLite has authoritative memories for — likely orphan/vector-only points from an interrupted delete). `drift_cause`, when non-`null`, distinguishes *why* `"reconciling"`/`"pending"` is degraded: `"full-rebuild"` (the embedding model/dimensions changed since the last restore), `"inspection-failed"` (a transient Qdrant read failure during the last restore, conservatively treated as needing re-embedding — **not** a model change), or `"partial-drift"` (an ordinary content checksum mismatch). It is persisted past the restore call that discovered it, so it stays visible on later `/health` polls until reconciliation resolves it. `qdrant_points_total`/`sqlite_memory_count`/`checked_at` report the cached bidirectional count comparison (task 3.2) that detects `"surplus_suspected"` — cached for 60 seconds (an N-collection Qdrant scan, not a cheap local read), so it may lag a live write by up to that long; on a transient failure to compute it, the fields are simply omitted for that poll rather than failing the whole response.

`components.sqlite` stays `"healthy"` but carries a `message` when the running SQLite build has no `fts5` module: fulltext search runs on the legacy `LIKE`-based matcher (see [Fulltext Search](#fulltext-search)) rather than an FTS5/BM25 index. This is also logged once at startup (`event: "fts5_unavailable"`).

`components.bootstrap_hydration` goes `"degraded"` (naming the affected collection(s) in `message`) while any Qdrant collection is durably recorded `"failed"` in this device's bootstrap hydration state — i.e. a vector-to-SQLite hydration pass hit an error (a transient network/Qdrant failure, not a per-point data issue) for that collection and has not yet successfully retried it. It clears back to `"healthy"` once a later hydration pass (the next process startup, or `bhgbrain repair --from-qdrant`) successfully hydrates that collection. See [Repair and Recovery](#repair-and-recovery).

**Overall status logic:**
- `unhealthy` - if SQLite or Qdrant is unhealthy
- `degraded` - if embedding is degraded/unhealthy, OR retention is degraded (over capacity or unsynced vectors), OR capacity crosses its warning threshold, OR vector reconciliation is reconciling/pending/surplus_suspected, OR a scheduler failed or is unarmed, OR a bootstrap hydration collection is degraded (failed and awaiting retry)
- `healthy` - all components are healthy

**Component statuses:**

| Component | Healthy condition | Degraded condition | Unhealthy condition |
|---|---|---|---|
| `sqlite` | `SELECT 1` succeeds | - | Query throws |
| `qdrant` | A bounded, read-only vector query succeeds (an empty result or a not-yet-created collection both count as healthy) | - | The vector query itself fails, even while the server is reachable |
| `embedding` | Embed API call succeeds | Missing credentials or unreachable | - |
| `retention` | All budgets within limits, no unsynced vectors | Budget exceeded OR unsynced vectors > 0 | - |
| `capacity` | DB size and memory count both under `warn_at_percent` of their configured limits | Either crosses `warn_at_percent`, or reaches its hard cap | - |
| `vector_reconciliation` | SQLite and Qdrant agree (no unsynced metadata, no suspected surplus) | Reconciling, pending, or a suspected vector-only surplus | - |
| `schedulers` | Every configured scheduled job (cleanup, distillation) and the vector-payload refresh is armed with no recorded failure | A configured job failed its last run or is not armed | - |
| `bootstrap_hydration` | Every discovered Qdrant collection is hydrated (or none exist yet) | At least one collection failed to hydrate and is awaiting retry | - |

**Circuit breakers:** The `circuitBreakers` object reports the state of each external dependency breaker (`closed`, `open`, or `half-open`). When a breaker is `open`, requests to that dependency are short-circuited with a `CircuitOpenError` until the open window elapses and a half-open probe succeeds. Configure thresholds in `resilience.circuit_breaker` (see [Configuration](#configuration)).

**HTTP status codes (`GET /health`):**
- `200` for both `healthy` and `degraded`
- `503` for `unhealthy`

(`GET /health/ready` uses its own `ready`/`503` mapping — see above — independent of
`GET /health`'s `healthy`/`degraded`/`unhealthy` status field.)

Embedding health is cached for 30 seconds to avoid per-probe API calls to OpenAI. The
Qdrant health probe (shared by `/health` and `/health/ready`) is cached for 5 seconds
for the same reason, and itself uses a short, independent client-side timeout
(`qdrant.health_timeout_ms`, default 3000) rather than the longer
`qdrant.operation_timeout_ms` used by request-path Qdrant calls — a stalled Qdrant
degrades health quickly without making callers wait out the full operational deadline.
See [Full Configuration Reference](#full-configuration-reference).

### Dependency Timeouts, Bounded Fan-Out, and Circuit Breaker Coverage

Every Qdrant operation the server issues — writes, reads, cleanup/compaction, snapshot
creation, collection scroll/list/delete — is bounded by `qdrant.operation_timeout_ms`
(default 10000, client-side `AbortController`-based) and routed through the shared
Qdrant circuit breaker (`resilience.circuit_breaker`), so a black-holed Qdrant endpoint
fails fast on every code path instead of only some. The health probe deliberately uses
its own separate client and timeout (`qdrant.health_timeout_ms`) and never touches the
breaker (see above).

A `recall`/`search` call made without a specific `collection` fans out across every
collection in the namespace. That fan-out is bounded by `qdrant.fanout`:
`max_collections` (default 25) caps how many collections one call ever targets — beyond
that the target list is deterministically truncated; `concurrency` (default 5)
caps how many of those run at once (in fixed-size batches); and `per_target_limit`
(default 50) clamps each target's own per-collection query `limit` while genuinely
fanning out (more than one target) — a single explicit `collection` search always uses
the caller's full `limit` unclamped. Truncation is surfaced via
the `bhgbrain_qdrant_fanout_width` gauge and `bhgbrain_qdrant_fanout_truncated_total`
counter (see [Metrics](#metrics)) and a `qdrant_fanout_truncated` log line, not in the
`search`/`recall` response body itself.

### Outbound AI Request Policy

Every OpenAI-compatible feature — embedding (OpenAI provider; Azure keeps its own
derived per-resource endpoint), multi-candidate extraction, opt-in reranking,
LLM-backed summarization, multi-query expansion's LLM paraphrase/HyDE phase,
contradiction detection, and scheduled distillation — issues its chat/embedding
requests through one shared request boundary instead of each feature independently
constructing a `fetch` call. That boundary provides:

- **A shared base URL** (`llm.base_url`, default `https://api.openai.com/v1`): point it
  at a validated OpenAI-compatible gateway to route every one of those features through
  it at once. Feature-specific model names, credentials, and per-feature timeouts
  (`pipeline.extraction_timeout_ms`, `search.rerank.timeout_ms`, etc.) are unaffected —
  only the endpoint and retry envelope are shared.
- **Optional shared Entra auth** (`llm.auth`, default `"api-key"`): with `"entra"`, every
  chat feature authenticates to `llm.base_url` with a Microsoft Entra token from the
  managed identity (resolved per attempt, refreshed before expiry) instead of its
  per-feature API key — see [Azure Entra ID (managed identity)](#azure-entra-id-managed-identity).
- **A deadline that covers the whole response**, not just the initial connection: the
  configured timeout stays active through header receipt, body read, JSON parsing, and
  the feature's own response validation. A provider that returns successful headers and
  then stalls mid-body still aborts at the deadline and — when the feature is
  breaker-guarded — records a breaker failure, not a silent success.
- **Uniform HTTP/network failure classification**: `429` and `408` are always retryable;
  `500`/`502`/`503`/`504` are retryable (other 5xx and every other 4xx are treated as
  permanent — retrying cannot fix bad credentials or a malformed payload); network
  errors and timeouts are retryable. A `Retry-After` header on a `429`/`5xx` response
  raises the next attempt's delay to at least that value, capped by `llm.retry.max_backoff_ms`.
- **Capped, jittered retry** (`llm.retry.max_attempts`/`backoff_ms`/`max_backoff_ms`,
  defaults `3`/`200`/`2000`): the whole retry loop for one logical call — including every
  internal attempt — records at most one circuit-breaker outcome, so a transient failure
  that succeeds on the second attempt never trips a breaker a healthy provider wouldn't.
  Embedding requests use their own equivalent `embedding.retry` envelope (including
  `max_backoff_ms`) rather than `llm.retry`, since embedding already has its own
  `max_batch_inputs` batching concern.
- **Response validation before any provider output is trusted**: every embedding request
  (OpenAI and Azure alike, chunked to `embedding.max_batch_inputs`) verifies the returned
  array has exactly one vector per requested input and that every vector matches the
  configured `embedding.dimensions` before reassembling results in input order — a short
  or malformed batch fails the whole call rather than silently misassociating vectors
  with the wrong memories.

Semantic search preserves the embedding provider's original classified error (its code
and whether it's retryable) rather than always replacing it with a generic message;
hybrid search's fulltext-only degradation path logs and meters that same classification
alongside the `fulltext_only` fallback, so an operator can tell a transient rate limit
apart from a permanent auth failure in either mode.

### MCP over HTTP Is Sessionless

The HTTP transport serves MCP without protocol sessions (breaking change in
this release). Each `POST /mcp` request — `initialize`, `tools/call`, anything —
gets a fresh in-memory MCP server and a stateless SDK transport, and is answered
on its own. The server issues no `Mcp-Session-Id`, requires none, and ignores any
a client sends, so a tool call succeeds with no earlier `initialize`, after any
length of idleness, and across a server restart. When a request completes — or its
client disconnects mid-request — everything created for it is closed and released.

`GET /mcp` and `DELETE /mcp` answer `405` with `Allow: POST` (also a breaking
change): the stateless transport offers no standalone event stream to hold open,
and there is no session to terminate. Authentication, rate limiting, and the
request size limit still run before any of this, exactly as on every other route.

Operationally, the session registry, idle sweep, capacity cap, and stream counting
are gone, along with their metrics (`bhgbrain_mcp_sessions_active`,
`bhgbrain_mcp_sessions_evicted_total`) and log events (`mcp_session_*`,
`mcp_stream_*`) — anything watching those must switch to `tool_call`/`tool_error`
(per call, with `request_id`) and `/health/live`. The former
`transport.http.mcp_session` settings no longer exist; a `config.json` that still
contains the block loads (it is ignored), and the server logs one
`config_deprecated` event at startup if any value differed from its old default.

**MCP SDK v2 and revision `2026-07-28`:** both transports now run on
`@modelcontextprotocol/server` and `@modelcontextprotocol/node` (replacing
`@modelcontextprotocol/sdk`). On HTTP, `2026-07-28` requests are handled by
`createMcpHandler` with no handshake: `server/discover` advertises
`2026-07-28`, the server's capabilities, and its instructions, and every request
carries its own protocol version and client capabilities. The SDK validates
`MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` against the request body and
answers `400` on any mismatch or unsupported version. Claim-less `2025`-era
POSTs are routed by `isLegacyRequest` to a per-request stateless transport with
`enableJsonResponse: true`, so older clients receive the exact same JSON replies
as before. On stdio, `serveStdio` pins one instance per connection for whichever
era opens the connection (`server/discover` or modern envelope vs. `initialize`).
`tools/list`, `prompts/list`, `resources/list`, `resources/templates/list`, and
`server/discover` carry `cacheScope: "public"`, `ttlMs: 300000` on `2026-07-28`
responses; results containing memory content stay `cacheScope: "private"`,
`ttlMs: 0`. Each MCP request logs `mcp_request` (`method`, `era`, `protocol_version`)
and increments `bhgbrain_mcp_requests_total{era}` so operators can track when
`2025`-era clients have moved over.

**Cancellation and progress:** when a client disconnects (HTTP socket closed or
stdio pipe ended) or sends `notifications/cancelled`, in-flight `import`,
`repair` (both `from-qdrant` and `re-embed`), `consolidate list`, and
`backup create` calls stop at their next safe point — between batches or pages,
never halfway through a dual-store write. Work already committed stays readable
and searchable, and a later `repair` finishes a stopped `re-embed` or
`from-qdrant` run. `backup restore` is not interrupted once activation has
started. A stopped call logs `tool_cancelled` with `tool`, `duration_ms`, and
`units_completed`, and records `status="cancelled"` in `bhgbrain_tool_calls_total`.
`POST /tool/:name` ties the same abort signal to the HTTP response's `close`
event; the CLI passes no signal. When a `tools/call` request carries
`_meta.progressToken`, `import` and `repair` emit `notifications/progress` after
each batch or page (with `total` for `import` and `re-embed`; without `total` for
`from-qdrant`, whose total is not known in advance). No token means no
notifications.

### Metrics

```bash
GET /metrics
```

When `observability.metrics_enabled: true` (default `false`), this returns plain-text metrics in
Prometheus text-exposition format: a `# TYPE <name> <counter|gauge|histogram>` line once per metric
name, followed by `name{label="value",...} value` lines (the `{...}` segment is omitted for metrics
with no labels).

When metrics are disabled, the route still exists — it answers `503` with an explicit explanation
(`{"metrics_enabled": false, "message": "..."}`) instead of Express's generic "route not found" `404`,
and the server logs one `metrics_disabled` event at startup, so "is `/metrics` disabled, or does this
build not have it at all" is never ambiguous either from a probe or from a log.

| Metric | Type | Description |
|---|---|---|
| `bhgbrain_tool_calls_total` | counter | Monotonic count of tool completions, labeled `tool` (from the fixed dispatch set — an unrecognized name is reported as `invalid_tool`, never allocating its own series) and `status` (`ok`/`error`/`cancelled`). Unlike the rolling latency histogram below, this never resets its window, so `error / total` from this counter alone stays meaningful indefinitely, not just across the most recent 1,000 calls. |
| `bhgbrain_mcp_requests_total` | counter | Monotonic count of MCP requests handled on `/mcp` and stdio, labeled `era` (`modern` for `2026-07-28` requests, `legacy` for `2025`-era requests). |
| `bhgbrain_tool_handler_ms_avg` | histogram | Average tool handler latency in milliseconds, labeled `tool` and `status`. Recorded on every call, including failures. |
| `bhgbrain_tool_handler_ms_p50` | histogram | 50th percentile tool handler latency, labeled `tool` and `status` |
| `bhgbrain_tool_handler_ms_p95` | histogram | 95th percentile tool handler latency, labeled `tool` and `status` |
| `bhgbrain_tool_handler_ms_p99` | histogram | 99th percentile tool handler latency, labeled `tool` and `status` |
| `bhgbrain_tool_handler_ms_sample_count` | gauge | Current rolling-window occupancy (0-1000) for this `tool`/`status` pair — **not** monotonic, since old samples fall out of the window as new ones arrive |
| `bhgbrain_tool_handler_ms_observations_total` | counter | True monotonic count of every tool handler latency sample ever recorded for this `tool`/`status` pair, unaffected by the rolling window's eviction |
| `embedding_embed_batch_ms_p95` | histogram | 95th percentile embedding batch latency |
| `search_total_ms_p95` | histogram | 95th percentile end-to-end search latency |
| `search_result_count_avg` | histogram | Average number of results returned per `search`/`recall` call, labeled `mode` (`semantic`/`fulltext`/`hybrid`). Counts mode-specific results only - archived matches appended by `include_archived` are excluded. |
| `search_result_count_p50` | histogram | 50th percentile result count, labeled `mode` |
| `search_result_count_p95` | histogram | 95th percentile result count, labeled `mode` |
| `search_result_count_p99` | histogram | 99th percentile result count, labeled `mode` |
| `search_result_count_sample_count` | gauge | Current rolling-window occupancy, labeled `mode` |
| `search_result_count_observations_total` | counter | True monotonic total of `search_result_count` samples, labeled `mode` |
| `search_result_score_avg` | histogram | Average composite result score per `search`/`recall` call, labeled `mode`. One sample per result; excludes archived matches, which carry a placeholder (non-relevance) score. |
| `search_result_score_p50` | histogram | 50th percentile composite result score, labeled `mode` |
| `search_result_score_p95` | histogram | 95th percentile composite result score, labeled `mode` |
| `search_result_score_p99` | histogram | 99th percentile composite result score, labeled `mode` |
| `search_result_score_sample_count` | gauge | Current rolling-window occupancy, labeled `mode` |
| `search_result_score_observations_total` | counter | True monotonic total of `search_result_score` samples, labeled `mode` |
| `bhgbrain_memory_count` | gauge | Current total memory count (updated on write/delete) |
| `bhgbrain_rate_limit_buckets` | gauge | Active rate limit tracking buckets |
| `bhgbrain_rate_limited_total` | counter | Total rate-limited requests |
| `bhgbrain_rate_limit_capacity_rejected_total` | counter | Total requests rejected with 429 because the rate-limit bucket map was at `security.rate_limit_max_buckets` capacity for a genuinely new client identity |
| `bhgbrain_http_origin_rejected_total` | counter | Total HTTP requests refused with 403 `FORBIDDEN` by the Origin/Host check, labeled `reason` (`origin` or `host`) |
| `bhgbrain_qdrant_fanout_width` | gauge | Number of collections the most recent collectionless `search`/`recall` query fanned out to, after any `qdrant.fanout.max_collections` truncation |
| `bhgbrain_qdrant_fanout_truncated_total` | counter | Incremented whenever a collectionless query's target-collection list was truncated to `qdrant.fanout.max_collections` |
| `recall_zero_after_filter` | counter | Incremented when `recall`'s defensive post-retrieval type/tags/`after`/`before` re-check removes a result the store already claimed matched - a filter-starvation signal that should stay at 0 in steady state |
| `search_zero_after_filter` | counter | Incremented when `search`'s defensive post-retrieval `after`/`before` re-check removes a result the store already claimed matched - a filter-starvation signal that should stay at 0 in steady state |
| `search_embedding_degraded` | counter | Incremented when search falls back away from semantic scoring because the embedding provider or vector store is unavailable, labeled `mode` (`semantic`/`hybrid`). **Not** labeled `namespace` — an unbounded, caller-controlled value never becomes a metric label (see below). |
| `bhgbrain_metrics_dropped_series_total` | counter | Cumulative count of new metric series the registry refused to allocate because it was already at its fixed cap. Present (at `0`) from the first scrape onward, so saturation is visible without itself allocating a series. |
| `bhgbrain_metrics_registry_size` | gauge | Current total distinct series (counters + histogram families) held by the in-process registry |

For example:

```
# TYPE bhgbrain_tool_handler_ms_p95 histogram
bhgbrain_tool_handler_ms_p95{tool="recall",status="ok"} 12
bhgbrain_tool_handler_ms_p95{tool="remember",status="error"} 340
```

Histograms use a bounded circular buffer of the last 1,000 samples **per label combination** (e.g. each
tool/status pair gets its own 1,000-sample window) — that rolling window's own occupancy is exposed as a
`_sample_count` gauge, never as a `_count`-suffixed counter, so it can't be mistaken for a monotonic value
by a scraper; the `_observations_total` counter alongside it is the actual monotonic figure. Metrics are
in-process only - there is no external push. Because failures are now included in
`bhgbrain_tool_handler_ms`, its p95/p99 reflect the slow failure tail (timeouts, circuit-breaker opens,
etc.) and may read higher than before this metric recorded failures.

**Bounded cardinality:** the whole in-process registry (every counter and histogram family combined) is
capped at a fixed total series count. Label values that would otherwise be unbounded — an unrecognized
tool name from a REST caller probing arbitrary `/tool/:name` paths, a namespace, a collection — are
either normalized to a small fixed vocabulary before being used as a label (`invalid_tool` for an
unrecognized tool name) or omitted from the label set entirely (namespace/collection), so no combination
of caller-controlled inputs can grow the registry without bound. Once the cap is reached, a genuinely new
series is refused rather than allocated (surfaced via `bhgbrain_metrics_dropped_series_total`/
`bhgbrain_metrics_registry_size` above); an existing series already tracked is never affected.

### Request Correlation and Structured Logs

Every HTTP response carries an `X-Request-Id` header — reused from an inbound `X-Request-Id` request
header when present (so a request stays traceable across a fronting proxy), or generated fresh
otherwise — and every log line the server produces while handling that request (the tool call itself,
and the terminal error handler on a failure) includes the same `request_id` field, plus `client_id`
when derivable. Over MCP, each tool call additionally carries a `call_id`. This is what lets an
operator pull every log line for one specific failing request out of a busy,
concurrent server — grep on the `request_id` from a client-visible header or error, not on
a timestamp window that several concurrent calls could equally match.

Every log line also carries fixed `service`/`version` base fields, and any exception is logged under one
`err` field (type, message, stack, and — when the underlying `Error` was constructed with `{ cause }` —
the cause chain folded into that same message/stack) rather than a flattened, inconsistently-named
`error`/`message`/`stack` set of fields per call site. A `BrainError`'s own `code`/`retryable` are carried
through onto that same `err` object.

The CLI (`bhgbrain ...`) always writes its own structured logs to **stderr**, keeping **stdout** reserved
for the JSON result a script piping the command's output expects to parse cleanly (mirroring the
existing stdio MCP transport's stdout/stderr split — see [stdio mode](#stdio-mode-mcp-over-stdinstdout)).

A condition that is true for the whole lifetime of a process (e.g. "no bearer token is configured, so
this server serves unauthenticated traffic") is logged once per server start, not once per request — a
loopback deployment that serves thousands of requests does not drown its warn-level logs in the same
line repeated thousands of times.

---

## Security

### HTTP Authentication

When running in HTTP mode, requests to all endpoints except `/health/live` and
`/health/ready` require a `Bearer` token — the full diagnostic `/health` snapshot is
authenticated like every other route (see [Health & Metrics](#health--metrics)):

```
Authorization: Bearer <your-token>
```

The token value is read from the environment variable named in `transport.http.bearer_token_env` (default: `BHGBRAIN_TOKEN`). If the environment variable is not set, all HTTP requests are allowed through (a warning is logged but auth is not enforced - for loopback-only bindings this is acceptable).

The supplied token is compared against the configured secret using a constant-time comparison (`crypto.timingSafeEqual`), so a mismatch does not leak timing information about which byte differs. Tokens of a different length than the configured secret fail closed immediately without attempting the constant-time comparison.

A request without a valid token receives `401` with an RFC 6750 Bearer challenge in the `WWW-Authenticate` header: `Bearer realm="bhgbrain"` when no token was sent, and `Bearer realm="bhgbrain", error="invalid_token"` when a token was sent and rejected. The challenge carries no `resource_metadata` parameter — the server is not an OAuth resource server and does not serve protected-resource metadata. The JSON error body is unchanged.

**Fail-closed for external bindings:** If the HTTP host is non-loopback (not `127.0.0.1`, `localhost`, or `::1`) and no token is configured, the server **refuses to start**:

```
SECURITY: HTTP binding to "0.0.0.0" is externally reachable but no bearer token is configured...
```

To explicitly allow unauthenticated external access (not recommended), set:
```json
{ "security": { "allow_unauthenticated_http": true } }
```

A high-visibility warning is logged at startup when this is active.

### Loopback Enforcement

By default, non-loopback HTTP bindings are rejected even before the auth check:

```json
{ "security": { "require_loopback_http": true } }
```

To bind to a non-loopback address (e.g., for remote clients on a LAN):
```json
{
  "transport": { "http": { "host": "0.0.0.0" } },
  "security": { "require_loopback_http": false }
}
```

Make sure `BHGBRAIN_TOKEN` is set in this configuration.

### Operator Tool Exposure

`security.expose_admin_tools` (default `false`) controls whether operator actions
that replace or rewrite stored data are exposed to MCP (HTTP and stdio) and REST
callers:

- **Withheld (`false`, default):** `repair` is omitted from MCP `tools/list` (and
  calling it over MCP returns the same `-32602` unknown-tool protocol error as any
  unrecognized tool; over REST it returns `INVALID_INPUT`). `backup` accepts only
  `create` and `list`; `action: "restore"` is refused with `INVALID_INPUT` naming
  the CLI path. `backup create` and `backup list` remain callable so a session can
  take a backup before risky work. Note that every `backup create` still runs
  retention pruning (`backup.retention.max_count`/`max_age_days`).
- **Enabled (`true`):** `repair` and all `backup` actions (`create`, `restore`,
  `list`) are available to MCP and REST callers. Even then, `backup restore` over
  MCP and REST is confined to regular files inside `<data_dir>/backups` (see
  [Restoring from Backup](#restoring-from-backup)); only the CLI may restore from
  an arbitrary path.

The CLI (`bhgbrain backup restore <path>`, `bhgbrain repair --re-embed`,
`bhgbrain repair --reconcile`, `bhgbrain repair --from-qdrant`) and direct
`BackupService.create()` calls (such as
an external cron job running `bhgbrain backup create`) are never gated by this
setting. To turn operator tools on:

```json
{ "security": { "expose_admin_tools": true } }
```

> **Rollback note:** a `config.json` first created (or rewritten after a device-id
> change) by a version that includes this setting contains
> `security.expose_admin_tools`. Older versions validate `config.json` with a strict
> schema and will refuse that unknown key — delete `"expose_admin_tools"` from
> `security` before rolling back to an older image. Existing `config.json` files are
> not rewritten on a steady-state start.

### Origin and Host Checks

Every HTTP route checks `Origin` and (depending on whether a bearer token is configured) `Host` before authentication or any handler runs, so a web page cannot use DNS rebinding to read, change, or delete memories on a server that runs without a token:

- **`Origin` (always checked, on every route):** a request with no `Origin` header (every CLI and agent MCP client) is unaffected. When `Origin` is present, it must be a loopback origin (`http://localhost`, `http://127.0.0.1`, or `http://[::1]`, on any port) or an exact match in `security.allowed_origins` (full `scheme://host[:port]` values, default `[]`). Anything else — including `Origin: null`, an unparseable value, or a lookalike such as `http://localhost.attacker.example` — is refused with HTTP `403` (`{ error: { code: "FORBIDDEN", retryable: false } }`). This holds on `/mcp`, `/tool/:name`, `/resource`, `/metrics`, and the health probes alike.
- **`Host` when no bearer token is configured:** on any bind address (`127.0.0.1` or `0.0.0.0`), every route except `/health/live` and `/health/ready` requires `Host` to be `localhost`, `127.0.0.1`, or `[::1]` (any port) or listed in `security.allowed_hosts` (host names without a port, default `[]`). A missing or unexpected `Host` is refused with `403`. The health probes are exempt from the `Host` check so orchestrators can probe by IP address, but not from the `Origin` check.
- **`Host` when a bearer token is configured:** `Host` is not checked unless `security.allowed_hosts` is non-empty; if you populate it, `Host` must be a loopback name or in that list.

Refusals are logged at `warn` (`origin_rejected` or `host_rejected`, with the refused value and path) and counted in `bhgbrain_http_origin_rejected_total{reason="origin"|"host"}`. No `Access-Control-Allow-*` (CORS) headers are added.

**Troubleshooting `403 FORBIDDEN`:** check the server log for `origin_rejected` or `host_rejected` to see the refused value. Add a legitimate browser/tool origin (e.g. `"https://tools.example"`) to `security.allowed_origins`, or a non-loopback host name an open server is reached by (e.g. `"nas"` for `http://nas:3721`) to `security.allowed_hosts`, then restart.

### Proxy Trust

`security.trust_proxy` (default `false`) is passed directly to Express's `app.set('trust proxy', ...)`, which controls how `req.ip` is derived and therefore which identity the rate limiter keys on. It accepts `false`, a positive hop count, or an array of trusted proxy IPs/subnets — **the legacy boolean `true` ("trust every hop") is no longer accepted** and fails config validation with migration guidance, because it lets a caller-supplied *left-most* `X-Forwarded-For` entry choose its own client identity even through exactly one real reverse-proxy hop:

- **Disabled (default, `false`):** `req.ip` is the direct socket peer. This is accurate for the documented loopback-only deployment. If a reverse proxy sits in front of the server anyway, every proxied client collapses into the proxy's single IP and caller-supplied `X-Forwarded-For` headers are ignored (so they cannot be spoofed to split or evade rate limits).
- **Hop count (a positive integer):** trusts exactly that many reverse-proxy hops closest to the server. With `1` behind one trusted reverse proxy, `req.ip` resolves to the right-most (nearest-to-server) `X-Forwarded-For` entry — the one your proxy actually set — not an arbitrary caller-supplied left-most prefix.
- **Subnet/address list (an array of strings):** trusts only hops whose address matches one of the given IPs or CIDR subnets (e.g. `["10.0.0.0/8"]`), Express/`proxy-addr`'s standard shape.

```json
{ "security": { "trust_proxy": 1 } }
```

```json
{ "security": { "trust_proxy": ["10.0.0.0/8"] } }
```

Migrating from a pre-existing `"trust_proxy": true`: replace it with the hop count of your actual reverse-proxy chain (usually `1` for a single load balancer or ingress in front of the server) or the trusted subnet(s) it runs in.

### Rate Limiting

HTTP requests are rate-limited per client IP address:

- Default: 100 requests per minute (`security.rate_limit_rpm`)
- Rate limit state is keyed on the trusted IP as derived per `security.trust_proxy` above (not the `x-client-id` header)
- Exceeded clients receive HTTP 429 with `{ error: { code: "RATE_LIMITED", retryable: true } }`
- Requests with no derivable client IP fail closed with HTTP 400 (`INVALID_INPUT`) rather than sharing a single fallback bucket
- Response headers include `X-RateLimit-Limit` and `X-RateLimit-Remaining`
- The client-bucket map has a hard capacity, `security.rate_limit_max_buckets` (default 10,000). Expired buckets are swept independently every 30 seconds via an unref'd timer (not opportunistically tied to request arrival, so cleanup happens even when traffic stops). At capacity, one last sweep runs before a genuinely new client identity is rejected with HTTP 429 (`{ error: { code: "RATE_LIMITED", retryable: true } }`) rather than growing the map further — an already-bucketed client is never affected by this.
- Rate-limit state is scoped per server/middleware instance, so independent instances (e.g. in tests) never share buckets

### Request Size Limiting

HTTP request bodies are limited to `security.max_request_size_bytes` (default 1 MB = 1,048,576 bytes). Oversized requests receive HTTP 413.

### Log Redaction

When `security.log_redaction: true` (default), bearer tokens appearing in log output are redacted. Authentication failure logs show only a truncated preview of invalid tokens. Memory content fields (`content`, `preview`, `summary`, and any nested `*.content`) are redacted from structured log output the same way — enforced by the logger's configured redact paths, not by omission at individual log call sites.

### Secret Detection in Content

The write pipeline scans all incoming memory content for credentials and secrets before storage. Any content matching credential patterns is rejected with `INVALID_INPUT`. This applies to all tools and transports.

---

## MCP Resources

BHGBrain exposes MCP resources (readable via `ReadResource`) in addition to tools.

### Static Resources

| URI | Name | Description |
|---|---|---|
| `memory://list` | Memory List | Cursor-paginated list of memories (newest first) |
| `memory://inject` | Session Inject | Budgeted context block for auto-inject (categories + top memories) |
| `category://list` | Categories | All categories with previews |
| `collection://list` | Collections | All collections with memory counts |
| `health://status` | Health Status | Full health snapshot |

### Resource Templates (Parameterized)

| URI Template | Name | Description |
|---|---|---|
| `memory://{id}` | Memory Details | Full memory record by UUID |
| `memory://{id}/revisions` | Memory Revisions | Revision history for a memory, newest first |
| `memory://inject/{hint}` | Session Inject (Hinted) | Budgeted context block whose memory section is selected by hybrid relevance to the hint, instead of recency |
| `category://{name}` | Category | Full category content by name |
| `collection://{name}` | Collection | Memories in a specific collection |

`category://list` and `collection://list` (and `collection://{name}`'s own `memories`
page, documented under `memory://list` above) are likewise assembled within
`defaults.max_response_chars`, each reporting `truncated: true` if a large number of
rows had to be left out to stay within budget — the same pattern `recall`'s `results`
use, applied consistently across every list-shaped resource.

### Resource List Change Notifications

Over the stdio transport, BHGBrain declares the `resources.listChanged` MCP capability.
After a `collections` call with `action: "create"` or `"delete"`, or a `category` call
with `action: "set"` or `"delete"`, succeeds, the server sends a
`notifications/resources/list_changed` notification so a connected client knows
`collection://list` / `category://list` changed instead of relying on a stale cached
copy. Read actions (`list`, `get`) and failed mutations never trigger a notification;
plain memory writes (`remember`, `forget`, etc.) don't either — `memory://list` churns
too often per call for the notification to be useful there. The capability is declared
only where it is delivered: the stateless Streamable HTTP `/mcp` transport does not
declare `resources.listChanged` (and never sends the notification, since its requests
hold no connection open), so an HTTP client sees an empty `resources` capability in
the server's `initialize` result.

### `memory://list` - Paginated Memory Listing

Query parameters:
- `namespace` - namespace to list (default: `global`)
- `limit` - page size, 1-100 (default: 20)
- `cursor` - opaque cursor from previous response for pagination

Response:
```json
{
  "items": [/* MemoryRecord objects */],
  "cursor": "2026-03-15T12:00:00.000Z|<uuid>",
  "total_results": 1234,
  "truncated": true
}
```

Pagination uses composite cursors (`created_at|id`) for stable ordering. Ties at the same timestamp are broken by ID, ensuring no row is skipped or duplicated across pages.

The page (already bounded by `limit`) is additionally assembled within
`defaults.max_response_chars`, the same way `recall`'s `results` are — large `items`
(long `content` fields) can leave `items.length` smaller than `limit` even on the last
page. `truncated` is `true` whenever either cause applies (more pages exist, or this
page itself had to leave trailing items out), and `cursor` always resumes from the last
item actually included in `items`, so a byte-budget cut never causes the next page to
silently skip a memory.

`memory://list` and `memory://{id}` apply the same lifecycle-visibility rule as `search`/`recall`: an expired, decay-eligible `T2`/`T3` memory is excluded (reads on `memory://{id}` return `NOT_FOUND`). `T0` and `T1` memories remain visible regardless of transient expiry.

### `memory://inject` - Session Context Injection

The inject resource builds a budgeted text payload for injecting into an LLM context window:

1. Category content is prepended first (full content, in order), capped to its
   reserved share of the budget: `(1 - auto_inject.memory_budget_fraction) × budget`.
   Whatever categories leave unused rolls into the memory section below (no waste).
2. **Pinned memories are always included next**, ahead of recency/relevance
   selection, regardless of where they would otherwise rank (see [Pinning Memories
   for Guaranteed Inject](#pinning-memories-for-guaranteed-inject) below).
3. Memories are appended (content or summary depending on space) into the remaining
   budget — always at least `auto_inject.memory_budget_fraction × budget` when
   memories exist, so category content can no longer starve the memory section.
   - `memory://inject` (no hint): top memories by **recency**, unchanged from before
     this option existed.
   - `memory://inject/{hint}`: top memories by **hybrid relevance** to the hint (see
     below).
   - A memory that is both pinned and independently selected here is excluded from
     this step (matched by ID) so it appears exactly once, not twice, and doesn't
     consume an extra slot of `auto_inject_limit`.
4. The payload is truncated at `auto_inject.max_chars`, interpreted per
   `auto_inject.budget_unit` (default 30,000 characters). This applies to pinned
   content too: if a namespace's pinned memories alone exceed the memory section's
   reserved share, they truncate per-item like any other content and `truncated`
   is `true`.

Query parameters:
- `namespace` - namespace to inject from (default: `global`)

Response:
```json
{
  "content": "## company-standards (company-values)\n...\n## api-contracts (architecture)\n...\n- [semantic] Our auth service uses JWT...\n",
  "truncated": false,
  "total_results": 42,
  "categories_count": 2,
  "memories_count": 10
}
```

Touching a memory via `memory://{id}` increments its access count and schedules a deferred flush.

### `memory://inject/{hint}` - Relevance-Conditioned Session Injection

A parameterized variant of `memory://inject` that selects the memory section by
**hybrid relevance to a caller-provided hint** (a task phrase, repo name, or topic)
instead of recency:

- The hint is a URI path segment: URI-decoded once, trimmed, and capped to 500
  characters (the same limit `search`/`recall` enforce on a query) before it drives
  hybrid search over the resolved namespace.
- Selection reuses the same composite/RRF ranking, expiry filtering, and top-K limit
  (`defaults.auto_inject_limit`) as a normal `search`/`recall` call. Unlike the
  hintless path, a hinted read **records access** on the selected memories — it's a
  recall in every meaningful sense.
- If the embedding provider is unavailable, selection degrades gracefully to the
  fulltext leg — the payload still gets produced, just without the semantic
  contribution.
- An empty hint (blank after trimming) falls back to the recency behavior above.
- **Near-duplicate suppression**: when `auto_inject.dedup_suppression` is `true`
  (default), a candidate whose vector similarity to an already-selected memory
  exceeds `deduplication.similarity_threshold` is skipped, and the freed budget goes
  to the next distinct candidate. **Pinned memories are exempt from this in both
  directions**: two near-duplicate pinned memories are both injected (never
  suppressed against each other), and a pinned memory never suppresses — and is
  never suppressed by — a relevance-selected candidate that happens to be a
  near-duplicate of it.

Example: `memory://inject/deploy%20to%20production` conditions selection on
"deploy to production".

The response shape is identical to `memory://inject`.

### Pinning Memories for Guaranteed Inject

Both `memory://inject` and `memory://inject/{hint}` normally select their memory
section by recency or relevance, which means a specific fact only makes it into the
injected context if it happens to rank well — a critical operating rule ("always use
pnpm, never npm") can silently drop out if nothing referenced it recently and it
doesn't match the current hint. **Pinning** closes that gap: a pinned memory is
always included in the memory section, regardless of recency or relevance rank.

- **Set via `remember`** at write time (`pinned: true`/`false`) — on a dedup
  **UPDATE**, omitting `pinned` preserves the existing memory's pin state, so a
  content correction doesn't silently unpin a critical fact; pass it explicitly to
  change it.
- **Set via `tag`** as a dedicated, lightweight toggle (`pinned: true`/`false`) that
  doesn't touch content or require re-submitting it.
- **Bounded per namespace**: `defaults.pin_limit_per_namespace` (default `20`) caps
  how many memories can be pinned at once, enforced at write time. Pinning beyond
  the cap returns `INVALID_INPUT`; unpin one first to make room.
- **Draws from the existing memory-section budget** (`auto_inject.memory_budget_fraction`
  share) — there is no separate carve-out. If pinned content alone exceeds that
  share, it truncates per-item like any other content and the payload's `truncated`
  flag is set.
- **Exempt from near-duplicate suppression** in both directions (see above).
- **No effect on `search`/`recall`**: `pinned` never appears in `SearchResult` and
  never influences ranking or ordering — this is deliberately distinct from the `T0`
  retention tier, which only affects retention/ranking and has no inject-inclusion
  guarantee of its own. A memory can be `T0` and pinned, `T0` and unpinned, or any
  tier and pinned — the two are orthogonal.
- **Kill switch**: `auto_inject.pinned_enabled: false` (default `true`) disables the
  pinned-inclusion step entirely — both inject templates behave exactly as if no
  memory were pinned. The per-namespace cap is still enforced at write time
  regardless of this switch.
- **Durable**: pin state is persisted to the Qdrant payload and restored by
  `repair --mode from-qdrant` and cross-device sync, so it survives a SQLite rebuild.

### `memory://{id}/revisions` - Revision History

Returns the recorded revision history for a memory, newest first, under the same visibility rules as `memory://{id}` (`NOT_FOUND` for an unknown or expired-and-visibility-excluded memory). Only T0 memories accumulate revisions (see [T0 Revision History](#t0-revision-history)), so other tiers return an empty list.

Response:
```json
{
  "id": "<uuid>",
  "revisions": [
    { "id": 2, "memory_id": "<uuid>", "revision": 2, "content": "...", "updated_at": "2026-03-15T12:00:00.000Z", "updated_by": "client-a" },
    { "id": 1, "memory_id": "<uuid>", "revision": 1, "content": "...", "updated_at": "2026-03-10T09:00:00.000Z", "updated_by": "client-a" }
  ],
  "truncated": false
}
```

`revisions` is assembled within `defaults.max_response_chars` the same way `recall`'s
`results` are — `truncated: true` marks a response that left trailing (older)
revisions out for a memory with a long history.

To read this from a stdio client that lacks resource support, use the `revisions_list` tool instead (same data — see [MCP Tools Reference](#mcp-tools-reference)).

---

## MCP Prompts

BHGBrain declares the `prompts` MCP capability and serves two prompts via `ListPrompts`/`GetPrompt`, alongside its tools and resources:

| Prompt | Arguments | Description |
|---|---|---|
| `bootstrap-interview` | `section` (optional, `1`-`10`) | Drives the [bootstrap interview](#option-1-interactive-bootstrap-tool-recommended) via the `bootstrap` tool. Omit `section` for an overview of every section; specify it to jump straight to that section's questions. An out-of-range or non-integer `section` is rejected as a JSON-RPC InvalidParams error. |
| `session-context` | `hint` (optional) | Returns the same budgeted [`memory://inject`](#memoryinject---session-context-injection) (or `memory://inject/{hint}` when `hint` is given) context block as a single prompt message, for priming a new session with relevant memories and policy categories. |

Both prompts return a single `user`-role text message. For clients without prompt
support, the same functionality is reachable directly through the `bootstrap` tool and
the `memory://inject` resource, respectively — the prompts are a discoverability
layer, not new behavior.

Example:

```json
// List available prompts
{ "method": "prompts/list" }

// Jump straight to section 3 of the bootstrap interview
{ "method": "prompts/get", "params": { "name": "bootstrap-interview", "arguments": { "section": "3" } } }

// Get the session context block, biased toward a topic
{ "method": "prompts/get", "params": { "name": "session-context", "arguments": { "hint": "deploy to production" } } }
```

---

## Onboarding

BHGBrain offers three ways to build your work profile, from fully guided to batch import.

### Option 1: Interactive Bootstrap Tool (Recommended)

The `bootstrap` MCP tool drives a stateful 10-section interview directly within BHGBrain. It tracks progress, stores memories as you go, and supports pause/resume across sessions.

```json
// Start (or resume) the interview
{ "name": "bootstrap", "arguments": { "action": "start" } }

// Submit answers for a section
{ "name": "bootstrap", "arguments": { "action": "submit", "section": 1, "answers": "Jane Doe, CTO at Acme Corp..." } }

// Check progress
{ "name": "bootstrap", "arguments": { "action": "status" } }

// Re-do a section — reset is destructive (permanently deletes the section's
// memories) and requires an exact confirmation value
{ "name": "bootstrap", "arguments": { "action": "reset", "section": 3, "confirm": "RESET" } }
```

The tool returns the next section's questions after each submission, so the agent can drive the conversation naturally. Sessions persist in SQLite — you can close your client and pick up where you left off.

### Option 2: Bulk Profile Import

If you already have a completed profile document (from a previous bootstrap, a wiki, or structured notes), use the `import` tool to ingest it in one shot:

```json
// Import a 10-section bootstrap profile
{ "name": "import", "arguments": { "format": "profile", "content": "## 1. Identity & Role\n..." } }

// Import arbitrary markdown as memories
{ "name": "import", "arguments": { "format": "freeform", "content": "## Architecture\nWe use microservices..." } }

// Preview what would be stored without writing
{ "name": "import", "arguments": { "format": "profile", "content": "...", "dry_run": true } }
```

The tool parses the document into discrete memories with correct collection, tier, type, importance, and tags per section. Deduplication applies — safe to re-import after updates.

### Option 3: Manual Bootstrap Prompt

`BootstrapPrompt.txt` contains a standalone interview prompt you can paste into any AI conversation. The agent interviews you section by section and calls `bhgbrain.remember` for each fact. This works with any MCP-connected client without requiring the `bootstrap` or `import` tools.

### What it covers

All three methods walk through the same 10 sections:

| Section | What it captures |
|---|---|
| 1. Identity & role | Name, titles, primary vs client-facing roles |
| 2. Responsibilities | What you own, what you influence |
| 3. Goals | 30-day, quarterly, yearly priorities |
| 4. Communication style | How you want information presented |
| 5. Work patterns | Strategic thinking vs execution windows |
| 6. Tools & systems | Sources of truth, key platforms |
| 7. Company & entity map | Every org, client, product, and relationship |
| 8. GitHub / repo structure | Orgs, repos, who owns what |
| 9. Tenant & environment map | Azure tenants, dev/staging/prod |
| 10. Operating rules | Naming conventions, disambiguation, default assumptions |

**Bootstrap memories default to T0.** Content ingested via the bootstrap flow is tagged with the appropriate source (`agent` for the bootstrap tool, `import` for bulk import) and assigned tiers per the section mapping table.

---

## CLI Reference

```bash
# Memory operations
bhgbrain list                         # List recent memories (newest first)
bhgbrain search <query>               # Hybrid search
bhgbrain show <id>                    # Show full memory details
bhgbrain forget <id>                  # Delete a memory permanently

# Tier management
bhgbrain tier show <id>               # Show tier, expiry, access count for a memory
bhgbrain tier set <id> <T0|T1|T2|T3> # Change a memory's retention tier
bhgbrain tier list --tier T0          # List all memories in a specific tier

# Archive management
bhgbrain archive list                 # List archived (deleted) memory summaries
bhgbrain archive search <query>       # Search archive by text
bhgbrain archive restore <id>         # Restore an archived memory as a new T2 memory

# Stats and diagnostics
bhgbrain stats                        # DB stats, collection summary
bhgbrain stats --by-tier              # Memory count breakdown by retention tier
bhgbrain stats --expiring             # Show memories expiring in next 7 days
bhgbrain health                       # Full system health check

# Garbage collection (archives + deletes expired T2/T3; T1 is surfaced as
# reviewCandidates instead of deleted; Qdrant compaction runs automatically
# once a touched collection's deleted-vector ratio crosses the configured
# threshold — see retention.compaction_deleted_threshold)
bhgbrain gc                           # Run cleanup
bhgbrain gc --dry-run                 # Show candidates and review items without deleting
bhgbrain gc --tier T3                 # Clean up only T3 memories

# Memory distillation (clusters T2/T3 episodic memories into T1 semantic
# memories via an LLM call — see Memory Distillation. Off by default;
# requires retention.distillation.enabled: true and an extraction API key)
bhgbrain distill                      # Run distillation
bhgbrain distill --dry-run            # Show candidate clusters without calling the LLM or writing/archiving anything

# Audit log
bhgbrain audit                        # Show recent audit entries

# Repair (multi-device recovery)
bhgbrain repair --from-qdrant                # Hydrate local SQLite from Qdrant (current device's memories only, by default)
bhgbrain repair --from-qdrant --all-devices  # Hydrate from every device's memories, not just the current one

# Repair (embedding model migration — see Embedding Model Migration)
bhgbrain repair --re-embed                   # Migrate vectors stamped with a stale embedding identity
bhgbrain repair --re-embed --dry-run         # Preview how many rows would be re-embedded
bhgbrain repair --re-embed --include-legacy  # Also sweep up pre-provenance rows (no stamp at all)
bhgbrain repair --re-embed --batch-size 100  # Tune the per-batch size (default 50)

# Repair (stale vector sync flags — verify against Qdrant, re-embed what's actually missing)
bhgbrain repair --reconcile                  # Flip vector_synced flags for vectors confirmed in Qdrant (no re-embed), rebuild the rest
bhgbrain repair --reconcile --dry-run        # Preview how many memories are flagged unsynced

# Category management
bhgbrain category list                # List all categories
bhgbrain category get <name>          # Show category content
bhgbrain category set <name>          # Set/update category content (interactive)
bhgbrain category delete <name>       # Delete a category

# Backup management
bhgbrain backup create                # Create a backup in the data directory
bhgbrain backup list                  # List all known backups
bhgbrain backup restore <path>        # Restore from a .bhgb backup file

# Server management
bhgbrain server start                 # Start the MCP server
bhgbrain server status                # Check if the server is running and healthy
bhgbrain server token                 # Generate a new random bearer token
```

---

## MCP Tools Reference

BHGBrain exposes 21 MCP tools (20 when `security.expose_admin_tools` is `false`, the
default, which withholds `repair` from MCP). All tools validate input with Zod schemas
and return structured JSON. Errors use a consistent envelope:

```json
{
  "error": {
    "code": "INVALID_INPUT | NOT_FOUND | CONFLICT | AUTH_REQUIRED | RATE_LIMITED | EMBEDDING_UNAVAILABLE | INTERNAL",
    "message": "Human-readable description",
    "retryable": true
  }
}
```

An unanticipated failure is reported as `INTERNAL`. It is `retryable: false` when an
upstream dependency (Qdrant or the embedding provider) permanently rejected the request
with an HTTP 4xx other than `408`/`429` — retrying the same call cannot succeed; check
the server log's `tool_error` event for the cause. Other unanticipated failures stay
`retryable: true`.

> **Breaking changes (1.35.0):**
> - **Operator actions withheld by default:** `security.expose_admin_tools` defaults
>   to `false`. `repair` is no longer listed or callable over MCP or REST, and
>   `backup` no longer accepts `action: "restore"` from MCP or REST callers (use
>   `bhgbrain repair` and `bhgbrain backup restore <path>`, or set
>   `security.expose_admin_tools: true`). `backup create` and `backup list` stay callable.
> - **Read actions moved to read-only tools:** `collections` `list`, `category`
>   `list`/`get`, `revisions` `list`, `review` `list`, and `relate` `list` were removed
>   from those write tools and are now `collections_list`, `category_get` (pass `name`
>   for one category, omit it to list all), `revisions_list`, `review_list`, and
>   `relate_list`. Calling a removed action returns `INVALID_INPUT` naming the
>   remaining actions.
> - **Honest destructive hints:** `remember`, `import`, `review`, and `consolidate`
>   now declare `destructiveHint: true` (see the rule below). Clients that ask for
>   confirmation before destructive tools will now ask before `remember` and `import`.

**Titles and annotations:** every tool declares a human-readable `title` and MCP
behavioral `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, and
`openWorldHint: false` — every tool operates on the local store, never an open
external domain). **Annotation rule:** a tool is `readOnlyHint: true` only if none of
its actions changes stored data (`recall`, `search`, `collections_list`, `category_get`,
`revisions_list`, `review_list`, `relate_list`; read-only tools omit `destructiveHint`
and `idempotentHint`). A write tool is `destructiveHint: true` if any of its actions
can remove or overwrite stored content with no way to get it back through the server's
own tools (`remember`, `import`, `forget`, `collections`, `category`, `backup`,
`bootstrap`, `revisions`, `review`, `consolidate`) — for example, `remember` and
`import` run the write pipeline, which permanently deletes an invalidated or
contradicted memory without archiving it, and `review archive` / `consolidate merge`
keep only a summary/tags stub. Write tools whose changes can be undone or re-applied
through the server's tools are `destructiveHint: false` (`tag`, `feedback`, `relate`,
`repair`).

**Server instructions:** on both transports (stdio and Streamable HTTP `/mcp`), the
server returns an `instructions` string in the MCP `server/discover` result for
`2026-07-28` clients and in the MCP `initialize` result for `2025`-era clients (1,272 chars,
budgeted at ≤ 1,500). It tells the model what BHGBrain stores, to call `recall` before
answering questions that depend on earlier sessions, to prefer `search` for keyword/
fulltext matching, a specific mode, or archived memories, to `remember` durable facts
and decisions (not chatter or secrets), that a correcting `remember` can replace an
earlier memory, and that destructive actions need the user's request. It also states
the **namespace defaults**: `remember`, `recall`, `search`, `collections`,
`collections_list`, `review_list`, and `consolidate` default to `global`; `bootstrap`
and `import` default to `profile` (pass `namespace: "profile"` to `recall`/`search` to
find what they stored); `forget`, `tag`, `revisions`, `revisions_list`, `review`,
`feedback`, `relate`, and `relate_list` look up by `id` with no namespace argument;
`category`, `category_get`, `backup`, and `repair` are not namespace-scoped.

**outputSchema:** every tool declares an `outputSchema` with root `type: "object"`
describing its `structuredContent` shape, so MCP clients can validate and type results
instead of only JSON-parsing the text block. Tools with a single result shape use a
plain object schema; tools whose result varies by action, mode, or option (`collections`,
`category`, `category_get`, `backup`, `bootstrap`, `import`, `review`, `relate`,
`repair`, `consolidate`) use `anyOf` with one titled branch per shape (never `oneOf`,
because shapes such as `collections` create and delete overlap). Every branch leaves
`additionalProperties` open. An SDK client conformance test calls every tool for every
distinct result shape, and the serialized `tools/list` payload is capped by a size test.

---

### `remember` - Store a Memory

Store a durable fact, decision, or preference for later sessions with automatic deduplication, normalization, embedding, and tier classification. Use for lasting user or project knowledge, not transient chatter or secrets; a correction can replace an earlier memory. Defaults to namespace `global` and collection `general`. Over MCP, returns `{ "results": [{ "id", "summary", "type", "operation", "merged_with_id"?, "created_at" }] }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `content` | `string` | **Yes** | - | The content to store. Max 100,000 characters. Control characters are stripped. Content matching secret patterns is rejected. |
| `namespace` | `string` | No | `"global"` | Namespace scope. Pattern: `^[a-zA-Z0-9/-]{1,200}$` |
| `collection` | `string` | No | `"general"` | Collection within the namespace. Max 100 chars. |
| `type` | `"episodic" \| "semantic" \| "procedural"` | No | `"semantic"` | Memory type. Influences default tier assignment. |
| `tags` | `string[]` | No | `[]` | Tags for filtering and classification. Max 20 tags, each max 100 chars. Pattern: `^[a-zA-Z0-9-]+$`. The stored memory's `tags` may include additional content-derived entries auto-tagging adds on top of these — see [Auto-Tagging](#auto-tagging). |
| `category` | `string` | No | - | Attach to a category slot (implies T0 tier). Max 100 chars. |
| `importance` | `number (0-1)` | No | `0.5` | Importance score. Higher values are prioritized in stale cleanup. |
| `source` | `"cli" \| "api" \| "agent" \| "import"` | No | `"cli"` | Source of the memory. Affects default tier (e.g., agent+procedural → T1). |
| `retention_tier` | `"T0" \| "T1" \| "T2" \| "T3"` | No | auto-assigned | Explicit tier override. Takes precedence over all heuristics. |
| `pinned` | `boolean` | No | `false` on ADD; preserved on UPDATE | Pin this memory so it is always included in `memory://inject` payloads (see [Session Inject](#memoryinject---session-context-injection)), bounded by `defaults.pin_limit_per_namespace` (default 20). On a dedup **UPDATE**, omitting `pinned` preserves the existing memory's pin state — pass it explicitly to change it. Exceeding the per-namespace cap when newly pinning returns `INVALID_INPUT`. |
| `origin` | `object` | No | `null` | Caller-supplied content provenance: `{ session_id?, tool?, repo?, branch? }`, all optional free-form strings (max 200/100/200/200 chars respectively). Unknown keys are rejected. Distinct from the vector-identity `embedding_model` field — see [Content Provenance](#content-provenance). On a dedup **UPDATE**, omitting `origin` preserves the existing memory's origin; passing one replaces it. |
| `confidence` | `number (0-1)` | No | per-`source` (see below) | How much to trust this memory's content. Defaults from `pipeline.default_confidence[source]` (config, defaults `cli: 1.0, api: 1.0, agent: 0.7, import: 0.5`) when omitted. On a dedup **UPDATE**, the merged value is `max(existing, incoming)` — a second confirmation never lowers trust. See [Content Provenance](#content-provenance). |

**Long content is rejected, not silently mush-embedded:** content longer than
`pipeline.long_content_threshold_chars` (config, default `8,000` characters ≈ 1–2
pages) is rejected with an `INVALID_INPUT` error naming the character count, the
threshold, and the fix — call [`import`](#import---bulk-profile-import) with
`format: "freeform"` instead, or split the content into smaller `remember` calls. This
is intentional: embedding several thousand words as a single vector produces a
low-quality "mush vector" that matches many unrelated queries weakly instead of any one
query strongly. The 100,000-character hard cap in the table above still applies as an
absolute ceiling, but `long_content_threshold_chars` is the limit callers will actually
hit first.

**Output:**

```json
{
  "id": "3f4a1b2c-...",
  "summary": "Our auth service uses JWT with 1h expiry",
  "type": "semantic",
  "operation": "ADD",
  "created_at": "2026-03-15T12:00:00Z"
}
```

> **MCP envelope note (since v1.17.0):** the object/array shown above (and in the
> multi-candidate example below) is what `handleRemember` returns internally and
> exactly what `POST /tool/:name` (REST) still returns. Over the **MCP transport**
> (stdio and Streamable HTTP `/mcp`), the `CallTool` response normalizes a successful
> result to `{ "results": [...] }` — a one-element array for a single candidate,
> multiple elements when multi-candidate extraction splits content — both in
> `structuredContent` and the JSON text block, so a single `outputSchema` can describe
> both cases. A brittle MCP-side parser expecting the bare object must be updated to
> read `results[0]` (or iterate `results`); REST clients are unaffected.

`operation` is one of:
- `ADD` - new memory created
- `UPDATE` - existing similar memory was updated (content merged; for non-T0 memories the prior content is not kept as a revision)
- `DELETE` - an existing memory that the new content invalidates or contradicts was permanently deleted (not archived) and replaced by the new memory
- `NOOP` - exact or near-exact duplicate; existing memory returned

For `UPDATE` and `DELETE` operations, `merged_with_id` contains the ID of the memory that was updated or replaced. Because a `remember` call can permanently delete an existing memory, `remember` is annotated `destructiveHint: true`.

**Multi-candidate extraction:** when `pipeline.extraction_enabled` is `true` (default
`false`) and the content is at least `pipeline.extraction_min_chars` long, `remember`
may split multi-fact content into several atomic candidate memories via an LLM call,
each independently deduplicated/classified. In that case the tool returns a **JSON
array** of the same per-candidate object shown above — one entry per candidate —
instead of a single object:

```json
[
  {
    "id": "3f4a1b2c-...",
    "summary": "Alice owns the infra repo",
    "type": "semantic",
    "operation": "ADD",
    "created_at": "2026-03-15T12:00:00Z"
  },
  {
    "id": "9c7d2e5f-...",
    "summary": "Deploys go through GitHub Actions",
    "type": "semantic",
    "operation": "ADD",
    "created_at": "2026-03-15T12:00:00Z"
  }
]
```

Extraction failure of any kind (network error, timeout, malformed/empty response) falls
back to today's single-object response transparently — extraction never blocks or fails
a `remember` call. Any caller that assumes `remember` always returns a single object
must be updated to branch on array-vs-object before enabling `extraction_enabled`.

**Examples:**

```json
// Store an architectural decision (T0)
{
  "content": "Authentication uses JWT tokens signed with RS256. Public keys are rotated every 90 days and published at /.well-known/jwks.json",
  "type": "semantic",
  "tags": ["auth", "jwt", "architecture"],
  "importance": 0.9,
  "retention_tier": "T0"
}

// Store a meeting outcome (T2, auto-assigned)
{
  "content": "Sprint 14 retrospective: team agreed to add integration tests before merging new endpoints",
  "type": "episodic",
  "tags": ["sprint", "retrospective"],
  "source": "agent"
}

// Store a runbook (T1 via procedural type)
{
  "content": "## Deployment Runbook\n1. Run `npm run build`\n2. Push to staging\n3. Run smoke tests\n4. Tag release\n5. Deploy to prod",
  "type": "procedural",
  "tags": ["deployment", "runbook"],
  "source": "import",
  "importance": 0.8
}
```

---

### `recall` - Semantic Recall

Retrieve active memories by semantic (vector) similarity to a natural-language query, with optional collection, type, tag, date-range, and one-hop link filtering. Prefer `recall` before answering questions that depend on earlier sessions; use [`search`](#search---multi-mode-search) instead when you need keywords, fulltext/hybrid modes, or archived memories. Defaults to namespace `global`. Returns `{ "results": [...], "truncated" }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `query` | `string` | **Yes** | - | Recall query. Max 500 characters. |
| `namespace` | `string` | No | `"global"` | Namespace to search. |
| `collection` | `string` | No | - | Filter to a specific collection. Omit to search the default collection. |
| `type` | `"episodic" \| "semantic" \| "procedural"` | No | - | Filter results to a specific memory type. Pushed down into the store so `limit` counts matching memories. |
| `tags` | `string[]` | No | - | Filter to memories with at least one matching tag (match-any). Pushed down into the store so `limit` counts matching memories. Matches both caller-supplied and auto-derived tags equally — see [Auto-Tagging](#auto-tagging). |
| `limit` | `integer (1-20)` | No | `5` | Maximum number of results. |
| `min_score` | `number (0-1)` | No | `0.6` | Minimum cosine-similarity score, applied to `semantic_score` (not the fused/adjusted `score`). Results below this threshold are excluded. |
| `after` | `string (ISO 8601 date-time)` | No | - | Only include memories with `created_at >= after` (inclusive). Filters on creation time, not `updated_at`. Pushed down into the store so `limit` counts matching memories. |
| `before` | `string (ISO 8601 date-time)` | No | - | Only include memories with `created_at <= before` (inclusive). Filters on creation time, not `updated_at`. Pushed down into the store so `limit` counts matching memories. |
| `follow_links` | `boolean` | No | `false` | Also return each result's one-hop linked memories (edges created via the `relate` tool, both directions, all relations). Appended entries are marked `linked_from`/`link_relation`/`link_direction` so a client can tell an expanded neighbor from a directly relevant hit; see `relate` below. |

**Output:**

```json
{
  "results": [
    {
      "id": "3f4a1b2c-...",
      "content": "Authentication uses JWT tokens signed with RS256...",
      "summary": "Authentication uses JWT tokens signed with RS256",
      "type": "semantic",
      "tags": ["auth", "jwt", "architecture"],
      "score": 0.87,
      "semantic_score": 0.87,
      "retention_tier": "T0",
      "expires_at": null,
      "expiring_soon": false,
      "created_at": "2026-01-01T00:00:00Z",
      "last_accessed": "2026-03-15T12:00:00Z",
      "origin": { "session_id": "sess-abc123", "tool": "claude-code", "repo": "BHGBrain", "branch": "main" },
      "confidence": 1.0
    }
  ],
  "truncated": false
}
```

Every result also carries `origin`/`confidence` (see [Content Provenance](#content-provenance)
under `remember`) — `origin` is `null` when the memory was written without one; `confidence`
defaults per-source when the writer omitted it.

With `follow_links: true`, each base result's one-hop neighbors are appended after the
base results (never reducing how many base results `limit` allows), deduplicated
against the base set and each other, and capped at `limit` appended entries total.
Appended entries carry `score: 0` (a placeholder, not a relevance score — the same
convention `search`'s `include_archived` uses) plus `linked_from` (the base result's
id), `link_relation`, and `link_direction` (`"outgoing"` if the base result is the
edge's source, `"incoming"` if it is the target). A neighbor that is itself archived
is skipped.

`results` is assembled within `defaults.max_response_chars` (default `50000`): large
results (long `content` fields, a high `limit`) are included one at a time up to that
character budget, and `truncated: true` marks a response that had to leave trailing
results out to stay within it — `results.length` can then be smaller than `limit` even
when more matches existed. This is distinct from `min_score`/filter narrowing, which
`recall` cannot tell apart from a genuinely small result set; a caller that needs every
match despite a large budget should narrow the query or lower `limit` instead.

---

### `forget` - Delete a Memory

Permanently delete one memory and its vector by UUID, with no archive, and write an audit log entry. Use only when the user asks to remove a specific memory; to remove a whole collection use `collections` with `action: "delete"`. Finds the memory by ID across namespaces (no `namespace` argument). Returns `{ "deleted", "id" }`.

**Input:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | `string (UUID)` | **Yes** | The memory ID to delete. |

**Output:**

```json
{
  "deleted": true,
  "id": "3f4a1b2c-..."
}
```

Returns `NOT_FOUND` error if the ID does not exist or is already archived.

---

### `search` - Multi-Mode Search

Search memories in `semantic`, `fulltext` (keyword/BM25), or `hybrid` (default) mode, optionally setting `include_archived: true` to append archived summary matches. Prefer `search` for exact terms, a chosen mode, or archived memories; use [`recall`](#recall---semantic-recall) instead for semantic lookup with type/tag filters or linked neighbors. Defaults to namespace `global`. Returns `{ "results": [...], "degraded", "truncated" }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `query` | `string` | **Yes** | - | Search query. Max 500 characters. |
| `namespace` | `string` | No | `"global"` | Namespace to search. |
| `collection` | `string` | No | - | Filter to a specific collection. |
| `mode` | `"semantic" \| "fulltext" \| "hybrid"` | No | `"hybrid"` | Search algorithm. |
| `limit` | `integer (1-50)` | No | `10` | Maximum number of results. |
| `include_archived` | `boolean` | No | `false` | Also search archived memories (see [Decay, Cleanup, and Archiving](#decay-cleanup-and-archiving)) for a summary/tag term match: every whitespace-separated query term must match the retained summary or tags (case-insensitive substring per term); a query with no terms matches nothing. Matches are appended after active results, marked `archived: true`, and never reduce how many active results `limit` allows. Archived hits are not access-recorded. |
| `after` | `string (ISO 8601 date-time)` | No | - | Only include memories with `created_at >= after` (inclusive). Filters on creation time, not `updated_at`. Pushed down into the vector/fulltext store so `limit` counts matching memories - `search`'s first pushed-down filter. |
| `before` | `string (ISO 8601 date-time)` | No | - | Only include memories with `created_at <= before` (inclusive). Filters on creation time, not `updated_at`. Pushed down into the vector/fulltext store so `limit` counts matching memories. |

**Output:** Same structure as `recall` - `{ "results": [...], "truncated": false }` - but without the `min_score` gate, supporting up to 50 results, and an additional `degraded` field (`true` when hybrid mode fell back to fulltext-only). Archived matches (when `include_archived: true`) carry `archived: true`, use the retained summary as `content`, and have no meaningful `score` (they're metadata-term matches, not ranked). `results` is subject to the same `defaults.max_response_chars` budget and `truncated` semantics documented under `recall` above.

---

### `tag` - Manage Tags

Add or remove tags on an existing memory, or pin/unpin it for `memory://inject` without changing its content or embedding. Use to organize or curate memories after storing them; changes are reversible (`destructiveHint: false`). Finds the memory by ID across namespaces. Returns `{ "id", "tags" }` with the updated tag list.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Yes** | - | Memory to tag. |
| `add` | `string[]` | No | `[]` | Tags to add. Max 20 tags total after merge. |
| `remove` | `string[]` | No | `[]` | Tags to remove. |
| `pinned` | `boolean` | No | unchanged | Pin (`true`) or unpin (`false`) this memory, independent of tags — a dedicated toggle for [inject pinning](#memoryinject---session-context-injection) that doesn't require re-submitting content. Omit to leave pin state unchanged. Pinning a not-yet-pinned memory when the namespace is already at `defaults.pin_limit_per_namespace` returns `INVALID_INPUT`. |

**Output:**

```json
{
  "id": "3f4a1b2c-...",
  "tags": ["auth", "architecture", "jwt"]
}
```

Returns `INVALID_INPUT` if adding tags would exceed the 20-tag limit, or if pinning would exceed `defaults.pin_limit_per_namespace`.

---

### `collections` - Manage Collections

Manage memory collections in a namespace (default: `global`). `action: "create"` registers a collection for `remember` or `import`; `action: "delete"` removes a collection (pass `force: true` to permanently delete its memories too). Returns `{ "ok", "namespace", "name" }` for create, plus `deleted_memory_count` for delete. To list collections and counts, use [`collections_list`](#collections_list---list-collections).

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `action` | `"create" \| "delete"` | **Yes** | - | Action to perform. |
| `namespace` | `string` | No | `"global"` | Namespace context. |
| `name` | `string` | Required for `create`/`delete` | - | Collection name. Max 100 chars. |
| `force` | `boolean` | No | `false` | Required to delete a non-empty collection (deletes all memories). |

**`create` output:**
```json
{ "ok": true, "namespace": "global", "name": "architecture" }
```

**`delete` output:**
```json
{ "ok": true, "namespace": "global", "name": "architecture", "deleted_memory_count": 10 }
```

**Important:** Deleting a non-empty collection without `force: true` returns a `CONFLICT` error:
```json
{
  "error": {
    "code": "CONFLICT",
    "message": "Collection \"architecture\" is not empty (10 memories). Retry with force=true to delete all collection data.",
    "retryable": false
  }
}
```

---

### `collections_list` - List Collections

Read-only (`readOnlyHint: true`). Lists collections in a namespace (default: `global`)
with their active memory counts. Use before creating a collection or choosing a
`collection` filter for `remember`, `recall`, or `search`. Returns `{ "collections": [{ "name", "count" }], "truncated" }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `namespace` | `string` | No | `"global"` | Namespace scope. |

**Output:**
```json
{
  "collections": [
    { "name": "general", "count": 42 },
    { "name": "architecture", "count": 10 }
  ],
  "truncated": false
}
```

The result is assembled within `defaults.max_response_chars` the same way `recall`'s
`results` are; `truncated: true` marks a response that left trailing collections out
for a namespace with an unusually large number of them.

---

### `category` - Manage Policy Categories

Set or delete persistent policy categories - always-available context blocks that are
prepended to every `memory://inject` payload. To read one category or list all of them,
use the read-only [`category_get`](#category_get---read-policy-categories) tool.

**Input:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `action` | `"set" \| "delete"` | **Yes** | Action to perform. |
| `name` | `string` | **Yes** | Category name. Max 100 chars. |
| `slot` | `"company-values" \| "architecture" \| "coding-requirements" \| "custom"` | No (defaults to `"custom"` on `set`) | Category slot type. |
| `content` | `string` | Required for `set` | Category content. Max 100,000 characters. |

**`set` output:** Returns the full category record (same as `category_get` with `name`). Overwrites existing content in place with no prior-content snapshot.

**`delete` output:**
```json
{ "ok": true, "name": "coding-standards" }
```

---

### `category_get` - Read Policy Categories

Read-only (`readOnlyHint: true`). Reads one category's full content when `name` is
given, or lists all categories with 200-character previews when `name` is omitted.
Use to check standing rules before applying or updating them with `category`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | `string` | No | - | Category name to read. Omit to list all categories. |

**Output (with `name`):**
```json
{
  "name": "coding-standards",
  "slot": "coding-requirements",
  "content": "## Coding Standards\n\n- Use TypeScript strict mode\n...",
  "revision": 3,
  "updated_at": "2026-03-01T10:00:00Z"
}
```

**Output (without `name`):**
```json
{
  "categories": [
    {
      "name": "coding-standards",
      "slot": "coding-requirements",
      "preview": "## Coding Standards\n\n- Use TypeScript strict mode...",
      "revision": 3,
      "updated_at": "2026-03-01T10:00:00Z"
    }
  ]
}
```

---

### `backup` - Backup and Restore

Create, list, or restore memory backups. With the default `security.expose_admin_tools: false`,
MCP and REST callers can only use `create` and `list`; `restore` is CLI-only
(`bhgbrain backup restore <path>`) unless `security.expose_admin_tools: true` is set
(see [Operator Tool Exposure](#operator-tool-exposure)).

**Input:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `action` | `"create" \| "list" \| "restore"` (`"create" \| "list"` when admin tools are off) | **Yes** | Action to perform. |
| `path` | `string` | Required for `restore` | Backup file to restore: a file name from `backup list`, or its full path. Must be inside the server's backups directory (`<data_dir>/backups`) for MCP and REST callers; the CLI (`bhgbrain backup restore <path>`) accepts any readable path. |

For MCP and REST callers, `restore` accepts only a regular file inside `<data_dir>/backups`
(a bare file name or full path); paths outside it (via `..` or a symbolic link) or
non-regular files are refused with `INVALID_INPUT` before being opened, with the same
message whether or not an outside path exists. The CLI is not confined.

**`create` output:**
```json
{
  "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb",
  "size_bytes": 2048576,
  "memory_count": 1234,
  "created_at": "2026-03-15T12:00:00Z",
  "missing": false
}
```
Backup file retention (`backup.retention.max_count`/`max_age_days`) runs automatically after every successful `create` — see [Creating a Backup](#creating-a-backup).

**`list` output:**
```json
{
  "backups": [
    {
      "path": "...",
      "size_bytes": 2048576,
      "memory_count": 1234,
      "created_at": "2026-03-15T12:00:00Z",
      "missing": false
    }
  ]
}
```
`missing: true` flags a backup whose metadata row has no corresponding file on disk any more, rather than presenting it as restorable.

**`restore` output:**
```json
{
  "memory_count": 1234,
  "metadata_activated": true,
  "vector_reconciliation": {
    "status": "degraded",
    "state": "reconciling",
    "unsynced_vectors": 42,
    "message": "Restore activated SQLite metadata; vector reconciliation for the drifted subset is continuing in the background."
  }
}
```
`vector_reconciliation.state` is `"reconciled"` when no memory's vector actually drifted, no vector-only surplus remains unpruned, nothing needs re-embedding, and no stale `vector_synced` flags remain (see below); `"reconciling"` while a bounded background task re-embeds the drifted/missing subset or unpruned surplus remains as retryable work; `"pending"` if drift/surplus detection itself couldn't complete. See [Restoring from Backup](#restoring-from-backup).

---

### `bootstrap` - Interactive Onboarding

Run the stateful 10-section onboarding interview that stores profile memories (namespace default: `profile` — pass `namespace: "profile"` to `recall` or `search` to read stored answers). Supports pause/resume across sessions. `start`/`submit` return the current/next section with questions and progress (or a completion summary), `status` returns `{ "exists", ... }` progress (with nullable `last_updated`), and `reset` returns `{ "section", "message", "memories_removed" }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `action` | `"start" \| "submit" \| "status" \| "reset"` | **Yes** | - | The action to perform. |
| `section` | `integer (1-10)` | For submit/reset | - | Section number to submit answers for or reset. |
| `answers` | `string` | For submit | - | Your answers for the section. Max 500,000 characters. |
| `namespace` | `string` | No | `"profile"` | Namespace scope. |
| `confirm` | `string` | For reset | - | Must be exactly `"RESET"`. Omitted or wrong values leave storage unchanged. |

**Actions:**

- **`start`** — Creates a new session or resumes an existing one. Returns the first incomplete section's title, questions, and instructions.
- **`submit`** — Stores answers as discrete memories for the given section, marks it complete, and returns the next section.
- **`status`** — Returns progress overview: which sections are complete, memory counts, last updated.
- **`reset`** — **Destructive.** Permanently deletes all memories for a section and marks it as pending for re-collection. Requires `confirm: "RESET"`; an omitted or wrong value is rejected and nothing is deleted.

**Output (start):**

```json
{
  "complete": false,
  "current_section": 1,
  "title": "Identity & Role",
  "questions": ["What is your full name...?", "..."],
  "instructions": "Answer the questions for Section 1: Identity & Role. Then call bootstrap with action: \"submit\", section: 1, and your answers.",
  "progress": { "complete": 0, "total": 10 }
}
```

**Notes:**
- Sessions are persisted in SQLite — survives client restarts.
- One session per namespace. Calling `start` on an existing session resumes it.
- Submitting to an already-complete section returns an error; use `reset` first.

---

### `import` - Bulk Profile Import

Import a 10-section `profile` or `freeform` document as discrete memories, chunking long text. Defaults to namespace `profile` (pass `namespace: "profile"` to `recall` or `search` to find them). Returns `{ "dry_run", "format", "memories_created", "duplicates_skipped", "collections", "sections_processed"?, "sections_ignored"?, "previews"? (dry run), "failed"?, "failures"? }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `format` | `"profile" \| "freeform"` | **Yes** | - | `"profile"` for 10-section bootstrap output, `"freeform"` for arbitrary markdown. |
| `content` | `string` | **Yes** | - | The document text to import. Max 500,000 characters. |
| `namespace` | `string` | No | `"profile"` | Namespace scope. |
| `dry_run` | `boolean` | No | `false` | When `true`, returns a preview of what would be stored without writing. |

**Output:**

```json
{
  "dry_run": false,
  "format": "profile",
  "memories_created": 24,
  "duplicates_skipped": 2,
  "collections": ["identity", "goals", "entities", "..."],
  "sections_processed": 10
}
```

**Notes:**
- `format: "profile"` recognizes `## N.` section headings and maps each to the correct collection, tier, type, importance, and tags.
- `format: "freeform"` splits by headings and paragraph boundaries with default metadata (collection: `general`, tier: `T2`).
- Deduplication applies via the existing write pipeline — re-importing identical content is a `NOOP`, but content that invalidates, contradicts, or closely matches an existing memory can `DELETE` or `UPDATE` (overwrite) it, so `import` is annotated `destructiveHint: true` (pass `dry_run: true` to preview first).
- `dry_run: true` returns memory previews with zero writes:

  ```json
  {
    "dry_run": true,
    "format": "profile",
    "memories_created": 1,
    "duplicates_skipped": 0,
    "collections": ["identity"],
    "sections_processed": 1,
    "sections_ignored": [11],
    "previews": [
      { "content_snippet": "My name is Ada Lovelace...", "collection": "identity", "type": "semantic", "retention_tier": "T0", "tags": ["identity", "role", "profile"], "section": 1 }
    ]
  }
  ```
- Headings numbered outside the 10 storage-mapped sections (e.g. a document written against an older 12-section template) are not silently dropped — their numbers are reported in `sections_ignored` so you know content was skipped instead of losing it without notice.
- If [`remember`](#remember---store-a-memory) rejected your content for exceeding `pipeline.long_content_threshold_chars`, use `import` with `format: "freeform"` here instead — it splits the document by heading/paragraph boundaries and embeds each chunk independently, avoiding the single mush-vector problem `remember`'s threshold guards against.
- A parsed chunk longer than `import.max_chunk_chars` (default `8000`) is deterministically hard-split into that many characters per piece instead of being embedded as one oversized chunk or rejected outright — every piece still becomes its own memory candidate.
- If the resulting chunk count (after any hard-splitting) exceeds `import.max_chunks` (default `500`), the whole call — dry run or not — is rejected with `INVALID_INPUT` naming the observed count and the configured maximum, before any embedding provider call is made.
- Embeddings for the parsed chunks are requested from the provider in batches of `import.embedding_batch_size` (default `100`) rather than one request per chunk, so outbound provider calls scale with chunk-count/batch-size. A whole batch's embedding call failing does not lose those chunks — each falls back to being embedded individually through the normal write-pipeline path.
- A chunk whose write fails outright (every extraction candidate for it rejected) does not abort the rest of the import: it is counted in a `failed` field and detailed in a `failures` array (`[{ "chunk_index": 4, "error": "..." }]`), both present only when at least one chunk failed.

---

### `revisions` - Revert Memory Revision History

Reverts a memory's content to a prior revision. Namespace visibility is resolved the
same way `forget` and `tag` do (the memory is looked up by ID first). Only T0 memories
accumulate revisions — see [T0 Revision History](#t0-revision-history). To read a
memory's history, use the read-only [`revisions_list`](#revisions_list---list-memory-revisions) tool.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `action` | `"revert"` | **Yes** | - | Operation to perform. |
| `id` | `string (UUID)` | **Yes** | - | The memory ID. |
| `revision` | `number` | **Yes** | - | The revision number to revert to. |

**Output:**

```json
{
  "id": "3f4a1b2c-...",
  "revision": 1,
  "content": "the restored content"
}
```

**Notes:**
- Revert restores the target revision's content through the same path `remember`'s UPDATE dedup path uses: new checksum, re-embedded vector, re-upserted into Qdrant. The pre-revert content is preserved as a new, append-only history entry **only while the memory is T0** (`StorageManager.updateMemory` snapshots prior content for T0 only); reverting a non-T0 memory (for example after `bhgbrain tier set` demoted it) overwrites its current content with no snapshot, which is why `revisions` is `destructiveHint: true`.
- A `REVISE` audit event records the source revision number, distinguishable from the generic REVISE the write pipeline logs on ordinary T0 content changes.
- Reverting requires the embedding provider — if it is unavailable the revert fails with `EMBEDDING_UNAVAILABLE` and the memory is left completely unchanged (no partial write, no vector desync).
- Reverting to a revision number that does not exist for the memory returns `NOT_FOUND`.

---

### `revisions_list` - List Memory Revisions

Read-only (`readOnlyHint: true`). Lists a memory's revision history, newest first,
with full historical content per revision. Call before `revisions` with `action: "revert"`
to pick a revision number. Returns `{ "id", "revisions": [...], "truncated" }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Yes** | - | The memory ID. |

**Output:**

```json
{
  "id": "3f4a1b2c-...",
  "revisions": [
    { "id": 2, "memory_id": "3f4a1b2c-...", "revision": 2, "content": "...", "updated_at": "2026-03-15T12:00:00.000Z", "updated_by": "client-a" },
    { "id": 1, "memory_id": "3f4a1b2c-...", "revision": 1, "content": "...", "updated_at": "2026-03-10T09:00:00.000Z", "updated_by": "client-a" }
  ],
  "truncated": false
}
```

A memory with no content changes returns an empty `revisions` array, not an error.
The result is assembled within `defaults.max_response_chars` the same way `recall`'s
`results` are (see [`recall`](#recall---semantic-recall) above): each revision carries
its full historical `content`, and `revisions_per_memory_max` may be configured
unbounded, so a memory with a long history can exceed the budget — `truncated: true`
then marks a response that left trailing (older) revisions out.

---

### `review` - Review Queue Disposition and Archive Restore

Dispositions T1 review-queue memories (`keep`/`archive`) and restores archived records
(`restore`). To list memories due for review, use the read-only
[`review_list`](#review_list---list-review-queue) tool. Content revision is deliberately
not duplicated here — use `remember`'s UPDATE path for that.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `action` | `"keep" \| "archive" \| "restore"` | **Yes** | - | Which operation to perform. |
| `id` | `string (UUID)` | **Yes** | - | The memory ID. For `restore`, the original memory's ID, looked up in the archive. |

**Output (`action: "keep"`):**

```json
{
  "id": "3f4a1b2c-...",
  "review_due": "2027-03-01T00:00:00.000Z",
  "expires_at": "2027-03-01T00:00:00.000Z"
}
```

Confirms the memory is still accurate: re-extends both `review_due` and `expires_at`
per the memory's tier lifecycle policy (reusing the same computation `remember` and
access-driven promotion use), regardless of `sliding_window_enabled` — an explicit
human confirmation gets the full extension even when passive sliding-window renewal is
disabled. Records a `REVISE` audit event noting a review confirmation. Returns
`NOT_FOUND` if the memory does not exist.

**Output (`action: "archive"`):**

```json
{ "id": "3f4a1b2c-...", "archived": true }
```

Routes the memory through the same archive transition GC uses: its vector and links
are removed, its row is deleted from `memories` after `memory_archive` retains only its
summary, tags, tier, and access stats (full `content` is **not** retained), and an
`ARCHIVE` audit event is recorded. Returns `NOT_FOUND` if the ID has never existed, and
`CONFLICT` if it is already archived. Because full content cannot be recovered through
the server's tools, `review` is annotated `destructiveHint: true`.

**Output (`action: "restore"`):**

```json
{
  "id": "9c2e5f10-...",
  "restored_from": "3f4a1b2c-...",
  "archive_id": 42,
  "restored": true
}
```

Re-creates an active memory from the archive record's retained summary and tags at the
original tier — a provenance-carrying **stub**, not a resurrection: the original
content and vector were never retained, so the restored memory's content is its
archived summary, tagged with its original tags plus a `restored-from-archive` marker
tag, and freshly embedded so it participates in search. The archive row is retained
(not deleted), unlike the CLI's `archive restore` command. Records a `RESTORE` audit
event linking the archive origin. Returns `NOT_FOUND` if no archive record exists for
the given ID.

---

### `review_list` - List Review Queue

Read-only (`readOnlyHint: true`). Lists non-archived T1 memories due for review in a
namespace (default: `global`), oldest-due-first, with cursor pagination. Use to find
memories to `keep` or `archive` with `review`. Returns `{ "items": [...], "cursor" }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `days` | `integer (0-3650)` | No | `0` | Look-ahead window in days beyond "due now". `0` returns only memories already due. |
| `namespace` | `string` | No | `"global"` | Namespace scope. |
| `limit` | `integer (1-100)` | No | `20` | Page size. |
| `cursor` | `string` | No | - | Pagination cursor returned by a prior `review_list` call. |

**Output:**

```json
{
  "items": [
    {
      "id": "3f4a1b2c-...",
      "namespace": "global",
      "collection": "general",
      "summary": "Deployment runbook for the payments service",
      "tags": ["deployment", "runbook"],
      "retention_tier": "T1",
      "review_due": "2026-03-01T00:00:00.000Z",
      "expires_at": "2026-03-01T00:00:00.000Z"
    }
  ],
  "cursor": "2026-03-01T00:00:00.000Z|3f4a1b2c-..."
}
```

Items are non-archived T1 memories whose `review_due` is at or before "now + `days`",
returned oldest-due-first. `cursor` is `null` once a page returns fewer than `limit`
items; pass it back as the `cursor` input to fetch the next page.

---

### `feedback` - Record Recall Usefulness

Records whether a memory previously returned by `recall` or `search` was actually
useful, as an immutable event in a dedicated `recall_feedback` table keyed to the
memory. **This version is purely additive**: it has no effect on ranking, lifecycle, or
any `recall`/`search`/`review` result — no aggregation, no read/list surface, no
ranking or lifecycle coupling exists yet. Events are collected so a future change can
tune `search.ranking` weights, decay rates, and dedup thresholds against evidence
instead of defaults chosen by inspection.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Yes** | - | The memory ID from a prior `recall`/`search` result. |
| `useful` | `boolean` | **Yes** | - | Whether the result was useful. |
| `query` | `string (max 500 chars)` | No | - | The query that produced this result, carried through for future analysis. Not validated against any prior call. |
| `score` | `number (0-1)` | No | - | The score the caller observed for this result, carried through for future analysis. |

**Output:**

```json
{
  "id": "3f4a1b2c-...",
  "useful": true,
  "recorded_at": "2026-03-01T00:00:00.000Z"
}
```

Looks the memory up the same way `tag`/`forget` do (active rows only) and returns
`NOT_FOUND` if it does not exist, including an ID that exists only in the archive.
`query`/`score` are stored exactly as given — `null` when omitted, never a fabricated
default — and are not cross-checked against any real prior `recall`/`search` call, the
same trust model `tag`/`forget` already extend to any caller-supplied `id`. Multiple
feedback events for the same memory each persist as distinct rows; none overwrites an
earlier one. Recording feedback never mutates the referenced memory's own fields
(`access_count`, `importance`, `retention_tier`, `review_due`, `updated_at` are all
left untouched).

---

### `relate` - Connect Memories with Typed Edges

Connects memories with typed, directed edges — a general, caller-authored relationship
alongside the write pipeline's automatic `merged_from` replacement pointer (which
`relate` leaves untouched). Five relations are supported: `refines`, `contradicts`,
`derived_from`, `about_same_entity`, `follows`. Edges are directed (`from_id` → `to_id`)
but `relate_list` and `recall`'s `follow_links` (see above) walk both directions, so
conceptually symmetric relations (`contradicts`, `about_same_entity`) behave
symmetrically in practice. Both `add` and `remove` can be undone by the opposite call,
so `relate` is `destructiveHint: false`. To list edges, use the read-only
[`relate_list`](#relate_list---list-memory-links) tool.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `action` | `"add" \| "remove"` | **Yes** | - | Which operation to perform. |
| `from_id` | `string (UUID)` | **Yes** | - | Source memory ID. |
| `to_id` | `string (UUID)` | **Yes** | - | Target memory ID. Must differ from `from_id`. |
| `relation` | `"refines" \| "contradicts" \| "derived_from" \| "about_same_entity" \| "follows"` | **Yes** | - | Edge type. |

**Output (`action: "add"`):**

```json
{
  "id": 42,
  "namespace": "global",
  "from_id": "3f4a1b2c-...",
  "to_id": "9c2e5f10-...",
  "relation": "refines",
  "created_at": "2026-03-01T00:00:00.000Z",
  "created": true
}
```

Idempotent: re-adding an edge identical to one that already exists (same `from_id`,
`to_id`, and `relation`) returns the existing row with `created: false` instead of
erroring or creating a duplicate. Returns `NOT_FOUND` if either memory ID does not
exist, and `INVALID_INPUT` if `from_id === to_id` or the two memories belong to
different namespaces (cross-collection links within the same namespace are allowed).

**Output (`action: "remove"`):**

```json
{ "removed": true, "from_id": "3f4a1b2c-...", "to_id": "9c2e5f10-...", "relation": "refines" }
```

Deletes the named edge (re-creatable with `add`). Returns `NOT_FOUND` if it does not exist.

Deleting a memory (via `forget`, or `review`'s `archive` action) cascade-deletes every
edge that referenced it, so `memory_links` never carries a dangling reference to a
missing memory. No new `AuditOperation` is recorded for `relate` — the edge table
itself, with `created_at`/`created_by` on each row, is the durable record.

---

### `relate_list` - List Memory Links

Read-only (`readOnlyHint: true`). Lists the typed edges connected to a memory, in both
directions by default, optionally filtered by `relation` or `direction`. Works for
active and archived memories. Returns `{ "id", "links": [...] }`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Yes** | - | The memory whose edges to list. |
| `relation` | `"refines" \| "contradicts" \| "derived_from" \| "about_same_entity" \| "follows"` | No | - | Optional edge-type filter. |
| `direction` | `"from" \| "to" \| "both"` | No | `"both"` | Filter edges by direction relative to `id`. |

**Output:**

```json
{
  "id": "3f4a1b2c-...",
  "links": [
    {
      "id": 42,
      "from_id": "3f4a1b2c-...",
      "to_id": "9c2e5f10-...",
      "relation": "refines",
      "direction": "outgoing",
      "created_at": "2026-03-01T00:00:00.000Z",
      "created_by": "c1"
    }
  ]
}
```

Returns every edge touching `id`, in either direction unless `direction` narrows it,
each marked `outgoing` (`id` is `from_id`) or `incoming` (`id` is `to_id`). Uses the
archived-inclusive lookup, so edges on a memory about to be archived remain listable.
Returns `NOT_FOUND` if `id` does not exist.

---

### `repair` — Recover SQLite rows, migrate stale stamps, or verify unsynced vectors

Repairs local state from external sources. `mode: "from-qdrant"` (default) recovers
memories from Qdrant into the local SQLite database — used for multi-device setup,
data loss recovery, or new device onboarding. `mode: "re-embed"` migrates memories
whose embedding stamp differs from the active `embedding.provider`/`embedding.model`
— see [Embedding Model Migration](#embedding-model-migration). `mode: "reconcile"`
re-checks memories flagged `vector_synced = 0` against Qdrant: rows whose vector
exists with a matching checksum/embedding stamp get their flag flipped without
re-embedding, and only genuinely missing vectors are re-embedded — the product path
that clears stale unsynced flags on a live database (for example after restoring a
backup whose image carried them). See also [Repair and Recovery](#repair-and-recovery).

> **Operator action:** withheld from MCP and REST callers unless
> `security.expose_admin_tools: true` is set (default `false`). Run
> `bhgbrain repair --from-qdrant`, `bhgbrain repair --re-embed`, or
> `bhgbrain repair --reconcile` from the command line (see
> [Operator Tool Exposure](#operator-tool-exposure)).

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `mode` | `"from-qdrant" \| "re-embed" \| "reconcile"` | No | `"from-qdrant"` | Which repair operation to run. |
| `dry_run` | `boolean` | No | `false` | When `true`, reports what would change without making changes. |
| `device_id` | `string` | No | — | (`from-qdrant` only) Filter recovery to memories created by a specific device. Mutually exclusive with `all_devices`. |
| `all_devices` | `boolean` | No | `false` | (`from-qdrant` only) Explicitly recover memories from every device. Mutually exclusive with `device_id`. This is also the default behavior when neither field is provided. |
| `include_legacy` | `boolean` | No | `false` | (`re-embed` only) Also re-embed legacy rows with no embedding stamp at all (predating provenance stamping), not just rows stamped with a different model. |
| `batch_size` | `number` | No | `50` | (`re-embed`, `reconcile`) Memories processed per batch (1-500). |

**Output (`mode: "from-qdrant"`):**

```json
{
  "dry_run": false,
  "all_devices": true,
  "device_id_filter": null,
  "collections_scanned": 2,
  "points_scanned": 47,
  "already_in_sqlite": 12,
  "skipped_no_content": 3,
  "recovered": 32
}
```
When `device_id` is passed, `device_id_filter` holds that ID and `all_devices` is `false`, and `skipped_device_filter` reports how many points were skipped by the filter. `errors` is omitted when empty, or is an array of error strings (`["Failed to insert ...: ..."]`) when any page or row failed.

**Notes:**
- Only points with `content` in their Qdrant payload can be recovered. Pre-1.3 memories without content in Qdrant are reported as `skipped_no_content`.
- Recovered memories preserve their original `device_id` from the Qdrant payload. If no `device_id` exists in the payload, the local device's ID is used.
- Recovered memories also preserve whatever embedding identity (if any) their source vector was already stamped with, rather than claiming the active configuration's identity — recovery reconstructs metadata for an existing vector, it does not produce a new one.
- Passing both `device_id` and `all_devices: true` is rejected as invalid input.
- After recovery, run `npm run build` and restart the server if needed. The recovered memories are immediately available for search and recall.

**Output (`mode: "re-embed"`, `dry_run: true`):**

```json
{
  "mode": "re-embed",
  "dry_run": true,
  "active_identity": "openai/text-embedding-3-small@1536",
  "expected_identity": "openai/text-embedding-3-large@3072",
  "include_legacy": false,
  "would_re_embed": 118
}
```

(`expected_identity` is `null` when no identity has been adopted yet.)

**Output (`mode: "re-embed"`, `dry_run: false`):**

```json
{
  "mode": "re-embed",
  "dry_run": false,
  "active_identity": "openai/text-embedding-3-small@1536",
  "include_legacy": false,
  "updated": 118,
  "failed": 0,
  "remaining": 0,
  "bound_reached": false,
  "converged": true
}
```

**Notes:**
- Selection is based on the stamp itself, so an interrupted run resumes safely — rows already re-stamped with the active identity simply stop matching on the next call.
- A per-memory embed/upsert failure is isolated (counted in `failed`, left for a future run) rather than aborting the whole batch.
- `converged: true` means no stale-stamped rows remain (within the requested `include_legacy` scope); the store's expected identity is updated and the `embedding` health degradation clears immediately, without a restart.
- Available from the CLI regardless of `security.expose_admin_tools`: `bhgbrain repair --re-embed [--include-legacy] [--batch-size <n>] [--dry-run]`.

**Output (`mode: "reconcile"`, `dry_run: true`):**

```json
{
  "mode": "reconcile",
  "dry_run": true,
  "unsynced_vectors": 24
}
```

**Output (`mode: "reconcile"`, `dry_run: false`):**

```json
{
  "mode": "reconcile",
  "dry_run": false,
  "verified": 22,
  "re_embedded": 2,
  "failed": 0,
  "remaining": 0,
  "bound_reached": false
}
```

**Notes:**
- `verified` counts rows whose existing Qdrant vector was confirmed (checksum and embedding stamp match) and whose `vector_synced` flag was flipped — no embedding provider call was made for them (their current metadata payload is written to the vector point first, so a payload left stale by a failed metadata refresh is refreshed rather than hidden behind the flipped flag).
- `re_embedded` counts rows whose vector was genuinely missing or drifted and was rebuilt from the SQLite content in the same run.
- `failed` counts only rows the rebuild pass could not re-embed: rows whose stamp read failed in the verification pass stay unsynced and are retried by the rebuild pass in the same run, so they are never double-counted.
- The verification pass is bounded (batch size, time, and batch-count caps) and resumable: an interrupted run simply picks up the remaining unsynced rows on the next invocation. Both passes share one 60 s budget, but the verification pass may use at most half of it — the rebuild pass always receives at least 30 s, so rows that genuinely need rebuilding are rebuilt in the same run instead of the whole budget being spent on stamp reads that repeat identically on the next call. Progress is reported across both passes.
- Available from the CLI regardless of `security.expose_admin_tools`: `bhgbrain repair --reconcile [--batch-size <n>] [--dry-run]`.

---

### `consolidate` - Duplicate Cluster Discovery and Merge

Discovers and merges near-duplicate *existing* memories — the read-side gap write-time
dedup leaves open. Dedup (see [Deduplication](#deduplication)) only ever compares an
incoming write against what's already stored; nothing looks
*backward* across memories that already exist. Imports and degraded-window writes (an
embedding-provider outage falling back to a looser checksum/Jaccard heuristic)
routinely leave near-duplicates that write-time dedup structurally cannot catch after
the fact. `action: "list"` scans one namespace/collection for clusters of near-duplicate
memories using a bounded, paginated per-point similarity query (never a full pairwise
scan); `action: "merge"` consolidates an explicit, human-chosen cluster into one target
memory, reusing the `review` tool's archive transition per source. There is no
automatic or scheduled merge path — `merge` always requires an explicit `target_id` and
`source_ids`.

**Input:**

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `action` | `"list" \| "merge"` | **Yes** | - | Which operation to perform. |
| `namespace` | `string` | No | `"global"` | Namespace scope. |
| `collection` | `string` | No | `"general"` | Collection scope. Clusters never span collections. |
| `cursor` | `string` | No | - | (`list` only) Pagination cursor returned by a prior `list` call. |
| `min_cluster_size` | `integer (>= 2)` | No | `2` | (`list` only) Clusters smaller than this are dropped from the result. |
| `target_id` | `string (UUID)` | Required for `merge` | - | The memory every source is merged into. Content and embedding are left unchanged. |
| `source_ids` | `array<string (UUID)>` | Required for `merge` | - | Memory IDs to merge into `target_id` and archive. Must not include `target_id`. |

**Output (`action: "list"`):**

```json
{
  "clusters": [
    {
      "members": [
        {
          "id": "3f4a1b2c-...",
          "summary": "Deployment runbook for the payments service",
          "tags": ["deployment", "runbook"],
          "importance": 0.7,
          "access_count": 4,
          "updated_at": "2026-02-01T00:00:00.000Z"
        },
        {
          "id": "9c2e5f10-...",
          "summary": "Payments service deployment runbook (v2)",
          "tags": ["deployment"],
          "importance": 0.5,
          "access_count": 1,
          "updated_at": "2026-01-15T00:00:00.000Z"
        }
      ],
      "suggested_target": "3f4a1b2c-..."
    }
  ],
  "cursor": null
}
```

Memories are grouped into a cluster when they're connected, within the scanned page, by
a similarity edge at or above `consolidation.similarity_threshold` (default `0.9` —
deliberately below the write-time dedup UPDATE thresholds, so `list` surfaces
candidates dedup itself would not have auto-merged). `suggested_target` is a **hint
only**: the member with the highest `importance` (ties broken by `access_count`, then
most-recently `updated_at`). `merge` never infers `target_id` from it — a caller must
name it explicitly. `cursor` is `null` once the scanned page is smaller than
`consolidation.max_scan_per_call`; pass it back to continue scanning a larger
namespace/collection across multiple calls.

The per-point neighbor lookups a scanned page requires run with at most
`consolidation.neighbor_discovery_concurrency` (default `8`) in flight at once —
bounded so a large page neither serializes one lookup at a time nor fires the whole
page's worth of requests concurrently. If the fan-out is still running once
`consolidation.neighbor_discovery_deadline_ms` (default `10000`) elapses, `list`
returns early with a non-null `cursor` resuming right after the last member whose
neighbors were resolved — a member the deadline cut off before reaching is never
included in a cluster that call, and is picked back up (with fresh neighbor discovery)
on the next `list` call using that cursor.

**Output (`action: "merge"`):**

```json
{ "target_id": "3f4a1b2c-...", "merged": ["9c2e5f10-..."], "failed": [], "failures": [] }
```

On success, the target's `tags` become the union of its own tags and every source's
tags, its `importance` becomes the maximum across the target and all sources, and its
`merged_from` field records every merged source id (comma-joined, appended to any prior
value — a memory can be the target of more than one consolidation over its life). Each
source is archived through the same transition `review`'s `archive` action uses:
vector and links removed, only summary/tags/tier retained in `memory_archive`, and an
`ARCHIVE` audit event recorded with `action: "consolidate"` and `merged_into` naming
the target. The target's prior `tags`/`importance` are not snapshotted either, so
`consolidate` is annotated `destructiveHint: true` — full source content cannot be
recovered through the server's tools (`review restore` returns only a summary stub).
Rejects with `INVALID_INPUT` if `target_id` appears in `source_ids` or if a source
belongs to a different namespace/collection than the target (nothing is archived in
that case), and `NOT_FOUND` if a source id has never existed. A source that is already
archived is silently skipped rather than rejected, so retrying a `merge` call that
partially succeeded is safe. If archiving a source fails partway through, the
response's `merged`/`failed` arrays distinguish what succeeded from what didn't — the
failed source is left live, not both archived and undeleted.

---

## Docker

BHGBrain provides official Docker support with two deployment modes: self-hosted Qdrant (sidecar container) and Qdrant Cloud (external).

### Quick Start

```bash
# 1. Copy and configure environment (optional — a missing .env no longer aborts
#    startup; you still need OPENAI_API_KEY for embeddings).
cp .env.example .env
# Edit .env with your OPENAI_API_KEY and other settings

# 2a. Self-hosted Qdrant (includes Qdrant sidecar)
docker compose --profile self-hosted up

# 2b. Qdrant Cloud (no sidecar, configure BHGBRAIN_QDRANT_URL in .env)
docker compose up
```

The server is available at `http://localhost:3721` (published to host loopback
only by default). Check health with:

```bash
curl http://localhost:3721/health/live
```

The container's own `HEALTHCHECK` polls `/health/live` for the same reason: it runs
with no credentials, and the full diagnostic `/health` snapshot requires Bearer auth
(see [Health & Metrics](#health--metrics)).

### Security defaults

The container binds the API to `0.0.0.0` so the published port is reachable, and
is **authenticated by default**:

- If `BHGBRAIN_TOKEN` is unset, the entrypoint **generates a bearer token** on
  first run and persists it to `/data/bhgbrain-token` (owner-only file mode).
  The token value itself is never printed to container logs — only the path
  it was saved to — so `docker compose logs` alone can never leak a working
  credential. Retrieve it with:

  ```bash
  docker compose exec bhgbrain cat /data/bhgbrain-token
  ```

- Provide your own stable token by setting `BHGBRAIN_TOKEN` in `.env`:

  ```bash
  echo "BHGBRAIN_TOKEN=$(openssl rand -hex 24)" >> .env
  ```

- The published port maps to host loopback (`127.0.0.1:3721:3721`), so the API is
  not LAN-reachable by default. Change the mapping in `docker-compose.yml` to
  expose it externally.

- The `self-hosted` profile's Qdrant sidecar is loopback-only for the same
  reason (`127.0.0.1:6333:6333`) — Qdrant has no authentication configured in
  this stack, so every stored vector/payload would otherwise be reachable to
  anyone on the LAN. Only widen its port mapping behind your own authenticated
  reverse proxy or firewall.

- To intentionally run **without** authentication, set
  `BHGBRAIN_ALLOW_UNAUTHENTICATED=true` (the server logs a warning; not
  recommended for non-loopback bindings).

The container also runs as a non-root user (`node`).

The image also sets `NODE_ENV=production` as defense in depth (dropping Express's
dev-mode overhead). This is not what keeps error responses from leaking stack traces —
the terminal JSON error middleware guarantees structured envelopes in every
environment, container or not — but it's a sane default for a runtime image regardless.

### Compose Profiles

| Command | What runs |
|---------|-----------|
| `docker compose --profile self-hosted up` | BHGBrain + Qdrant sidecar (port 6333) |
| `docker compose up` | BHGBrain only (connect to Qdrant Cloud via env vars) |

### Docker Environment Variables

These `BHGBRAIN_*` env vars override values from `/data/config.json` (`$BHGBRAIN_DATA_DIR/config.json`) when set. Every other setting — such as `embedding.provider`, `embedding.azure.resource_name`, `llm.base_url`, or `security.expose_admin_tools` — is file-only: edit `/data/config.json` and restart the container.

| Variable | Config field | Default in container | Description |
|----------|-------------|---------------------|-------------|
| `BHGBRAIN_DATA_DIR` | `data_dir` | `/data` | Container volume path |
| `BHGBRAIN_HTTP_HOST` | `transport.http.host` | `0.0.0.0` | Bind address |
| `BHGBRAIN_HTTP_PORT` | `transport.http.port` | `3721` | HTTP port |
| `BHGBRAIN_QDRANT_MODE` | `qdrant.mode` | `embedded` | `embedded` or `external` |
| `BHGBRAIN_QDRANT_URL` | `qdrant.external_url` | — | Qdrant endpoint URL |
| `BHGBRAIN_REQUIRE_LOOPBACK` | `security.require_loopback_http` | `false` | Loopback restriction |
| `BHGBRAIN_ALLOW_UNAUTHENTICATED` | `security.allow_unauthenticated_http` | `false` | Skip auth check |
| `BHGBRAIN_LOG_LEVEL` | `observability.log_level` | `info` | Log verbosity |

Plus the existing runtime variables: `OPENAI_API_KEY`, `BHGBRAIN_TOKEN`, `QDRANT_API_KEY`, `BHGBRAIN_DEVICE_ID`.

### Volume

The `/data` volume (`BHGBRAIN_DATA_DIR`) persists the SQLite database (`brain.db`), `config.json`, backups (`backups/`), and the generated bearer token (`bhgbrain-token`) across container restarts. Because the image does not pass `--config`, **`/data/config.json`** is both written on first boot and read on every subsequent start — edit `/data/config.json` (through a host bind mount such as `/opt/bhgbrain/data/config.json`, or inside the container) and restart the container for file-only settings to take effect.

### Bootstrap on First Run

When a container starts with an empty `/data` volume and connects to a Qdrant instance that already has memories, BHGBrain automatically hydrates the local SQLite database from Qdrant via `bootstrapFromQdrant()`. No manual `repair` step is needed. This automatic hydration is intentionally unscoped by device — it recovers every device's memories onto the fresh, empty database. Running `bhgbrain repair --from-qdrant` manually afterward defaults to the current device's memories only (pass `--all-devices` to widen it); see [CLI Reference](#cli-reference).

### Building the Image

```bash
docker build -t bhgbrain .
```

The image uses a multi-stage build on `node:22-slim` (~200MB final size). The healthcheck uses Node.js native `fetch()` — no `curl` required.

### Azure VM with Tailscale

To run one shared server on an Azure Linux VM that your devices reach privately over a [Tailscale](https://tailscale.com) tailnet, with no inbound ports open to the internet, follow **[docs/deploy-azure-vm-tailscale.md](docs/deploy-azure-vm-tailscale.md)**. It covers creating the VM, installing Docker and Tailscale, a compose file built for that layout ([`deploy/azure-vm/docker-compose.yml`](deploy/azure-vm/docker-compose.yml)), Tailscale access rules, connecting each device's MCP client, and day-to-day operations (redeploys, backups, token rotation).

---

## Upgrading

### 1.36 → 1.37 (Azure Entra auth for Foundry)

**No manual migration required.** All existing installs keep the default
`"api-key"` credential modes and behave exactly as before.

- **Keyless Azure AI Foundry calls.** With `embedding.azure.auth: "entra"` the
  Azure embedding provider sends a Microsoft Entra token from the managed
  identity instead of the `api-key` header, and `AZURE_FOUNDRY_API_KEY` is not
  read. With `llm.auth: "entra"` every chat feature (extraction, summarization,
  rerank, query expansion, contradiction detection, distillation) does the same
  against `llm.base_url` (on Foundry, feature models must equal deployment
  names). New top-level `entra` config section: `scope` (default
  `https://cognitiveservices.azure.com/.default`) and `client_id` (default
  null = system-assigned identity). The identity needs **Cognitive Services
  OpenAI User** on the account; `scripts/azure/Deploy-AzureFoundry.ps1
  -ManagedIdentityPrincipalId <id> [-ChatModel <model>] [-DisableKeyAuth]`
  provisions it and writes the config. New runtime dependency
  `@azure/identity`.
- See [Azure Entra ID (managed identity)](#azure-entra-id-managed-identity).

### 1.35 → 1.36 (MCP 2026-07-28 & SDK v2)

**Dependency change (no config or data migration):** BHGBrain now serves MCP
revision **`2026-07-28`** on **MCP TypeScript SDK v2**, replacing
`@modelcontextprotocol/sdk` with **`@modelcontextprotocol/server`** and
**`@modelcontextprotocol/node`** at runtime (and **`@modelcontextprotocol/client`**
for tests). Existing configuration and stored memories need no changes.

- **Both protocol eras on one endpoint:** `2026-07-28` clients connect with no
  handshake (`server/discover`, per-request `MCP-Protocol-Version`, `Mcp-Method`,
  and `Mcp-Name` headers validated against the body, `400` on mismatch or
  unsupported version). `2025`-era clients (such as `2025-11-25`) keep working
  statelessly on both HTTP (`application/json` replies, no `Mcp-Session-Id`,
  `405` on `GET`/`DELETE`) and stdio.
- **Cancellation and progress:** `import`, `repair` (`from-qdrant` and
  `re-embed`), `consolidate list`, and `backup create` stop at the next safe
  point on client disconnect or cancellation, logging `tool_cancelled` with
  `units_completed`. `import` and `repair` send `notifications/progress` when the
  caller supplies `_meta.progressToken`.
- **Observability and caching:** new `mcp_request` log event and
  `bhgbrain_mcp_requests_total{era}` counter (`modern`/`legacy`), `status="cancelled"`
  on `bhgbrain_tool_calls_total`, and `cacheScope: "public"`, `ttlMs: 300000` on
  `2026-07-28` list/discovery results (`resources/read` stays `private`, `0`).
- **Client note (SDK v2 `Client`):** a v2 `Client` defaults to `versionNegotiation.mode: 'legacy'`;
  pass `{ versionNegotiation: { mode: 'auto' } }` (or `{ mode: { pin: '2026-07-28' } }`)
  to negotiate `2026-07-28`. Claude Code negotiates `2026-07-28` (`modern`);
  Kimi CLI currently connects as `2025-11-25` (`legacy`), which is served on the
  same endpoint.

**Rollback:** redeploy the previous image/package; no data or configuration is
migrated in either direction.

### 1.34 → 1.35 (Operator Actions & Read-Only Tool Split)

**Breaking changes:**

1. **Operator actions are CLI-only by default (`security.expose_admin_tools: false`).**
   `repair` is no longer listed or callable over MCP/REST, and `backup` over MCP/REST
   accepts only `create` and `list` (`restore` is refused with `INVALID_INPUT`).
   Run `bhgbrain backup restore <path>` and `bhgbrain repair --re-embed` /
   `bhgbrain repair --from-qdrant` from the shell, or set
   `{ "security": { "expose_admin_tools": true } }` in `config.json` to restore the
   previous MCP/REST surface. `backup create` and `backup list` are unchanged, and
   scheduled/CLI backups are unaffected. See
   [Operator Tool Exposure](#operator-tool-exposure) (including the rollback note
   about removing `security.expose_admin_tools` from a newly written `config.json`
   before downgrading).
2. **Read actions moved out of five write tools into five read-only tools:**
   - `collections` `list` → `collections_list`
   - `category` `list` / `get` → `category_get` (omit `name` to list all)
   - `revisions` `list` → `revisions_list`
   - `review` `list` → `review_list`
   - `relate` `list` → `relate_list`

   Calling a removed action on the write tool now fails input validation with
   `INVALID_INPUT` naming the remaining actions. `backup`, `bootstrap`, and
   `consolidate` keep their `list` actions.
3. **Tool annotations now match the code:** `remember`, `import`, `review`, and
   `consolidate` declare `destructiveHint: true`. Clients that confirm destructive
   tool calls will start asking before `remember` and `import`.

---

### 1.34.14 → 1.34.15 (HTTP Origin and Host Validation)

**Breaking for one case:** an unauthenticated server (no `BHGBRAIN_TOKEN`) reached by a non-loopback name — for example an open container (`BHGBRAIN_ALLOW_UNAUTHENTICATED=true`) reached over a LAN as `http://nas:3721` — now answers `403 FORBIDDEN` until that name is added to `security.allowed_hosts` in `config.json`. Servers with a bearer token and CLI/agent clients that send no `Origin` header need no configuration change; `/health/live` and `/health/ready` remain exempt from the `Host` check. See [Origin and Host Checks](#origin-and-host-checks).

**Rollback note:** the server only writes `config.json` on first boot (or when `device.id` changes). A `config.json` first written by 1.34.15 contains `security.allowed_origins` and `security.allowed_hosts`, which earlier versions' strict schema rejects; if you roll back to an earlier version, remove those two keys from `config.json`.

### 1.3 → 1.4 (Resilience & Observability)

**No manual migration required.** All new features use backward-compatible defaults.

What's new:

- **Circuit breakers** for OpenAI and Qdrant. After consecutive failures exceed the threshold (default 5), the breaker opens and short-circuits requests for 30 seconds before probing recovery. States are visible in the health endpoint (`circuitBreakers` field). Configure via `resilience.circuit_breaker` in `config.json`.
- **Azure embedding provider.** Added support for Azure AI Foundry (Azure OpenAI-compatible embeddings endpoint). Configure `embedding.provider: "azure-foundry"` and provide `embedding.azure.resource_name` and `AZURE_FOUNDRY_API_KEY` environment variable.
- **Azure rollout guidance.** Treat `embedding.model` as the Azure deployment name, validate retrieval quality in a canary namespace or collection before cutover, and roll back by switching `embedding.provider` back to `"openai"` and restarting the process.
- **Percentile metrics.** Histogram metrics now emit `_p50`, `_p95`, and `_p99` suffixes alongside the existing `_avg` and `_count`.
- **Post-restore reconciliation hardening.** `backup.restore` now acquires a fail-safe guard via `beginRestoreOperation()`, isolates vector reconciliation errors per-step, and flushes progress incrementally. A vector-store failure during reconciliation returns degraded readiness instead of a full restore failure.
- **stdio log routing.** Pino structured logs are redirected to stderr when `--stdio` is active, preventing corruption of the MCP JSON-RPC handshake on stdout.
- **Type safety.** Internal `as any` casts replaced with typed interfaces and `SqlParams` throughout the codebase.
- **Test coverage.** New test suites for embedding, HTTP transport, metrics, logger, health, and CLI modules.

**New config section**:
```jsonc
{
  "resilience": {
    "circuit_breaker": {
      "failure_threshold": 5,       // consecutive failures to open
      "open_window_ms": 30000,      // ms before half-open probe
      "half_open_probe_count": 1    // probes to close
    }
  }
}
```

**Azure embedding configuration** (adds `embedding.azure`):
```jsonc
{
  "embedding": {
    "provider": "azure-foundry",
    "model": "my-embedding-deployment",
    "dimensions": 1536,
    "azure": {
      "resource_name": "my-foundry-resource"
    }
  }
}
```

---

### 1.2 → 1.3 (Multi-Device Memory & Data Resilience)

**No manual migration required.** BHGBrain automatically upgrades on startup.

What happens on first start after upgrade:

- **SQLite**: A nullable `device_id` column is added to the `memories` table. Existing memories remain `device_id = null` (pre-migration).
- **Qdrant**: A `device_id` keyword index is created on each collection (handled by `ensureCollection`).
- **Config**: A `device.id` field is resolved (from config, env, or hostname) and persisted to `config.json`.
- **Write path**: All new memories store `content`, `summary`, and `device_id` in the Qdrant payload alongside the vector embedding.
- **Search path**: If a memory exists in Qdrant but not in local SQLite, the search result is constructed from the Qdrant payload instead of being dropped.

**New tool**: `repair` — reconstructs local SQLite from Qdrant. Run this on any device that has an empty or incomplete SQLite database to recover shared memories.

**New config section**:
```jsonc
{
  "device": {
    "id": "my-workstation"  // optional — auto-generated from hostname if omitted
  }
}
```

**Backward compatible**: Pre-1.3 memories without `device_id` or content in Qdrant continue to work normally. They simply cannot be recovered via the `repair` tool.

**Post-1.3 refinements (1.4.10)**: An audit of the multi-device feature found and fixed a real migration gap plus a couple of contract drifts:

- The `device_id` Qdrant payload index is now ensured **unconditionally** on every `ensureCollection` call, not just when a collection is first created — collections created before this feature shipped now get migrated too.
- `BHGBRAIN_DEVICE_ID` now **takes precedence** over a persisted `device.id`, matching the "env vars win" contract used elsewhere. When it overrides a persisted value, the new value is re-persisted.
- `config.json` is rewritten only when the device id was newly synthesized or changed by an env override, not on every startup.
- The `repair` tool gained an explicit `all_devices` boolean, mutually exclusive with `device_id`, as the documented all-devices path (the previous implicit "omit `device_id`" behavior still works unchanged).

---

### 1.0 → 1.2 (Tiered Memory Lifecycle)

**No manual migration required.** BHGBrain automatically upgrades existing databases on startup.

What happens on first start after upgrade:

- SQLite schema is migrated in-place - new columns (`retention_tier`, `expires_at`, `decay_eligible`, `review_due`, `archived`, `vector_synced`) are added to the `memories` table with safe defaults.
- All existing memories are assigned `retention_tier = T2` (standard retention, 90-day TTL by default).
- Qdrant collections are unchanged - no re-indexing required.
- Existing `config.json` files are fully forward-compatible. New config fields (`retention.tier_ttl`, `retention.tier_budgets`, etc.) are applied from defaults.

**Backup recommended before upgrading** (precautionary):

```bash
bhgbrain backup create
```

The backup is stored in the data directory (`%LOCALAPPDATA%\BHGBrain\` on Windows, `~/.bhgbrain/` on Linux/macOS).

---

## Behavior Notes

### Collections Delete Semantics

`collections.delete` rejects non-empty collections by default — and "non-empty" counts every non-archived row, including expired or `deletion_pending` rows awaiting retention cleanup, which an unforced delete would otherwise hard-delete before retention could archive them. Use `force: true` to override. An unforced delete also re-checks after dropping the Qdrant collection: rows that raced in during that step are kept (marked unsynced) and the delete is refused, exactly as for a non-empty collection:

```json
{
  "action": "delete",
  "namespace": "global",
  "name": "general",
  "force": true
}
```

### Backup Restore Activation

`backup.restore` reloads runtime SQLite state before returning success. Restore responses include `metadata_activated: true` when restored data is immediately active. The server does not need to be restarted.

Restore acquires a fail-safe guard (`beginRestoreOperation()`, plus the cross-process `.restore.lock` file and every mutation's own lock check — see [Restoring from Backup](#restoring-from-backup)) that blocks concurrent writes while the candidate is validated in a scratch copy, the live/candidate database files are swapped, and restored vectors are checked for drift and surplus against Qdrant. Vectors are **not** unconditionally cleared and re-embedded: only memories whose content checksum differs from (or is missing in) Qdrant are marked for re-embedding, so a no-drift restore completes without calling the embedding provider at all. If the embedding model/dimensions changed since the backup was taken, restore falls back to a full rebuild instead; if Qdrant's existing state simply can't be read (a transient outage), it conservatively re-embeds the corpus without clearing anything and reports that as a distinct `inspection-failed` cause rather than a model change.

Once the drift/surplus check finishes, the guard is released — re-embedding the drifted subset (if any) runs in a bounded background task (a timeout and batch cap per pass) instead of holding up the restore call or blocking other writers for its duration. It retries automatically with backoff on transient failures; if it never fully catches up, `health://status` keeps reporting `vector_reconciliation.state: "pending"` (or `"reconciling"` while a pass is in flight) rather than silently leaving semantic search blank. Progress is flushed to disk at batch granularity, so a hard crash mid-reconciliation loses at most one batch of work — restart safely resumes from the remaining unsynced set via idempotent re-upsert. Vector-only surplus deletion (points with no restored SQLite row) runs synchronously as part of the drift/surplus check itself, in bounded batches; a batch that fails to delete keeps `vector_reconciliation` degraded with the remaining count rather than reporting healthy over unresolved orphan work.

### HTTP Hardening

- `/health/live` and `/health/ready` are intentionally unauthenticated for probe
  compatibility; the full diagnostic `/health` snapshot requires the same Bearer auth
  as every other route. See [Health & Metrics](#health--metrics).
- Rate limiting keys on trusted request identity (IP) and ignores `x-client-id` for enforcement.
- Audit/request-log `client_id` is likewise derived from the trusted request identity (`req.ip`), never from the caller-supplied `x-client-id` header — that header is accepted only as a non-authoritative debug hint and is never trusted for the audit trail.
- `memory://list` enforces `limit` bounds of `1..100`; invalid values return `INVALID_INPUT`.
- Every HTTP failure path — a thrown/rejected route handler, a malformed JSON request body, a malformed `?uri=` on `GET /resource` — returns the structured `{error:{code,message,retryable}}` envelope. No stack trace or HTML error page ever leaves the process, regardless of `NODE_ENV`; a terminal Express error middleware backstops anything a route doesn't handle itself, and unanticipated errors are still logged server-side (just not echoed into the response body).
- Responses disable the `X-Powered-By` header and set `X-Content-Type-Options: nosniff`. Responses are gzip-compressed when the client sends `Accept-Encoding: gzip`, except `text/event-stream`, which is never buffered for compression.
- `transport.http.keep_alive_timeout_ms` / `headers_timeout_ms` / `request_timeout_ms` (defaults 65 s / 66 s / 300 s) replace Node's own socket-timeout defaults, which are too short for keep-alive behind a reverse proxy and too permissive against slow-loris holds. `headers_timeout_ms` must be greater than `keep_alive_timeout_ms` — config validation rejects a value that doesn't satisfy this. `request_timeout_ms` bounds only receiving a request and sending the response, so it cannot cut short an in-flight tool call on `POST /mcp`.

### Graceful Shutdown

On `SIGINT`/`SIGTERM` (both transports) — and, for stdio, when the client closes its end of the pipe — the server:

1. Immediately flushes any dirty SQLite state to disk.
2. Drains live connections: closes the transports of in-flight MCP requests (HTTP) or the MCP `Server`/transport (stdio).
3. Stops the scheduled cleanup and distillation timers.
4. Closes the SQLite connection (checkpoints the write-ahead log and flushes again if anything became dirty during the drain).
5. Exits with code `0`.

A second signal during shutdown is ignored — the sequence above runs at most once. If the drain hasn't finished within **10 seconds**, the server logs a `shutdown_timeout` event, flushes SQLite synchronously one more time, and exits with code `1` so orchestrators (Docker, systemd, Kubernetes) can distinguish a forced shutdown from a clean one. This bounds `docker stop`/container-restart shutdowns to a predictable window instead of running out the clock to a `SIGKILL`.

### Fail-Closed Authentication

- Non-loopback HTTP bindings require a bearer token by default.
- If `BHGBRAIN_TOKEN` is not set and the host is non-loopback, the server refuses to start.
- To explicitly allow unauthenticated external access, set `security.allow_unauthenticated_http: true` in config. A high-visibility warning is logged at startup.

### Degraded Embedding Mode

- If embedding provider credentials are missing at startup, the server starts in **degraded mode** instead of crashing.
- Embedding-dependent operations (semantic search, memory ingestion) return `EMBEDDING_UNAVAILABLE` at request time.
- Fulltext search and category reads still work in degraded mode.
- Health probes report embedding status as `degraded` without making real API calls.
- When a provider is configured, its embedding health probe is a **single-shot, bounded request** (respecting `embedding.request_timeout_ms`) with no retry/backoff — consistent across `openai` and `azure-foundry`. The probe bypasses the circuit breaker and reports a boolean; it does not run the production retry loop, so it reflects current provider health quickly instead of blocking for several seconds during an outage.

### MCP Response Contracts

- Tool call responses include structured JSON payloads.
- Error responses set `isError: true` in the MCP protocol for client-side routing.
- Parameterized resources (`memory://{id}`, `memory://inject/{hint}`, `category://{name}`, `collection://{name}`) are exposed as MCP resource templates via `resources/templates/list`.

### Search and Pagination

- **Collection scoping:** Fulltext and hybrid search respect the caller-provided `collection` filter in both semantic and lexical candidate sets.
- **Stable pagination:** `memory://list` uses composite cursors (`created_at|id`) for deterministic ordering. Rows sharing the same timestamp are not skipped or duplicated across pages.
- **Dependency surfacing:** Semantic search propagates Qdrant failures as explicit errors instead of returning empty results silently.

### Operational Observability

- **Bounded metrics:** Histogram values use a bounded circular buffer (last 1000 samples).
- **Metric semantics:** Histogram metrics emit `_avg`, `_p50`, `_p95`, `_p99`, and `_count` suffixes.
- **Atomic writes:** Database and backup file writes use write-to-temp-then-rename to prevent truncated partial files on crash.
- **Deferred flush:** Read-path access metadata (touch counts) uses bounded async batching (5s window) instead of synchronous full-database flushes per request.
- **Cross-store consistency:** SQLite updates are rolled back if the corresponding Qdrant operation fails.

### T0 Revision History

When a T0 (foundational) memory is updated, the prior version is automatically snapshotted to the `memory_revisions` table. This provides an append-only audit trail for critical knowledge changes. The current revision is always what Qdrant stores; prior revisions are searchable via fulltext only.

### Embedding Model Compatibility

Collections lock their embedding model and dimensions at creation time. If you change `embedding.model` or `embedding.dimensions` in config, new memories in existing collections will be rejected with a `CONFLICT` error until you create a new collection. This prevents mixing incompatible embedding spaces in the same Qdrant index.

**Provider-specific notes:**
- **OpenAI**: The `embedding.model` field specifies the OpenAI model name (e.g., `text-embedding-3-small`).
- **Azure Foundry**: The `embedding.model` field specifies the Azure deployment name. The `embedding.dimensions` must match the output dimensions configured for that deployment.

Make sure to set `embedding.provider` to `"openai"` or `"azure-foundry"` accordingly.

**Supported models and fail-fast validation:** `embedding.model` is validated at startup against a fixed supported-model set — `text-embedding-ada-002` (fixed 1536 dimensions), `text-embedding-3-small` (up to 1536 dimensions), `text-embedding-3-large` (up to 3072 dimensions) — for both providers. An unsupported model, or `dimensions` outside the chosen model's cap, fails config validation before the server starts, with an error naming the configured model and listing the supported set. For Azure, the deployment name configured in `embedding.model` must match one of these supported model families; deployments named after unsupported models will not start. This replaced silent behavior where an unrecognized model could produce vectors with the wrong dimensionality against the Qdrant collection.

**Migration guidance:**
- Use a canary namespace or collection before switching production traffic to Azure.
- Roll back by switching `embedding.provider` back to `"openai"` and restarting BHGBrain.
- Reuse an existing collection only when the model family and configured dimensions remain compatible; otherwise create a new collection to avoid mixing embedding spaces.

### stdio Log Routing

In stdio transport mode (`--stdio`), pino structured logs are written to **stderr** rather than stdout. This is non-negotiable for MCP protocol correctness: the MCP SDK uses stdout exclusively for JSON-RPC framing. Any non-JSON output on stdout (such as log lines) will cause MCP clients to fail the initialization handshake.

- In HTTP mode, logs continue to write to stdout as normal.
- The `createLogger()` function accepts an optional `destination` stream; `index.ts` passes `process.stderr` when `isStdio` is detected.
- To capture stdio-mode logs to a file: `node dist/index.js --stdio 2>bhgbrain.log`

### Secret Detection

The write pipeline rejects any content matching patterns for API keys, database credentials, private keys, and common secret formats. This is a safety net - never use BHGBrain as a secrets vault.

### Tier Promotion Does Not Reach T0

Automatic promotion via access count can promote `T3 → T2` and `T2 → T1`, but **never to T0**. T0 assignment requires explicit intent: either pass `retention_tier: "T0"` in the `remember` call, or attach the memory to a category. This ensures foundational memories are always deliberately designated.
