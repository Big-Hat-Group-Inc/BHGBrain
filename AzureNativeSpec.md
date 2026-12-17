# Azure-Native Deployment: Container Apps and Azure SQL - Application Specification

**Status:** Draft 0.1 (for review; no proposals written yet)
**Date:** 2026-12-13
**Component:** `src/storage/`, `src/search/`, `src/backup/`, `src/config/`, `src/llm/`, `src/embedding/`, `deploy/`
**Affects:** storage layer, config loading, model-provider authentication, background scheduling, container image, deployment, backup and restore, documentation, tests
**MCP surface:** No new tools, resources or prompts. `backup` and `repair` behave differently on the new backend (section 4.10).

---

## 1. Purpose and Scope

BHGBrain runs today as two containers (the server and Qdrant) under docker compose on an Azure Linux VM, reached only over Tailscale. SQLite is the system of record and Qdrant holds the vectors.

This specification describes a second way to run it that uses Azure platform services instead of a VM:

- the server as a managed container on **Azure Container Apps**;
- all data, including vectors and the full-text index, in **Azure SQL Database**;
- **Tailscale** kept as the only way in, so every existing client keeps its URL and token;
- **managed identity** in place of stored keys wherever Azure supports it.

It is the reference for the OpenSpec proposals that will follow (section 14). It decides the architecture; it does not replace the per-change design documents.

### 1.1 Decisions already taken

| Question | Decision |
|---|---|
| Replace SQLite + Qdrant, or add beside it? | **Add.** Storage goes behind an interface. SQLite + Qdrant stays the default for self-hosters; Azure SQL is a second backend selected by config. |
| Outbound networking | **Nothing the operator manages.** No public IP, NAT gateway or inbound rule owned by the operator. The platform supplies outbound. |
| Azure SQL tier | **Always on, small fixed tier.** No auto-pause and no cold start. |
| Azure SQL network path | **Private endpoint, public access denied.** |

### 1.2 Non-goals

- No change to the MCP tool, resource or prompt lists.
- No scale-out beyond one replica. Sessions, rate limiting and caches stay in-process.
- No removal or deprecation of the SQLite + Qdrant backend.
- No Azure AI Search. One store does both search legs (section 4.5).
- No per-user identity. The single shared bearer token stays.

---

## 2. Current State

### 2.1 Deployment

`docs/deploy-azure-vm-tailscale.md` and `deploy/azure-vm/docker-compose.yml` describe the live shape: a `Standard_B2ms` VM with no inbound rules, a public IP used only for outbound, `tailscaled` on the host forwarding TCP 3721 to the server on loopback, and Qdrant with no published port. Data is two bind-mounted directories on the VM disk.

### 2.2 What the code inventory found

These figures are from `main` at `b72cbf0` (version 1.34.14).

| Area | Finding |
|---|---|
| SQLite API | `SqliteStore` (`src/storage/sqlite.ts:594`) has about 118 public methods; all but three are synchronous, because `node:sqlite` is synchronous. |
| Call sites | About 215 direct `storage.sqlite.*` calls in 13 non-test modules. The heaviest are `src/tools/index.ts` (62), `src/cli/index.ts` (36) and `src/backup/retention.ts` (23). |
| Existing interface | `SqliteStorage` (`sqlite.ts:112`) exists, but only `src/bootstrap/session.ts` is typed against it, and it carries file concepts (`flush*`, `exportDataToFile`, `activateDatabaseImage`, `getDatabasePath`). |
| Tests | Test doubles are cast to the concrete classes 101 times across 11 test files. |
| Full-text | FTS5 with `tokenize = 'porter unicode61'`, ranked by `bm25(memories_fts, 1.0, 1.0, 1.0, 2.0, 2.0)` (content 1, summary 2, tags 2). Every query term must match. The index is maintained by hand, with no triggers. |
| Vectors | One Qdrant collection per namespace and collection, cosine distance, eight payload indexes. A search with no collection fans out across every collection in the namespace. |
| Two-store consistency | Most of `StorageManager` (`src/storage/index.ts`) exists to keep the two stores in step: ordered writes, two-phase deletes, `vector_synced` and `deletion_pending` flags, drift detection, `reconcileVectorsFromSqlite`, `bootstrapFromQdrant`. |
| Backup | A `.bhgb` file is a SQLite image with a JSON header. It contains no vectors. Restore swaps the database file and then re-embeds whatever drifted. |
| Hybrid ranking | Reciprocal rank fusion in the app (`src/search/fusion.ts`), then a composite score, optional diversity reranking and an optional LLM rerank. None of it depends on the store. |
| Background work | Two in-process schedulers: retention clean-up daily at 02:00 UTC (on by default) and distillation at 03:00 UTC (off by default). There is no backup scheduler. |
| Single-process assumptions | MCP sessions, rate-limit buckets, caches, circuit breakers and the clean-up/restore lock are all in process memory. Restore also uses a `.restore.lock` file. |
| Model calls | Every outbound model call goes through `executeLlmRequest` (`src/llm/client.ts`). Authentication is a static key in every case. There is no Entra support and no `@azure/*` dependency. |
| Config | Nine settings have `BHGBRAIN_*` environment overrides. Embedding provider and model, `llm.base_url`, schedules and feature flags can only be set in `config.json`. |

### 2.3 Prerequisite defect

In the container, config is read from one path and written to another. `loadFileConfig` reads `--config=<path>` or `$HOME/.bhgbrain/config.json` (`src/config/index.ts:679-681, 743-745`). `ensureDataDir` writes `$BHGBRAIN_DATA_DIR/config.json` (`:905-926`). Neither compose file passes `--config`, so `/data/config.json` is written and never read.

Section 5.4 of the VM guide tells operators to edit that file to select Azure Foundry. By the code, the edit has no effect. This was found by reading the code and has not been reproduced on the live server. It must be fixed before the work in section 5.2, because the container design depends on config being read from a known path.

---

## 3. Target Architecture

```
 Laptop / desktop / WSL / CI agent
 ┌──────────────────────────────┐
 │ MCP client                   │
 │  http://bhgbrain:3721/mcp    │
 │  Authorization: Bearer …     │
 │ tailscaled                   │
 └──────────────┬───────────────┘
                │ WireGuard (tailnet)
                ▼
 Azure Container Apps environment (own virtual network, no ingress)
 ┌──────────────────────────────────────────────────────────────┐
 │ Container app "bhgbrain", exactly one replica                │
 │  ┌──────────────────────┐    ┌─────────────────────────────┐ │
 │  │ tailscale sidecar    │───►│ bhgbrain server  :3721      │ │
 │  │ userspace networking │    │ storage.provider=azure-sql  │ │
 │  └──────────────────────┘    └──────┬──────────────┬───────┘ │
 │   user-assigned managed identity    │              │         │
 └─────────────────────────────────────┼──────────────┼─────────┘
                    private endpoint   │              │ Entra token
                                       ▼              ▼
                          Azure SQL Database     Azure AI Foundry
                          rows + vectors +       embeddings, optional
                          full-text index        chat models
        Key Vault (2 secrets) · Container registry · Log Analytics
 Internet ──── ✗ no public address on the app or the database
```

| Piece | Choice | Reason |
|---|---|---|
| Container host | Azure Container Apps, workload-profiles environment, Consumption profile | Managed, supports [sidecar containers](https://learn.microsoft.com/azure/container-apps/containers), per-second billing, and can join a virtual network. |
| Replicas | `minReplicas = maxReplicas = 1` | Section 5.3. |
| Ingress | Disabled | Clients arrive over Tailscale, so the app needs no platform address. |
| Database | Azure SQL Database, DTU Standard tier to start (section 11) | One store for rows, vectors and full-text; always on. |
| Models | Azure AI Foundry, keyless | Removes the last stored model keys. |
| Secrets | Key Vault, referenced from Container Apps [secrets](https://learn.microsoft.com/azure/container-apps/manage-secrets) | Two secrets remain: the bearer token and the Tailscale OAuth client secret. |
| Identity | One user-assigned managed identity | Used for the registry, Key Vault, SQL and Foundry. |

---

## 4. Storage Re-Architecture

### 4.1 Interface first

A new asynchronous interface, `MemoryStore`, replaces direct use of `storage.sqlite.*` and `storage.qdrant.*`. A config key selects the backend:

```jsonc
"storage": { "provider": "sqlite-qdrant" }   // default, unchanged behaviour
"storage": { "provider": "azure-sql", "azure_sql": { "server": "...", "database": "..." } }
```

This lands as its own change, with no behaviour change, before any Azure code exists:

1. Define `MemoryStore` in terms of what callers need (write a memory, search by vector, search by text, list, archive, link, record access, state for clean-up and distillation), not in terms of what SQLite offers.
2. Wrap the existing `SqliteStore` + `QdrantStore` + `StorageManager` as the `sqlite-qdrant` implementation. Its methods return resolved promises.
3. Convert the 13 calling modules to `await` the interface. This is the largest single piece of work in the programme: about 215 call sites, plus synchronous public methods in `RetentionService` and `BackupService` that become asynchronous.
4. Replace the 101 test casts with one in-memory fake of `MemoryStore`.

Methods that only make sense for a file or for Qdrant stay off the shared interface and are reached through an optional capability object:

| Capability | `sqlite-qdrant` | `azure-sql` |
|---|---|---|
| File image export and activation (`exportDataToFile`, `activateDatabaseImage`) | yes | no |
| Vector reconciliation and drift (`reconcileVectorsFromSqlite`, `detectAndMarkVectorDrift`) | yes | no |
| Hydration from vector payloads (`bootstrapFromQdrant`, `hydrateBatch`) | yes | no |
| Logical export and import (section 4.9) | yes | yes |
| Re-embed after a model change (`reembedMismatchedVectors`) | yes | yes |

### 4.2 Schema

The Azure SQL schema keeps the same tables and meanings, with these changes.

| Today (SQLite) | Azure SQL | Note |
|---|---|---|
| Vector in Qdrant | `embedding VECTOR(1536) NULL` on `memories` | `NULL` means "embedding pending". The [vector type](https://learn.microsoft.com/sql/t-sql/data-types/vector-data-type) allows up to 1,998 `float32` dimensions, so `text-embedding-3-small` at 1,536 fits. A 3,072-dimension model would need `float16` or reduced dimensions. |
| `vector_synced`, `vector_sync_error`, `deletion_pending` | dropped | The vector is in the same row and transaction as the memory. |
| `vector_drift_state`, `bootstrap_hydration_state` | dropped | Only meaningful with two stores. |
| `tags` as JSON text, filtered with `LIKE '%"tag"%'` | `memory_tags(memory_id, tag)` child table, plus a maintained `tags_text` column for the full-text index | Indexable tag filters. |
| ISO-8601 text dates | `DATETIME2(3)` in UTC | The store converts at its boundary, so keyset cursors and API values are unchanged. |
| `INTEGER` 0/1 | `BIT` | |
| `INTEGER PRIMARY KEY AUTOINCREMENT` | `BIGINT IDENTITY` | |
| `memories.rowid` as the FTS key | `row_id BIGINT IDENTITY` with a unique index | A full-text index needs a single-column unique key. |
| `collections.embedding_model`, `dimensions` | kept | Still guards against mixing models. |

The vector column's dimension is part of its type. Changing the embedding model therefore becomes: add a second vector column, re-embed into it with `reembedMismatchedVectors`, switch reads, drop the old column.

### 4.3 Vector search

**Default: exact search.** Filters go in the `WHERE` clause, so the limit counts matching rows.

```sql
SELECT TOP (@k) m.id,
       1 - VECTOR_DISTANCE('cosine', m.embedding, @q) AS score
FROM dbo.memories AS m
WHERE m.namespace = @ns
  AND m.archived = 0
  AND m.embedding IS NOT NULL
  AND (m.decay_eligible = 0 OR m.expires_at IS NULL OR m.expires_at >= SYSUTCDATETIME())
  -- optional: collection, type, tag (EXISTS on memory_tags), created_at range
ORDER BY VECTOR_DISTANCE('cosine', m.embedding, @q);
```

`1 - distance` gives the same similarity scale Qdrant returns, so `min_score` thresholds keep their meaning. Exact search has perfect recall and needs no index; at a single team's volume it is the simpler choice. Its speed on the chosen tier is a spike item (section 13).

**Opt-in: approximate search.** Above a configurable row count, the backend can create a DiskANN index with [`CREATE VECTOR INDEX`](https://learn.microsoft.com/sql/t-sql/statements/create-vector-index-transact-sql) and query with [`VECTOR_SEARCH`](https://learn.microsoft.com/sql/t-sql/functions/vector-search-transact-sql). In Azure SQL Database this is generally available, supports inserts, updates and deletes, and applies `WHERE` predicates during the search. The index needs at least 100 rows and is maintained in the background ([`sys.dm_db_vector_indexes`](https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-objects/sys-dm-db-vector-indexes-transact-sql)).

**Mapping of today's Qdrant calls** (`src/storage/qdrant.ts`):

| Qdrant call | Azure SQL equivalent |
|---|---|
| `search` with filters, optional raw vectors | The query above; add `m.embedding` to the select list when vectors are requested (diversity reranking, inject de-duplication). |
| `search` with no collection (fan-out, `fanout` limits) | The same single query without the collection predicate. The fan-out limits do not apply. |
| `searchSimilar` (write-time de-duplication) | Same query, scoped to one collection, ids and scores only. |
| `findNeighborsById` (consolidation) | Same query with `@q` read from the row: `SELECT @q = embedding FROM dbo.memories WHERE id = @id`, excluding that id. |
| `scrollCollectionPages` with vectors (distillation) | Keyset-paged `SELECT`. |
| `upsert`, `updatePayload`, `delete`, `deleteMany` | Ordinary row writes inside the memory's transaction. |
| `ensureCollection`, `listAllCollections`, `compact`, `createSnapshot` | Not needed. |
| `healthCheck` | `SELECT 1`. |

### 4.4 Full-text search

A full-text index over `content`, `summary`, `tags_text` and a maintained `search_text` column (content, summary and tag text joined), keyed on `row_id`, created with `STOPLIST = OFF` to match FTS5, which has no stop words.

The query mirrors today's sanitizer (`sqlite.ts:1809-1829`): the same tokenizer regex runs in the app, each term becomes a quoted phrase, and terms are joined with `AND`. It runs in two parts:

1. **Which rows match.** The AND-ed expression is run through `CONTAINSTABLE` against `search_text` only. Today's `memories_fts MATCH` is table-wide: a memory with one term in its tags and another in its content matches. Running the AND-ed expression against each column separately would drop that memory, which changes what is eligible and not just the order. One joined column keeps eligibility the same.
2. **How they rank.** For the matching rows, each of `content`, `summary` and `tags_text` is queried with the terms joined by `OR`, and the three ranks are combined in the app with the current 1/2/2 weights.

Whether `CONTAINSTABLE` with a column list applies `AND` across columns or within each one is confirmed in the spike; this design does not depend on the answer.

Known differences, each to be measured rather than assumed away:

| Topic | FTS5 today | SQL Server full-text |
|---|---|---|
| Ranking | BM25 | [`CONTAINSTABLE` uses its own formula; `FREETEXTTABLE` uses Okapi BM25](https://learn.microsoft.com/sql/relational-databases/search/limit-search-results-with-rank) but matches any term and adds inflected forms. |
| Stemming | Porter, always | None unless the query uses `FORMSOF(INFLECTIONAL, …)`. |
| Column weights | One `bm25()` call with weights | No per-column weight; hence one query per column. |
| Freshness | Updated in the same transaction | The index is populated in the background after the write, so a memory can be found by vector a moment before it can be found by text. |

Only rank order matters to hybrid search, because fusion uses positions, not scores. Parity is judged by the golden set in `src/eval`: the Azure SQL backend must match the SQLite backend's retrieval metrics within an agreed margin before it is called ready. The choice between `CONTAINSTABLE` and `FREETEXTTABLE`, and whether to add inflectional forms, is made on that evidence.

The write pipeline's duplicate check (`src/pipeline/index.ts`) uses the checksum and the vector first; its full-text use must tolerate the freshness gap.

### 4.5 Hybrid search

Unchanged in design. `SearchService.hybridSearch` (`src/search/index.ts`) asks the store for two ranked lists and passes them to `fuseRankedResults`. On Azure SQL both lists come from one database, and can be sent as one batch. The composite score, diversity reranking, query expansion and the optional LLM rerank are untouched.

This is why Azure AI Search is a non-goal: it would reintroduce a second store and the synchronisation problem this design removes.

### 4.6 Transactions and concurrency

One memory write is one transaction: the row, its embedding, its tags, its revision and its audit entry. The ordered-write and two-phase-delete code in `StorageManager` has no counterpart on this backend.

SQLite gave the code a single connection where statements could not interleave. Azure SQL does not, so these read-then-write sequences need explicit protection (a lock hint, or a unique constraint with retry):

- `insertNextRevision` (reads `MAX(revision)`, then inserts);
- `addMemoryLink`, `removeMemoryLink`, `setCategory`, `deleteCategory`;
- `upsertMemoryFromPayload` (checks for the row, then inserts);
- the single-row state tables updated with `ON CONFLICT`.

T-SQL translation points, all mechanical:

| SQLite | T-SQL |
|---|---|
| `INSERT OR IGNORE`, `ON CONFLICT … DO UPDATE` | `MERGE`, or update-then-insert under a lock |
| `LIMIT ?` | `TOP (@n)` or `OFFSET … FETCH` |
| Integer parameter used as a boolean (`CASE WHEN ? THEN`) | Explicit comparison |
| `INDEXED BY` | Removed |
| `SAVEPOINT` / `RELEASE` | `SAVE TRANSACTION` |
| Positional `?` parameters | Named parameters |
| Long `IN (…)` lists (`deleteMemoriesInCollection`, `recordAccessBatch`) | A JSON array parameter read with `OPENJSON`; SQL Server allows 2,100 parameters per request |
| `result.changes` | `@@ROWCOUNT` |

### 4.7 Schema migrations

SQLite's "ensure the columns exist at every start" approach is replaced, on this backend, by numbered migration scripts and a version table. Migrations run at start-up under an application lock (`sp_getapplock`), so two replicas starting together cannot both apply them.

The runtime identity needs schema rights to do this. The stricter alternative, running migrations from the deployment pipeline under a separate identity so the server holds only read and write rights, is left to the backend proposal.

### 4.8 Driver and connection

- The `mssql` package (on `tedious`), authenticating with the managed identity as described in [passwordless connections for Node.js](https://learn.microsoft.com/azure/azure-sql/database/azure-sql-passwordless-migration-nodejs).
- A small pool. Standard S0 allows 60 concurrent workers ([DTU limits](https://learn.microsoft.com/azure/azure-sql/database/resource-limits-dtu-single-databases)).
- Transient errors retried through the existing breaker in `src/resilience`, named `azure-sql` in health output.
- How vector parameters travel through `tedious` (native type, or a JSON string cast to `VECTOR`) is a spike item.

### 4.9 Logical export and import

A backend-neutral export: memories with their vectors, tags, links, revisions, archive rows, categories and collection records, as a stream of JSON lines with a header carrying the embedding model and dimensions.

It has three uses and is built once:

1. moving the live data from the VM to Azure SQL without paying to re-embed (section 10);
2. a portable copy an operator can take from Azure SQL, and a way back to self-hosting;
3. the content of `backup create` on the Azure SQL backend.

### 4.10 Backup, restore and repair on Azure SQL

| Tool action | Behaviour on `azure-sql` |
|---|---|
| `backup create` | Produces a logical export. Where it is written (the response, or a Blob Storage container reached with the managed identity) is decided in the proposal. |
| `backup list` | Lists logical exports. |
| `backup restore` | Imports a logical export into an empty database. Rolling the live database back in time is an operator action using Azure SQL point-in-time restore, and the tool says so. |
| `repair` with `mode: "from-qdrant"` | Reports that there is no second store to recover from. |
| `repair` with `mode: "re-embed"` | Works as today: re-embeds memories whose embedding stamp differs from the active model (`reembedMismatchedVectors`), which is the documented recovery path when the mismatch guard refuses writes. It also fills rows whose embedding is still `NULL`. |

Azure SQL takes automated backups and supports point-in-time restore; retention depends on the tier and is set at deployment. The `.bhgb` format and file-swap restore remain exactly as they are for `sqlite-qdrant`.

Because behaviour differs by backend, the tool reference in `README.md` and its four translations is updated in the same change.

---

## 5. Container and Runtime

### 5.1 No persistent volume

Nothing the server needs survives only on local disk:

| Today in `/data` | Azure-native |
|---|---|
| `brain.db` | Azure SQL |
| `backups/` | Logical exports, point-in-time restore |
| `bhgbrain-token` | `BHGBRAIN_TOKEN` from Key Vault; `docker-entrypoint.sh` already honours it |
| `config.json` | Mounted read-only (section 5.2) |
| `.restore.lock` | Database lock (section 5.4) |

`BHGBRAIN_DEVICE_ID` is set explicitly, as the VM compose file already does, because a replica's hostname changes on every restart.

### 5.2 Configuration

The server is started with `--config=/config/config.json`, and that file is supplied as a mounted secret volume. This works with today's loader and needs no new environment variables. It depends on the fix in section 2.3 only in that the write path must stop producing a second, unread file when the data directory is not writable or not persistent.

Adding environment overrides for the embedding provider settings and `llm.base_url` is a reasonable follow-up, not a requirement.

### 5.3 One replica

`minReplicas` and `maxReplicas` are both 1. A second replica would give each client a different session map (an unknown session id returns 404), a different rate-limit bucket, and a second set of schedulers. Making those shared is out of scope.

With ingress disabled, the app must have a minimum of one replica or it [has no way to start again](https://learn.microsoft.com/azure/container-apps/scale-app).

### 5.4 Leases for background work

Container Apps starts a new revision's replica [before stopping the old one](https://learn.microsoft.com/azure/container-apps/revisions), so two processes overlap briefly during every deployment. Each would arm its own clean-up and distillation timers.

The in-memory lifecycle lock (`sqlite.ts:3039-3067`) and the `.restore.lock` file are replaced, behind the store interface, by a lock held in the database (`sp_getapplock`, session-scoped). Clean-up, distillation, import and migrations each take it. The `sqlite-qdrant` backend keeps its current implementation.

### 5.5 Probes and binding

- Liveness: `/health/live` (no I/O).
- Readiness: `/health/ready`, which on this backend checks SQL only.
- Start-up: a probe with enough allowance for migrations.

Platform probes are sent from outside the container, so the server cannot bind to loopback only; it listens on all interfaces, as the image already does (`BHGBRAIN_HTTP_HOST=0.0.0.0`). With ingress disabled the port has no platform address. Whether anything else in the environment can reach it is confirmed in the spike. The bearer token remains required.

### 5.6 Degradation

The current start-up shape is kept: failure to open the store is fatal; a missing or unreachable model provider only degrades. SQL unreachable fails readiness. Foundry unreachable degrades hybrid search to full-text, and new memories are stored with a `NULL` embedding and re-embedded later.

### 5.7 Rate limiting

Every request reaches the server from the sidecar, so all clients share one rate-limit bucket, as they do today behind `tailscale serve` on the VM. `security.rate_limit_rpm` is sized for the whole team and `trust_proxy` stays `false`.

---

## 6. Networking and Tailscale

### 6.1 Tailscale as a sidecar

Container Apps does not allow [privileged containers](https://learn.microsoft.com/azure/container-apps/containers#limitations) and offers no TUN device, so Tailscale runs in [userspace networking mode](https://tailscale.com/docs/concepts/userspace-networking). Containers in one replica share a network namespace, so the sidecar reaches the server on `127.0.0.1:3721`.

| Setting | Value |
|---|---|
| Image | `tailscale/tailscale`, pinned by digest |
| `TS_USERSPACE` | `true` |
| `TS_AUTHKEY` | An OAuth client secret from Key Vault, with `--advertise-tags=tag:bhgbrain` ([container parameters](https://tailscale.com/docs/features/containers/docker/docker-params)) |
| `TS_HOSTNAME` | `bhgbrain` |
| Serve | TCP 3721 forwarded to `127.0.0.1:3721` |
| `TS_STATE_DIR` | A mounted Azure Files share (section 6.2) |

The tailnet policy in the VM guide (`tag:bhgbrain`, port 3721 open to `group:bhgbrain-users`) applies unchanged, without the SSH grant. Clients keep `http://bhgbrain:3721/mcp` and the same token. `tailscale funnel` is never used.

Tailscale documents userspace mode for outbound use on Azure App Service. No official example was found of serving inbound traffic this way on Container Apps, so it is the first spike item.

### 6.2 Node identity

The name `bhgbrain` must survive restarts, or every client breaks.

**Baseline:** keep Tailscale's state on a small Azure Files share ([storage mounts](https://learn.microsoft.com/azure/container-apps/storage-mounts)). The node keeps its key and name across restarts. Because a rollout overlaps two replicas, and two daemons must not share one state directory, deployments deactivate the running revision before activating the new one. That costs a short interruption, comparable to today's `docker compose up -d --build`. The share's access key is held by the environment, which is one more stored credential.

**Alternative to evaluate in the spike:** ephemeral nodes with no stored state behind a Tailscale Service, which gives a stable name independent of the node. This removes the share and allows overlapping rollouts, if the feature is available on the tailnet's plan.

### 6.3 Outbound, stated plainly

The operator manages nothing: no public IP resource, no NAT gateway, no inbound rule, and no public address on the app or the database. The container still makes outbound connections:

| Destination | Why | Path |
|---|---|---|
| Tailscale coordination and relay servers | Join the tailnet; relay when no direct path exists | Internet, TCP 443; UDP 3478 and 41641 for direct paths ([firewall ports](https://tailscale.com/docs/reference/faq/firewall-ports)) |
| Azure SQL | Data | Private endpoint |
| Azure AI Foundry | Embeddings, chat | Public endpoint, Entra token |
| Key Vault, container registry, Entra ID | Secrets, image pull, tokens | Public endpoints, managed identity |

The VM has a public IP that helps Tailscale form direct connections. The container does not, so more client connections may go through Tailscale's relays. That adds latency, not exposure, and is measured in the spike.

### 6.4 Private endpoint for SQL

Azure SQL is reached through a [private endpoint](https://learn.microsoft.com/azure/azure-sql/database/private-endpoint-overview) with **Deny public network access** set. The database then has no public address.

A private endpoint lives in a virtual network, so the Container Apps environment is created inside one: a workload-profiles environment with a dedicated subnet of at least `/27` ([networking](https://learn.microsoft.com/azure/container-apps/networking)), plus the private DNS zone `privatelink.database.windows.net`.

Two consequences:

- When an environment is placed in the operator's own network, Azure creates a standard load balancer and a static outbound public IP in a resource group it manages, and [bills them to the subscription](https://learn.microsoft.com/azure/container-apps/custom-virtual-networks#managed-resources). The operator configures neither.
- The network type [cannot be changed](https://learn.microsoft.com/azure/container-apps/networking) after the environment is created.

Where the cost sits, and the two cheaper variants:

| Variant | What it removes | Saving (recalled list prices) | What is given up |
|---|---|---|---|
| **Private endpoint (chosen)** | Nothing | None | Nothing. The database has no public address. |
| Service endpoint and a SQL virtual network rule | The private endpoint and its DNS zone | About $8 a month | The database keeps a public address. Its firewall admits only the container subnet, and traffic stays on Microsoft's network. [Service endpoints cost nothing](https://learn.microsoft.com/azure/virtual-network/virtual-network-service-endpoints-overview#pricing-and-limits), and a [virtual network rule](https://learn.microsoft.com/azure/azure-sql/database/vnet-service-endpoint-rule-overview) is the SQL side of it. Whether a subnet delegated to Container Apps accepts a `Microsoft.Sql` service endpoint is not confirmed. |
| Public address, Entra-only sign-in, no virtual network | The virtual network, load balancer, outbound IP and endpoint | About $25 to $30 a month | The sign-in endpoint is reachable from Azure addresses. The container's outbound address is not fixed on the Consumption plan, so a narrow firewall rule is not possible. |

Most of the networking cost is the load balancer and outbound IP, which come with any virtual-network environment, not with the private endpoint itself. Only the third variant removes them, and the network type cannot be changed afterwards.

Key Vault and Foundry stay on public endpoints with Entra-only access and key authentication disabled. Private endpoints for them can be added later in the same network.

---

## 7. Identity and Secrets

### 7.1 Managed identity

One user-assigned managed identity on the container app.

| Target | Grant |
|---|---|
| Container registry | `AcrPull` |
| Key Vault | Key Vault Secrets User |
| Azure AI Foundry | Cognitive Services OpenAI User ([managed identity for Azure OpenAI](https://learn.microsoft.com/azure/foundry-classic/openai/how-to/managed-identity)) |
| Azure SQL | A contained user created `FROM EXTERNAL PROVIDER`, with read and write roles (and schema rights if migrations run in-process) |

Azure SQL is configured for Entra-only authentication. No SQL login or password exists.

### 7.2 Keyless model calls

This is new code. Today every model call uses a static key.

- Add `@azure/identity` and a small token provider that caches and refreshes a token for the managed identity.
- `executeLlmRequest` (`src/llm/client.ts`) is the single place every model call passes through. It gains an optional token provider in place of a fixed key.
- `AzureFoundryEmbeddingProvider` (`src/embedding/azure-foundry.ts:120`) sends an `api-key` header. It gains a mode that sends `Authorization: Bearer <token>` instead. `embedding.azure.auth: "api-key" | "entra"`, default `api-key`, so existing installs are unaffected.
- The chat features (extraction, summarization, rerank, query expansion, entailment, distillation; all off by default) already send a bearer header to `llm.base_url`. Pointing `llm.base_url` at `https://<resource>.openai.azure.com/openai/v1` with the token provider makes them work against Foundry. The `model` value must equal the deployment name.
- `AzureFoundrySpec.md` listed Entra ID as out of scope. This supersedes that for the `entra` mode only.

Microsoft's pages disagree on the token scope: the [keyless guide](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/configure-entra-id) says `https://ai.azure.com/.default`, the [embeddings REST reference](https://learn.microsoft.com/rest/api/microsoft-foundry/azureopenai/embeddings) says `https://cognitiveservices.azure.com/.default`. The spike confirms which one the resource accepts, and the scope is configurable.

### 7.3 Provisioning

`scripts/azure/Deploy-AzureFoundry.ps1` creates a key-authenticated resource with an embedding deployment only. For this design it also needs to assign the role in 7.1, optionally create a chat deployment, and allow key authentication to be switched off.

### 7.4 Secrets that remain

| Secret | Held in | Reaches the container as |
|---|---|---|
| Bearer token | Key Vault | `BHGBRAIN_TOKEN` |
| Tailscale OAuth client secret | Key Vault | `TS_AUTHKEY` on the sidecar |
| Azure Files access key (baseline in 6.2 only) | The environment's storage definition | A volume mount |

`OPENAI_API_KEY`, `AZURE_FOUNDRY_API_KEY`, the extraction and rerank keys, the VM SSH key and any Qdrant key are not used in this deployment.

---

## 8. Observability

- The server already logs JSON to stdout; Container Apps sends both containers' logs to Log Analytics.
- `/metrics` and `/health` are unchanged and remain behind the bearer token.
- Optional: export traces and metrics through the Container Apps managed OpenTelemetry agent to Application Insights.
- Alerts to define at deployment: replica restarts, failed readiness, database DTU near its limit, Foundry throttling, sidecar disconnected from the tailnet.

---

## 9. Deployment

| Item | Design |
|---|---|
| Infrastructure | Bicep under `deploy/azure-native/`: virtual network and subnet, environment, container app with both containers, managed identity and role assignments, SQL server and database, private endpoint and DNS zone, Key Vault, Log Analytics, optional storage account. |
| Image | Built by GitHub Actions and pushed to a registry, signed in to Azure with a federated credential (no stored cloud secret). Deployed by digest, never by a moving tag. |
| Release | Deactivate the running revision, activate the new one (section 6.2). |
| Rollback | Reactivate the previous revision. Schema migrations must therefore stay backward compatible for one release. |
| Guide | `docs/deploy-azure-container-apps.md`, beside the VM guide and linked from each README's Docker section. |

The Dockerfile needs no structural change. `VOLUME /data` remains for the other backend.

---

## 10. Data Migration and Cutover

1. Build the Azure-native deployment empty and prove it with a second tailnet name (for example `bhgbrain-next`).
2. On the VM, take a logical export. It reads rows from SQLite and vectors from Qdrant, so nothing is re-embedded. Rows with no vector are exported as embedding-pending.
3. Import into Azure SQL. Compare memory counts per namespace and collection, and checksums, against the source.
4. Run the golden set (`npm run eval`) against both and compare.
5. Cutover: stop the VM's server, take a final export and import it, remove the VM's node from the tailnet, and rename the container's node to `bhgbrain`. Clients reconnect without any change.
6. Keep the VM deallocated, not deleted, for an agreed period. Rolling back is: start it and swap the tailnet name back. Memories written to Azure SQL in between would need a reverse export and import.

The embedding provider, model and dimensions must be the same on both sides. If the VM uses OpenAI embeddings and Azure uses Foundry, they are compatible only if the model and dimensions match.

---

## 11. Cost Model

List prices in US dollars, recalled rather than looked up. Confirm in the Azure pricing calculator before relying on them.

| Item | VM today | Azure-native |
|---|---|---|
| Compute | `Standard_B2ms`, about $60 | One always-on replica, 0.5 vCPU and 1 GiB across both containers, about $30 after the [monthly free grant](https://learn.microsoft.com/azure/container-apps/billing) |
| Data | 64 GiB disk, about $5 | Azure SQL Standard S0, about $15 |
| Network | Public IP, about $4 | Managed load balancer, outbound IP and private endpoint, about $25 to $30 |
| Other | Key Vault, negligible | Key Vault, registry (about $5, or none on a free registry), logs, optional file share |
| **Total per month** | **about $70** | **about $80** |

Notes:

- The reduced "idle" rate on Container Apps applies only when a replica receives under 1,000 bytes per second and uses under 0.01 vCPU. The Tailscale sidecar's traffic makes that unlikely, so the estimate uses the active rate.
- Serverless Azure SQL with auto-pause was rejected: the first call after a pause waits for the database to resume, and any open connection or scheduled job [keeps it awake](https://learn.microsoft.com/azure/azure-sql/database/serverless-tier-auto-pause-resume) and billing.
- Basic, S0 and S1 are [HDD-backed and provide less than one vCore](https://learn.microsoft.com/azure/azure-sql/database/service-tiers-dtu). If the spike shows exact vector search is too slow on S0, the next steps are S2 or S3, which change this table.
- Section 6.4 lists two cheaper network variants, saving about $8 or about $25 to $30 a month.
- Cost is roughly neutral. The case for this design is operational (section 12).

---

## 12. What Is Gained and What Is Lost

**Gained**

- No operating system, Docker engine or Qdrant to patch or upgrade.
- One store and one transaction per write. On this backend the synchronisation, drift and reconciliation code is not used, and neither is the per-collection fan-out.
- Point-in-time restore of the whole store, vectors included. Today's backups hold no vectors.
- No stored model keys, database passwords or SSH keys.
- The database has no public address; the app has none either.
- Filters apply inside both search legs in one engine.
- Deployments are a revision change with one-step rollback.

**Lost or made harder**

- A large refactor first: every storage call becomes asynchronous (section 4.1).
- Two backends to test and document from then on.
- Full-text ranking will differ and must be tuned against the golden set.
- No shell on the server. Diagnosis is through logs, `/health` and the platform console.
- A dependency on an unproven combination: Tailscale serving inbound from a userspace sidecar on Container Apps.
- More tailnet traffic may be relayed.

---

## 13. Risks and Spike List

A short throwaway spike precedes the proposals. Each item has a pass condition.

| # | Question | Pass condition |
|---|---|---|
| 1 | Does a userspace Tailscale sidecar on Container Apps accept inbound tailnet connections and forward them to the app? | An MCP client on another tailnet device completes a session against a test container. |
| 2 | How much latency does relaying add? | Measured recall round-trip from two client networks is acceptable to the team. |
| 3 | Does a virtual-network environment have outbound internet with no NAT gateway? New subnets are [private by default](https://learn.microsoft.com/azure/virtual-network/ip-services/default-outbound-access). | The sidecar joins the tailnet and the app reaches Foundry with only the platform-managed outbound IP. If not, a NAT gateway is required and section 1.1's "nothing to manage" needs revisiting. |
| 4 | Do the vector type, `VECTOR_DISTANCE` and full-text work on the DTU Standard tier, and how fast is exact search at current volume? | Hybrid recall on a copy of the live data meets a target latency on S0, or the tier that does is identified. |
| 5 | How do vectors pass through `mssql`/`tedious`? | Insert and query of a 1,536-dimension vector with parameters, no string concatenation. |
| 6 | Which full-text query form gets closest to FTS5 on the golden set, and does a memory with query terms spread across columns still match? | A chosen form, a measured gap, and a passing cross-column test. |
| 7 | Which Foundry token scope is accepted, and do chat completions work with a managed-identity token on the `/openai/v1` endpoint? | One embedding call and one chat call succeed keyless. |
| 8 | Can the app port be reached from elsewhere in the environment with ingress disabled? | Documented answer; the token is required either way. |
| 9 | Stored Tailscale state with stop-then-start deploys, or ephemeral nodes behind a Tailscale Service? | One chosen, with the name `bhgbrain` stable across three deployments. |

**Spike question 7 answer (recorded 2026-12, basis for `add-entra-auth-for-foundry`):**
`https://cognitiveservices.azure.com/.default` is the scope the
`<resource>.openai.azure.com/openai/v1` endpoint accepts for both embeddings
and chat completions called with a managed-identity token. The
`https://ai.azure.com/.default` scope named by the keyless guide is for
project-scoped Foundry inference endpoints (`*.services.ai.azure.com`), not
the per-resource endpoint BHGBrain builds. One embedding call and one chat
call succeed keyless with that scope. BHGBrain therefore defaults `entra.scope`
to `https://cognitiveservices.azure.com/.default` (configurable).

Standing risks outside the spike:

- **Divergence between backends.** Mitigated by one shared contract test suite that both implementations must pass.
- **Rollback after cutover.** Data written after cutover does not flow back to the VM automatically (section 10).
- **Preview drift.** Vector indexes are generally available in Azure SQL Database but still changing; the default here is exact search, which does not depend on them.

---

## 14. Roadmap to Proposals

Suggested OpenSpec changes, in build order. Each gets a Linear issue in the `bhgbrain` project when it is proposed.

| # | Change id | Content |
|---|---|---|
| 0 | `spike-azure-native-feasibility` | Section 13. Throwaway; produces answers, not code to keep. |
| 1 | `fix-container-config-path` | Section 2.3. Small; also corrects the VM guide. |
| 2 | `introduce-async-storage-interface` | Section 4.1. No behaviour change. The largest change. |
| 3 | `add-backend-neutral-export-import` | Section 4.9, on the existing backend first. |
| 4 | `add-azure-sql-storage-backend` | Sections 4.2 to 4.8 and 4.10; contract tests; golden-set parity. |
| 5 | `add-entra-auth-for-foundry` | Section 7.2 and 7.3. Independent of the storage work. |
| 6 | `make-runtime-stateless-and-leased` | Sections 5.1 to 5.6. |
| 7 | `add-azure-container-apps-deployment` | Sections 6, 8 and 9; Bicep; the new guide. |
| 8 | `migrate-live-server-to-azure-native` | Section 10. An operational change with a checklist. |

Changes 1 and 5 can proceed at any time. Change 2 must wait for the work now in flight.

### 14.1 Relationship to open changes

Ten changes are open under `openspec/changes/`. Nine have every task ticked and one, `fix-streaming-session-idle-eviction`, is at 18 of 22 with live checks on the VM remaining. They touch `src/storage/`, `src/transport/` and `src/health/`, the same files the interface refactor rewrites, and builds in this repository are sequential. They should be completed and archived before change 2 starts.

Three of them, `harden-dual-store-mutations`, `bound-qdrant-http-runtime` and `make-backup-restore-transactional`, harden behaviour that exists only with two stores. They remain valid for the `sqlite-qdrant` backend and have no equivalent on Azure SQL.

---

## 15. Open Questions for Review

1. Where should `backup create` write a logical export on Azure SQL: return it to the caller, or to a Blob Storage container?
2. Should migrations run in the server at start-up, or in the deployment pipeline under a separate identity?
3. Which container registry: Azure Container Registry, or the GitHub registry the repository could already use?
4. How long is the VM kept after cutover?
5. Are the chat features (extraction, rerank and the rest) wanted on the Azure-native deployment at launch, or embeddings only?
