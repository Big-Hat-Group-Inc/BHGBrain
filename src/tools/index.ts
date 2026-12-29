import type { BrainConfig } from '../config/index.js';
import type { StorageManager } from '../storage/index.js';
import type { EmbeddingProvider } from '../embedding/index.js';
import type { WritePipeline } from '../pipeline/index.js';
import type { SearchService } from '../search/index.js';
import type { BackupService } from '../backup/index.js';
import type { HealthService } from '../health/index.js';
import type { MetricsCollector } from '../health/metrics.js';
import type pino from 'pino';
import {
  RememberInputSchema, RecallInputSchema, ForgetInputSchema,
  SearchInputSchema, TagInputSchema, CollectionsInputSchema,
  CollectionsListInputSchema, CategoryInputSchema, CategoryGetInputSchema,
  BackupInputSchema, RepairInputSchema,
  RevisionsInputSchema, RevisionsListInputSchema,
  ReviewInputSchema, ReviewListInputSchema, ConsolidateInputSchema,
  RelateInputSchema, RelateListInputSchema, FeedbackInputSchema,
  type RepairInput, type ConsolidateInput, type ReviewListInput, type RelateListInput,
} from '../domain/schemas.js';
import type {
  WriteResult, SearchResult, MemoryRecord, MemoryRevisionRecord, RecallFilter, RetentionTier,
} from '../domain/types.js';
import {
  BrainError, invalidInput, notFound, conflict, classifyResidualLockError, classifyPermanentDependencyError,
} from '../errors/index.js';
import { MemoryLifecycleService } from '../domain/lifecycle.js';
import { assembleWithinCharBudget } from '../domain/response-budget.js';
import { buildRestoredMemoryFromArchive } from '../domain/archive-restore.js';
import { handleImport } from './import.js';
import { handleBootstrap } from './bootstrap.js';
import { computeRecallFetchLimit } from './recall-pool.js';
import { MCP_TOOL_NAMES } from './schemas.js';
import { toLogError, withStableFields } from '../health/logger.js';
import { ZodError } from 'zod';

// strengthen-operational-observability task 2.1: the one bounded label a
// tool-call metric may use in place of an unrecognized/unvalidated tool
// name — a REST caller probing arbitrary `/tool/:name` paths must never be
// able to allocate its own permanent metric series, however many distinct
// bogus names it tries. `dispatch`'s own `default:` branch still reports
// the real (unbounded) name in the thrown `INVALID_INPUT` message and in
// structured logs, where cardinality is not a concern — only the metrics
// registry is bounded this way.
const UNKNOWN_TOOL_METRIC_LABEL = 'invalid_tool';

// fix-vector-sync-flag-and-collection-cleanup (BIG-929) design decision 3:
// the `repair --reconcile` passes run bounded exactly like restore's
// background reconciliation (BackupService.BACKGROUND_RECONCILE_*), so an
// MCP/REST call cannot run without a limit while a large missing set or a
// slow embedding provider is processed. The verification pass shares this
// single budget with the rebuild pass (BIG-1543): it only reads stamps, but
// against a slow-yet-responsive Qdrant it could otherwise scan an unbounded
// backlog before the rebuild's limits ever applied. It may use at most half
// of it (BIG-1544): without that reserve, verification could consume the
// whole budget and hand the rebuild pass `timeoutMs: 0`, which rebuilds
// nothing — genuinely missing vectors would keep their unsynced flag, and
// every `repair --reconcile` call would repeat the same verification work
// indefinitely instead of ever rebuilding.
const RECONCILE_REBUILD_TIMEOUT_MS = 60_000;
const RECONCILE_REBUILD_MAX_BATCHES = 500;
const RECONCILE_VERIFY_TIMEOUT_MS = RECONCILE_REBUILD_TIMEOUT_MS / 2;
const RECONCILE_VERIFY_MAX_BATCHES = RECONCILE_REBUILD_MAX_BATCHES / 2;

// Fixed slack reserved out of `defaults.max_response_chars` for a result
// object's own envelope — the `results`/`truncated`/`degraded` keys, array
// brackets, and surrounding braces — so the *whole* returned object stays
// within budget, not just its `results` array in isolation. Comfortably
// covers the handful of short scalar fields these tools wrap `results` in.
const RESPONSE_BUDGET_RESERVED_CHARS = 200;

export interface ToolContext {
  config: BrainConfig;
  storage: StorageManager;
  embedding: EmbeddingProvider;
  pipeline: WritePipeline;
  search: SearchService;
  backup: BackupService;
  health: HealthService;
  metrics: MetricsCollector;
  logger: pino.Logger;
  // Fires after a successful collection create/delete or category set/delete
  // so a connected MCP client can be told `collection://list` /
  // `category://list` changed (task 5.1). Wired only by the stdio transport
  // to `server.sendResourceListChanged()` (fire-and-forget, errors logged at
  // debug); left `undefined` on the REST path, where it is a no-op.
  notifyResourceListChanged?: () => void;
}

// Mutable out-param populated by tool handlers as soon as they resolve the
// namespace a call operates on, so `handleTool`'s request/error logs can
// include it even though namespace resolution happens deep inside
// tool-specific handlers (see `add-operations-security-reliability` audit
// follow-up 2026-06-05, task 4.5). Left empty for tools with no single
// applicable namespace (e.g. `repair`, which spans all namespaces).
export interface ToolLogContext {
  namespace?: string;
  /** Units of work committed so far (chunks/pages/candidates), updated by long-running loops for `tool_cancelled`. */
  completedUnits?: number;
}

export interface ToolCallOptions {
  // Set by transport code, never from tool input. Absent means 'mcp' (the
  // restricted case: operator actions are withheld unless explicitly enabled).
  caller?: 'mcp' | 'rest' | 'cli';
  signal?: AbortSignal;
  onProgress?: (p: { completed: number; total?: number; message?: string }) => void;
}

function parseInput<T>(schema: { parse: (d: unknown) => T }, data: unknown): T {
  try {
    return schema.parse(data);
  } catch (err) {
    if (err instanceof ZodError) {
      const messages = err.issues.map(e => `${e.path.join('.')}: ${e.message}`).join('; ');
      throw invalidInput(messages);
    }
    throw err;
  }
}

export async function handleTool(
  ctx: ToolContext,
  toolName: string,
  args: unknown = {}, // MCP `arguments` and the REST body are optional; omitted means "use the schema defaults"
  clientId = 'unknown',
  // strengthen-operational-observability task 1.5: a request-scoped
  // child logger (carrying `request_id` and the trusted client identity —
  // see transport/middleware.ts's `createRequestContextMiddleware`
  // and transport/mcp-http.ts/mcp-server.ts's per-request/per-call child
  // loggers) so this call's `tool_call`/`tool_error` events correlate back
  // to the exact request that produced them, even when several concurrent
  // callers are in flight. Falls back to the process-wide `ctx.logger` for
  // any caller that has not been threaded through yet (the CLI's one-shot
  // invocations, and any test double).
  requestLogger?: pino.Logger,
  options?: ToolCallOptions,
): Promise<unknown> {
  const start = Date.now();
  const logger = requestLogger ?? ctx.logger;
  const caller = options?.caller ?? 'mcp';
  const logCtx: ToolLogContext = {};
  // Hoisted so the `finally` block below can record the tool-handler latency
  // histogram exactly once, on every path (success, BrainError, and
  // unexpected error) — see `record-tool-latency-on-all-paths`. Logging stays
  // in the try/catch branches, each computing `duration` once per branch.
  let duration = 0;
  let status: 'ok' | 'error' | 'cancelled' = 'ok';
  // strengthen-operational-observability task 2.1: bounded label — see
  // `UNKNOWN_TOOL_METRIC_LABEL`'s doc comment above.
  const metricTool = MCP_TOOL_NAMES.has(toolName) ? toolName : UNKNOWN_TOOL_METRIC_LABEL;

  try {
    const result = await dispatch(ctx, toolName, args, clientId, logCtx, caller, options);
    duration = Date.now() - start;
    logger.info({
      event: 'tool_call', tool: toolName, duration_ms: duration, client_id: clientId,
      namespace: logCtx.namespace ?? null,
    });
    return result;
  } catch (rawErr) {
    duration = Date.now() - start;
    // adopt-mcp-sdk-v2 task 5.7: a long-running call stopped at a safe point
    // because its client disconnected or cancelled. Work already committed
    // stays committed; log how far it got rather than reporting an error.
    if (options?.signal?.aborted) {
      status = 'cancelled';
      const unitsCompleted = logCtx.completedUnits ?? 0;
      logger.info({
        event: 'tool_cancelled', tool: toolName, duration_ms: duration, units_completed: unitsCompleted,
        client_id: clientId, namespace: logCtx.namespace ?? null,
      });
      return {
        error: {
          code: 'CONFLICT',
          message: `Tool call cancelled after ${unitsCompleted} units completed`,
          retryable: true,
        },
      };
    }
    status = 'error';
    // A mutation that raced an active restore (this process's own lifecycle
    // guard, or SqliteStore.assertMutableAllowed's cross-process restore-lock
    // check — see make-backup-restore-transactional task 2.2/2.5) surfaces as
    // a plain Error naming the real lock holder, not a BrainError. Classify
    // it here, at the one place every tool call funnels through, so the
    // client sees a retryable CONFLICT (and a real reason) instead of a
    // generic INTERNAL error masking what actually happened.
    const lifecycleClassified = (!(rawErr instanceof BrainError) && /Storage lifecycle operation.*in progress/.test((rawErr as Error).message))
      ? new BrainError('CONFLICT', (rawErr as Error).message, true)
      : rawErr;
    // harden-dual-store-mutations task 2.5: a residual SQLite lock error —
    // raw (a call site that never wrapped it) or already flattened into a
    // non-CONFLICT BrainError's message by an intermediate `internal(...)`
    // catch — is reclassified the same way as the lifecycle-lock case above,
    // so every REST/MCP caller sees a retryable CONFLICT rather than a
    // generic non-retryable INTERNAL error for what is, in fact, ordinary
    // transient write contention. See errors/index.ts's
    // `classifyResidualLockError`.
    // fix-non-default-collection-writes: a raw upstream 4xx (e.g. a Qdrant
    // `ApiError`) is permanent — surface it as non-retryable rather than the
    // generic retryable INTERNAL fallback below. See errors/index.ts's
    // `classifyPermanentDependencyError`.
    const err = classifyPermanentDependencyError(classifyResidualLockError(lifecycleClassified));
    if (err instanceof BrainError) {
      // strengthen-operational-observability task 1.2: the exception is
      // logged under the standardized `err` field (pino's serializer picks
      // up BrainError's own `code`/`retryable` properties automatically —
      // see health/logger.ts) rather than flattened to a bare `error_code`
      // string, so the message/stack/cause survive into the log line too.
      logger.warn({
        event: 'tool_error', tool: toolName, err, duration_ms: duration, client_id: clientId,
        namespace: logCtx.namespace ?? null,
      });
      return err.toEnvelope();
    }
    logger.error({
      event: 'tool_error', tool: toolName, err: toLogError(err), duration_ms: duration, client_id: clientId,
      namespace: logCtx.namespace ?? null,
    });
    return { error: { code: 'INTERNAL', message: 'An unexpected error occurred', retryable: true } };
  } finally {
    // Per-tool identification via a `tool` label (design decision 2), plus an
    // `ok`/`error` status label so the success/failure split is preserved
    // without excluding failures from the latency histogram itself.
    ctx.metrics.recordHistogram('bhgbrain_tool_handler_ms', duration, { tool: metricTool, status });
    // strengthen-operational-observability task 2.3: a true monotonic
    // cumulative counter — distinct from the rolling latency histogram's
    // bounded sample window — so an operator can derive a tool's error rate
    // (error count / total count) from `bhgbrain_tool_calls_total` and have
    // it stay meaningful indefinitely, not just across the most recent 1,000
    // calls the histogram's buffer retains.
    ctx.metrics.incCounter('bhgbrain_tool_calls_total', 1, { tool: metricTool, status });
  }
}

async function dispatch(
  ctx: ToolContext,
  toolName: string,
  args: unknown,
  clientId: string,
  logCtx: ToolLogContext,
  caller: NonNullable<ToolCallOptions['caller']>,
  options?: ToolCallOptions,
): Promise<unknown> {
  if (caller !== 'cli' && !ctx.config?.security?.expose_admin_tools) {
    if (toolName === 'repair') {
      throw invalidInput(
        'repair is an operator action on this server and is not exposed over MCP or REST. ' +
        'Run it from the command line (bhgbrain repair), or set security.expose_admin_tools: true to enable it.',
      );
    }
    if (toolName === 'backup' && (args as { action?: unknown } | null)?.action === 'restore') {
      throw invalidInput(
        'backup restore is an operator action on this server and is not exposed over MCP or REST. ' +
        'Run it from the command line (bhgbrain backup restore <path>), or set security.expose_admin_tools: true to enable it.',
      );
    }
  }

  switch (toolName) {
    case 'remember': return handleRemember(ctx, args, clientId, logCtx);
    case 'recall': return handleRecall(ctx, args, logCtx);
    case 'forget': return handleForget(ctx, args, clientId, logCtx);
    case 'search': return handleSearch(ctx, args, logCtx);
    case 'tag': return handleTag(ctx, args, logCtx);
    case 'collections': return handleCollections(ctx, args, logCtx);
    case 'collections_list': return handleCollectionsList(ctx, args, logCtx);
    case 'category': return handleCategory(ctx, args);
    case 'category_get': return handleCategoryGet(ctx, args);
    case 'backup': return handleBackup(ctx, args, caller, options);
    case 'bootstrap': return handleBootstrap(ctx, args, logCtx);
    case 'import': return handleImport(ctx, args, logCtx, options);
    case 'revisions': return handleRevisions(ctx, args, clientId, logCtx);
    case 'revisions_list': return handleRevisionsList(ctx, args, logCtx);
    case 'review': return handleReview(ctx, args, clientId, logCtx);
    case 'review_list': return handleReviewListTool(ctx, args, logCtx);
    case 'feedback': return handleFeedback(ctx, args, clientId, logCtx);
    case 'relate': return handleRelate(ctx, args, clientId, logCtx);
    case 'relate_list': return handleRelateList(ctx, args, logCtx);
    case 'repair': return handleRepair(ctx, args, logCtx, options);
    case 'consolidate': return handleConsolidate(ctx, args, clientId, logCtx, options);
    default:
      throw invalidInput(`Unknown tool: ${toolName}`);
  }
}

async function handleRemember(
  ctx: ToolContext, args: unknown, clientId: string, logCtx: ToolLogContext,
): Promise<WriteResult | WriteResult[]> {
  const input = parseInput(RememberInputSchema, args);
  logCtx.namespace = input.namespace;

  // Long-content guard (add-long-content-chunking): only `remember` passes raw,
  // unchunked caller content into the pipeline — `import` and `bootstrap` already
  // pre-split their candidates, so this check is deliberately scoped here rather
  // than inside `WritePipeline.process`. Content strictly over the threshold is
  // rejected before any embedding call or pipeline invocation; content at or under
  // it is unaffected.
  const threshold = ctx.config.pipeline.long_content_threshold_chars;
  if (input.content.length > threshold) {
    throw invalidInput(
      `Content is ${input.content.length} characters, which exceeds the ` +
      `${threshold}-character limit for remember. Use the import tool with ` +
      `format: "freeform" to store long content as chunked, independently-embedded ` +
      `memories, or split this content into smaller remember calls.`,
    );
  }

  // Pin cap enforced at write time (add-inject-pinning): whether this call
  // resolves to an ADD or an UPDATE of an as-yet-unpinned memory is only
  // known deep inside the dedup pipeline, so this is a conservative
  // namespace-wide check against an explicit `pinned: true` rather than a
  // precise "would this newly pin a memory" check — the same simplification
  // `tag`'s dedicated toggle (which does know the exact target) doesn't need.
  if (input.pinned === true) {
    const limit = ctx.config.defaults.pin_limit_per_namespace;
    if (ctx.storage.sqlite.countPinnedMemories(input.namespace) >= limit) {
      throw invalidInput(
        `Namespace "${input.namespace}" already has ${limit} pinned memories ` +
        `(defaults.pin_limit_per_namespace). Unpin one before pinning another.`,
      );
    }
  }

  const results = await ctx.pipeline.process({
    content: input.content,
    namespace: input.namespace,
    collection: input.collection,
    type: input.type,
    tags: input.tags,
    category: input.category,
    importance: input.importance,
    source: input.source,
    retention_tier: input.retention_tier,
    device_id: ctx.config.device.id ?? null,
    pinned: input.pinned,
    origin: input.origin ?? undefined,
    confidence: input.confidence,
    clientId,
  });

  ctx.metrics.setGauge('bhgbrain_memory_count', ctx.storage.sqlite.countMemories());
  return results.length === 1 ? results[0]! : results;
}

async function handleRecall(
  ctx: ToolContext, args: unknown, logCtx: ToolLogContext,
): Promise<{ results: SearchResult[]; truncated: boolean }> {
  const input = parseInput(RecallInputSchema, args);
  logCtx.namespace = input.namespace;
  const lifecycle = new MemoryLifecycleService(ctx.config);

  // Push type/tags/after/before down into the store instead of discovering the
  // mismatch only after `limit` candidates are already spent
  // (push-down-recall-filters, extended by add-time-scoped-recall): omitted
  // entirely when nothing was requested, so an unfiltered recall's store call
  // is identical to before this parameter existed.
  const filter: RecallFilter | undefined = (
    input.type !== undefined || (input.tags?.length ?? 0) > 0
    || input.after !== undefined || input.before !== undefined
  )
    ? { type: input.type, tags: input.tags, after: input.after, before: input.before }
    : undefined;

  // Pure pool-sizing helper (strengthen-verification-and-code-boundaries
  // task 3.4) — recall is semantic-only, so no mode check is needed here.
  // See src/tools/recall-pool.ts for the boundary tests this delegates to.
  const fetchLimit = computeRecallFetchLimit(input.limit, ctx.config.search.mmr, ctx.config.search.rerank);

  const results = await ctx.search.search(
    input.query, input.namespace, input.collection, 'semantic', fetchLimit, undefined, filter,
  );

  // Defensive post-retrieval re-check for type/tags: the store is now the
  // primary filtering mechanism, so this should be a no-op in steady state.
  // It only fires on payload drift (e.g. Qdrant points written before
  // type/tags existed in the payload) or an inconsistent store — a
  // filter-starvation symptom worth surfacing, so its removals are counted.
  const beforeDefensiveCheck = results.length;
  let filtered = results;
  if (input.type) {
    filtered = filtered.filter(r => r.type === input.type);
  }
  if (input.tags && input.tags.length > 0) {
    filtered = filtered.filter(r => input.tags!.some(t => r.tags.includes(t)));
  }
  if (input.after !== undefined) {
    filtered = filtered.filter(r => r.created_at >= input.after!);
  }
  if (input.before !== undefined) {
    filtered = filtered.filter(r => r.created_at <= input.before!);
  }
  if (filtered.length < beforeDefensiveCheck) {
    ctx.metrics.incCounter('recall_zero_after_filter');
  }

  // Opt-in LLM rerank stage (add-opt-in-rerank-stage): runs after the
  // defensive type/tag/date re-check and before `min_score` filtering, so a
  // rerank score never influences filter membership — only ordering.
  // `SearchService.rerank` already degrades to the pre-rerank list
  // internally on any provider failure (mirroring `hybridSearch`'s
  // embedding-degradation path), so this try/catch is defense in depth —
  // it guarantees `recall` cannot fail because reranking failed even if
  // that internal contract is ever violated.
  if (ctx.config.search.rerank.enabled) {
    try {
      filtered = await ctx.search.rerank(input.query, filtered, ctx.config.search.rerank.candidate_pool);
    } catch (err) {
      ctx.metrics.incCounter('search_rerank_degraded');
      ctx.logger.warn({
        event: 'rerank_degraded',
        message: (err as Error).message,
      });
    }
  }

  // min_score is calibrated for cosine similarity, so it is applied to
  // `semantic_score` explicitly (falling back to `score` only when
  // `semantic_score` is unavailable) rather than the mode-adjusted `score`
  // field recall previously thresholded — `handleRecall` hardcodes semantic
  // mode, but this keeps the comparison correct if that ever changes.
  filtered = filtered.filter(r => (r.semantic_score ?? r.score) >= input.min_score);

  const sliced = filtered.slice(0, input.limit);

  if (!input.follow_links) {
    // Response budget (bound-corpus-scale-workflows task 3.3): assembled
    // BEFORE serialization, one candidate at a time, rather than truncating
    // the final JSON string (which risks invalid/ambiguous output — see
    // design.md Decision #6). `RESPONSE_BUDGET_RESERVED_CHARS` covers this
    // object's own envelope (the `results`/`truncated` keys and brackets).
    const budgeted = assembleWithinCharBudget(sliced, ctx.config.defaults?.max_response_chars ?? Number.POSITIVE_INFINITY, RESPONSE_BUDGET_RESERVED_CHARS);
    return { results: budgeted.items, truncated: budgeted.truncated };
  }

  // One-hop neighbor expansion (add-memory-links): runs on the final,
  // limit-sliced result set (not the wider pre-slice candidate pool) so the
  // number of memories whose links get looked up is bounded by `input.limit`
  // regardless of how large `fetchLimit`'s over-fetch was. See design.md
  // "`follow_links` expansion happens in `handleRecall`".
  const baseIds = new Set(sliced.map(r => r.id));
  const appendedIds = new Set<string>();
  const neighbors: SearchResult[] = [];

  for (const base of sliced) {
    if (neighbors.length >= input.limit) break;
    const links = ctx.storage.sqlite.listMemoryLinks(base.id);
    for (const link of links) {
      if (neighbors.length >= input.limit) break;
      const otherId = link.direction === 'outgoing' ? link.to_id : link.from_id;
      if (baseIds.has(otherId) || appendedIds.has(otherId)) continue;

      // Default (non-archived-only) lookup: a link to a now-archived memory
      // contributes nothing recallable, so it is silently skipped.
      const neighborMem = ctx.storage.sqlite.getMemoryById(otherId);
      if (!neighborMem || lifecycle.isExpired(neighborMem.expires_at, new Date())) continue;

      appendedIds.add(otherId);
      neighbors.push({
        id: neighborMem.id,
        content: neighborMem.content,
        summary: neighborMem.summary,
        type: neighborMem.type,
        tags: neighborMem.tags,
        score: 0,
        retention_tier: neighborMem.retention_tier,
        expires_at: neighborMem.expires_at,
        device_id: neighborMem.device_id ?? null,
        created_at: neighborMem.created_at,
        last_accessed: neighborMem.last_accessed,
        linked_from: base.id,
        link_relation: link.relation,
        link_direction: link.direction,
      });
    }
  }

  const budgeted = assembleWithinCharBudget(
    [...sliced, ...neighbors], ctx.config.defaults?.max_response_chars ?? Number.POSITIVE_INFINITY, RESPONSE_BUDGET_RESERVED_CHARS,
  );
  return { results: budgeted.items, truncated: budgeted.truncated };
}

async function handleForget(
  ctx: ToolContext, args: unknown, clientId: string, logCtx: ToolLogContext,
): Promise<{ deleted: boolean; id: string }> {
  const input = parseInput(ForgetInputSchema, args);
  const mem = ctx.storage.sqlite.getMemoryById(input.id);
  if (!mem) throw notFound(`Memory ${input.id} not found`);
  logCtx.namespace = mem.namespace;

  const deleted = await ctx.storage.deleteMemory(input.id);
  if (deleted) {
    ctx.storage.logAudit('FORGET', input.id, mem.namespace, clientId);
  }

  ctx.metrics.setGauge('bhgbrain_memory_count', ctx.storage.sqlite.countMemories());
  return { deleted, id: input.id };
}

async function handleSearch(
  ctx: ToolContext, args: unknown, logCtx: ToolLogContext,
): Promise<{ results: SearchResult[]; degraded: boolean; truncated: boolean }> {
  const input = parseInput(SearchInputSchema, args);
  logCtx.namespace = input.namespace;
  const signal: { degraded?: boolean } = {};

  // `search` gains its first pushed-down filter here (add-time-scoped-recall):
  // still `undefined` when neither bound is requested, so an unfiltered
  // search's store call is unchanged. `search` has no `type`/`tags`
  // parameters, so this filter is `after`/`before` only.
  const filter: RecallFilter | undefined = (input.after !== undefined || input.before !== undefined)
    ? { after: input.after, before: input.before }
    : undefined;

  // When MMR is eligible (mode carries vectors, `search.mmr.enabled`), fetch a
  // wider pool using the same formula as `handleRecall` so there is genuine
  // diversity headroom beyond `limit`; otherwise fetch exactly `input.limit`
  // as before (add-mmr-diversity-reranking). `search()` no longer returns an
  // exactly-`limit`-sized array in the MMR-eligible case, so the explicit
  // `.slice(0, input.limit)` below truncates after filtering, mirroring how
  // `handleRecall` already truncates after its own filtering.
  const searchFetchLimit = input.mode !== 'fulltext' && ctx.config.search.mmr.enabled
    ? Math.min(input.limit * ctx.config.search.mmr.candidate_pool_multiplier, ctx.config.search.mmr.candidate_pool_cap)
    : input.limit;

  const results = await ctx.search.search(
    input.query, input.namespace, input.collection, input.mode, searchFetchLimit, signal,
    filter, input.include_archived,
  );

  // Defensive post-retrieval re-check for after/before, mirroring `handleRecall`'s
  // type/tags re-check: the store is the primary filtering mechanism, so this
  // should be a no-op in steady state, and its removals are counted separately
  // from `recall`'s counter since they are scoped to a different tool.
  const beforeDefensiveCheck = results.length;
  let filtered = results;
  if (input.after !== undefined) {
    filtered = filtered.filter(r => r.created_at >= input.after!);
  }
  if (input.before !== undefined) {
    filtered = filtered.filter(r => r.created_at <= input.before!);
  }
  if (filtered.length < beforeDefensiveCheck) {
    ctx.metrics.incCounter('search_zero_after_filter');
  }

  // `degraded` is true when hybrid mode fell back to fulltext-only (embedding /
  // vector store unavailable), so callers can tell it from a healthy result.
  // Response budget (bound-corpus-scale-workflows task 3.3): see
  // `handleRecall`'s matching comment.
  const budgeted = assembleWithinCharBudget(
    filtered.slice(0, input.limit), ctx.config.defaults?.max_response_chars ?? Number.POSITIVE_INFINITY, RESPONSE_BUDGET_RESERVED_CHARS,
  );
  return { results: budgeted.items, degraded: signal.degraded ?? false, truncated: budgeted.truncated };
}

async function handleTag(
  ctx: ToolContext, args: unknown, logCtx: ToolLogContext,
): Promise<{ id: string; tags: string[] }> {
  const input = parseInput(TagInputSchema, args);
  const mem = ctx.storage.sqlite.getMemoryById(input.id);
  if (!mem) throw notFound(`Memory ${input.id} not found`);
  logCtx.namespace = mem.namespace;

  let tags = [...mem.tags];
  if (input.add.length > 0) {
    tags = [...new Set([...tags, ...input.add])];
  }
  if (input.remove.length > 0) {
    tags = tags.filter(t => !input.remove.includes(t));
  }

  if (tags.length > 20) {
    throw invalidInput('Maximum 20 tags per memory');
  }

  // Pin cap enforced at write time (add-inject-pinning): only checked when
  // this call would newly pin a memory not already pinned — re-pinning an
  // already-pinned memory, or unpinning, never trips it.
  if (input.pinned === true && !mem.pinned) {
    const limit = ctx.config.defaults.pin_limit_per_namespace;
    if (ctx.storage.sqlite.countPinnedMemories(mem.namespace) >= limit) {
      throw invalidInput(
        `Namespace "${mem.namespace}" already has ${limit} pinned memories ` +
        `(defaults.pin_limit_per_namespace). Unpin one before pinning another.`,
      );
    }
  }

  ctx.storage.sqlite.updateMemory(input.id, {
    tags,
    updated_at: new Date().toISOString(),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
  });
  ctx.storage.sqlite.flushIfDirty();

  return { id: input.id, tags };
}

async function handleRevisions(
  ctx: ToolContext, args: unknown, clientId: string, logCtx: ToolLogContext,
): Promise<{ id: string; revision: number; content: string }> {
  const input = parseInput(RevisionsInputSchema, args);
  const mem = ctx.storage.sqlite.getMemoryById(input.id);
  if (!mem) throw notFound(`Memory ${input.id} not found`);
  logCtx.namespace = mem.namespace;

  // 'revert' — schema's refine already guarantees `revision` is present here.
  const updated = await ctx.storage.revertMemory(input.id, input.revision!, clientId);
  return { id: input.id, revision: input.revision!, content: updated.content };
}

async function handleRevisionsList(
  ctx: ToolContext, args: unknown, logCtx: ToolLogContext,
): Promise<{ id: string; revisions: MemoryRevisionRecord[]; truncated: boolean }> {
  const input = parseInput(RevisionsListInputSchema, args);
  const mem = ctx.storage.sqlite.getMemoryById(input.id);
  if (!mem) throw notFound(`Memory ${input.id} not found`);
  logCtx.namespace = mem.namespace;

  // bound-corpus-scale-workflows task 3.3: each revision carries its full
  // historical `content`, and `revisions_per_memory_max` may be configured
  // unbounded (null) — so, like recall/search, this is budgeted rather
  // than returned as a single unbounded array.
  const budgeted = assembleWithinCharBudget(
    ctx.storage.sqlite.listRevisions(input.id),
    ctx.config.defaults?.max_response_chars ?? Number.POSITIVE_INFINITY,
    RESPONSE_BUDGET_RESERVED_CHARS,
  );
  return { id: input.id, revisions: budgeted.items, truncated: budgeted.truncated };
}

// Closes the read side of the tiered lifecycle (add-review-and-archive-recall):
// `review_list` surfaces T1 memories whose `review_due` has lapsed (or falls
// within a look-ahead window); `review`'s `keep`/`archive`/`restore` actions
// disposition them. Content revision is deliberately not duplicated here —
// that stays `remember`'s UPDATE flow (design.md "one write path for content").
async function handleReview(
  ctx: ToolContext, args: unknown, clientId: string, logCtx: ToolLogContext,
): Promise<unknown> {
  const input = parseInput(ReviewInputSchema, args);

  // Schema refine guarantees `id` is present for keep/archive/restore.
  const id = input.id!;
  if (input.action === 'keep') {
    return handleReviewKeep(ctx, id, clientId, logCtx);
  }
  if (input.action === 'archive') {
    return handleReviewArchive(ctx, id, clientId, logCtx);
  }
  return handleReviewRestore(ctx, id, clientId, logCtx);
}

async function handleReviewListTool(
  ctx: ToolContext, args: unknown, logCtx: ToolLogContext,
): Promise<unknown> {
  const input = parseInput(ReviewListInputSchema, args);
  logCtx.namespace = input.namespace;
  return handleReviewList(ctx, input);
}

async function handleReviewList(
  ctx: ToolContext, input: ReviewListInput,
): Promise<{
  items: Array<{
    id: string; namespace: string; collection: string; summary: string; tags: string[];
    retention_tier: RetentionTier; review_due: string | null; expires_at: string | null;
  }>;
  cursor: string | null;
}> {
  const now = new Date();
  const before = new Date(now.getTime() + input.days * 24 * 60 * 60 * 1000).toISOString();
  const due = ctx.storage.sqlite.listReviewDue(input.namespace, before, input.limit, input.cursor);
  const last = due[due.length - 1];
  const cursor = due.length === input.limit && last?.review_due
    ? `${last.review_due}|${last.id}`
    : null;

  return {
    items: due.map(m => ({
      id: m.id,
      namespace: m.namespace,
      collection: m.collection,
      summary: m.summary,
      tags: m.tags,
      retention_tier: m.retention_tier,
      review_due: m.review_due,
      expires_at: m.expires_at,
    })),
    cursor,
  };
}

async function handleReviewKeep(
  ctx: ToolContext, id: string, clientId: string, logCtx: ToolLogContext,
): Promise<{ id: string; review_due: string | null; expires_at: string | null }> {
  const mem = ctx.storage.sqlite.getMemoryById(id);
  if (!mem) throw notFound(`Memory ${id} not found`);
  logCtx.namespace = mem.namespace;

  const lifecycle = new MemoryLifecycleService(ctx.config);
  const now = new Date();
  const nowIso = now.toISOString();
  // A human confirmation is at least as strong a signal as an automated
  // access, so `keep` re-applies the tier's full lifecycle policy
  // (review_due + expires_at) regardless of sliding-window configuration —
  // design.md: "explicit curation beats passive policy".
  const nextReviewDue = lifecycle.buildMetadata(mem.retention_tier, now).review_due;
  const nextExpiry = lifecycle.computeExpiry(mem.retention_tier, now);

  ctx.storage.sqlite.updateMemory(id, {
    review_due: nextReviewDue,
    expires_at: nextExpiry,
    updated_at: nowIso,
  });
  ctx.storage.sqlite.flushIfDirty();

  ctx.storage.logAudit('REVISE', id, mem.namespace, clientId, {
    details: {
      memory_id: id,
      prior_tier: mem.retention_tier,
      new_tier: mem.retention_tier,
      actor: clientId,
      timestamp: nowIso,
      action: 'revise',
    },
  });

  return { id, review_due: nextReviewDue, expires_at: nextExpiry };
}

async function handleReviewArchive(
  ctx: ToolContext, id: string, clientId: string, logCtx: ToolLogContext,
): Promise<{ id: string; archived: boolean }> {
  const mem = ctx.storage.sqlite.getMemoryById(id);
  if (!mem) {
    // Already archived (row moved to memory_archive, gone from `memories`)
    // is a conflict, not a not-found — distinguishable from "never existed".
    if (ctx.storage.sqlite.getArchiveByMemoryId(id)) {
      throw conflict(`Memory ${id} is already archived`);
    }
    throw notFound(`Memory ${id} not found`);
  }
  logCtx.namespace = mem.namespace;

  const nowIso = new Date().toISOString();
  ctx.storage.sqlite.archiveMemory(mem, nowIso);
  try {
    await ctx.storage.deleteMemory(id);
  } catch (err) {
    // Vector/SQLite removal failed: undo the archive row so the memory
    // isn't left both live and archived.
    ctx.storage.sqlite.deleteArchive(id);
    ctx.storage.sqlite.flushIfDirty();
    throw err;
  }

  ctx.storage.logAudit('ARCHIVE', id, mem.namespace, clientId, {
    details: {
      memory_id: id,
      prior_tier: mem.retention_tier,
      new_tier: null,
      actor: clientId,
      timestamp: nowIso,
      action: 'archive',
    },
  });
  ctx.metrics.setGauge('bhgbrain_memory_count', ctx.storage.sqlite.countMemories());
  return { id, archived: true };
}

async function handleReviewRestore(
  ctx: ToolContext, id: string, clientId: string, logCtx: ToolLogContext,
): Promise<{ id: string; restored_from: string; archive_id: number; restored: boolean }> {
  const archived = ctx.storage.sqlite.getArchiveByMemoryId(id);
  if (!archived) throw notFound(`Archived memory ${id} not found`);
  logCtx.namespace = archived.namespace;

  // Shared with the CLI's `archive restore` path (src/backup/retention.ts)
  // so checksum, expiry/review, and provenance fields cannot drift between
  // entrypoints — see openspec/changes/make-backup-restore-transactional.
  const memory = buildRestoredMemoryFromArchive(ctx.config, archived, {
    source: 'cli',
    deviceId: ctx.config.device.id ?? null,
  });
  const restoredId = memory.id;
  const nowIso = memory.created_at;

  const vector = await ctx.embedding.embed(memory.content);
  await ctx.storage.writeMemory(memory, vector);

  // Archive row is retained (not deleted) so the origin stays inspectable.
  ctx.storage.logAudit('RESTORE', restoredId, archived.namespace, clientId, {
    details: {
      memory_id: restoredId,
      prior_tier: null,
      new_tier: archived.tier,
      actor: clientId,
      timestamp: nowIso,
      action: 'restore',
    },
  });

  ctx.metrics.setGauge('bhgbrain_memory_count', ctx.storage.sqlite.countMemories());
  return { id: restoredId, restored_from: archived.memory_id, archive_id: archived.id, restored: true };
}

// Records whether a previously recalled/searched memory was useful, as an
// append-only event (add-recall-feedback-signal). Purely additive: no
// aggregation, no read surface, no effect on ranking or lifecycle in this
// version — see design.md Non-Goals.
async function handleFeedback(
  ctx: ToolContext, args: unknown, clientId: string, logCtx: ToolLogContext,
): Promise<{ id: string; useful: boolean; recorded_at: string }> {
  const input = parseInput(FeedbackInputSchema, args);
  const mem = ctx.storage.sqlite.getMemoryById(input.id);
  if (!mem) throw notFound(`Memory ${input.id} not found`);
  logCtx.namespace = mem.namespace;

  const created_at = new Date().toISOString();
  ctx.storage.sqlite.recordFeedback({
    memory_id: input.id,
    namespace: mem.namespace,
    query: input.query ?? null,
    score: input.score ?? null,
    useful: input.useful,
    client_id: clientId,
    created_at,
  });
  ctx.storage.sqlite.flushIfDirty();

  return { id: input.id, useful: input.useful, recorded_at: created_at };
}

// Directed, typed edges between memories (add-memory-links): `relate` adds
// or removes a general, caller-authored relationship alongside the write
// pipeline's automatic `merged_from` replacement pointer (deliberately left
// untouched — narrower, automatic concept); `relate_list` reads them. See
// design.md "Directed edges, symmetric relations included".
async function handleRelate(
  ctx: ToolContext, args: unknown, clientId: string, logCtx: ToolLogContext,
): Promise<unknown> {
  const input = parseInput(RelateInputSchema, args);

  if (input.action === 'add') {
    const fromId = input.from_id!;
    const toId = input.to_id!;
    const relation = input.relation!;

    if (fromId === toId) {
      throw invalidInput('from_id and to_id must differ');
    }

    const fromMem = ctx.storage.sqlite.getMemoryById(fromId);
    if (!fromMem) throw notFound(`Memory ${fromId} not found`);
    const toMem = ctx.storage.sqlite.getMemoryById(toId);
    if (!toMem) throw notFound(`Memory ${toId} not found`);

    if (fromMem.namespace !== toMem.namespace) {
      throw invalidInput(
        `from_id ${fromId} belongs to namespace "${fromMem.namespace}", but to_id ${toId} belongs to "${toMem.namespace}"`,
      );
    }
    logCtx.namespace = fromMem.namespace;

    const { record, created } = ctx.storage.sqlite.addMemoryLink(
      fromMem.namespace, fromId, toId, relation, clientId,
    );
    ctx.storage.sqlite.flushIfDirty();

    return {
      id: record.id,
      namespace: record.namespace,
      from_id: record.from_id,
      to_id: record.to_id,
      relation: record.relation,
      created_at: record.created_at,
      created,
    };
  }

  const fromId = input.from_id!;
  const toId = input.to_id!;
  const relation = input.relation!;
  const removed = ctx.storage.sqlite.removeMemoryLink(fromId, toId, relation);
  if (!removed) throw notFound(`Link ${fromId} -> ${toId} (${relation}) not found`);
  ctx.storage.sqlite.flushIfDirty();
  return { removed: true, from_id: fromId, to_id: toId, relation };
}

async function handleRelateList(
  ctx: ToolContext, args: unknown, logCtx: ToolLogContext,
): Promise<unknown> {
  const input: RelateListInput = parseInput(RelateListInputSchema, args);
  const id = input.id;
  // Archived-inclusive lookup so links on an about-to-be-archived memory
  // remain listable.
  const mem = ctx.storage.sqlite.getMemoryById(id, true);
  if (!mem) throw notFound(`Memory ${id} not found`);
  logCtx.namespace = mem.namespace;

  let links = ctx.storage.sqlite.listMemoryLinks(id, input.relation ? { relation: input.relation } : undefined);
  if (input.direction !== 'both') {
    const wanted: 'outgoing' | 'incoming' = input.direction === 'from' ? 'outgoing' : 'incoming';
    links = links.filter(l => l.direction === wanted);
  }

  return {
    id,
    links: links.map(l => ({
      id: l.id,
      from_id: l.from_id,
      to_id: l.to_id,
      relation: l.relation,
      direction: l.direction,
      created_at: l.created_at,
      created_by: l.created_by,
    })),
  };
}

interface ConsolidateClusterMember {
  id: string;
  summary: string;
  tags: string[];
  importance: number;
  access_count: number;
  updated_at: string;
}

interface ConsolidateCluster {
  members: ConsolidateClusterMember[];
  suggested_target: string;
}

interface ConsolidationSourceFailure {
  id: string;
  stage: 'lookup' | 'archive' | 'delete';
  code: 'NOT_FOUND' | 'LIFECYCLE_LOCKED' | 'ARCHIVE_FAILED' | 'DELETE_FAILED';
  message: string;
}

function consolidationFailure(
  id: string,
  stage: ConsolidationSourceFailure['stage'],
  error: unknown,
): ConsolidationSourceFailure {
  const message = error instanceof Error ? error.message : String(error);
  return {
    id,
    stage,
    code: /Storage lifecycle operation in progress/.test(message)
      ? 'LIFECYCLE_LOCKED'
      : stage === 'archive'
        ? 'ARCHIVE_FAILED'
        : stage === 'delete'
          ? 'DELETE_FAILED'
          : 'NOT_FOUND',
    message,
  };
}

// Closes the read-side gap write-time dedup leaves open for imports and
// degraded-window writes (add-duplicate-cluster-consolidation): `list`
// discovers clusters of near-duplicate *existing* memories via bounded,
// paginated per-point ANN neighbor queries (no full pairwise scan); `merge`
// consolidates an explicit, human-chosen cluster into one target, reusing
// `review`'s archive-transition code path per source.
async function handleConsolidate(
  ctx: ToolContext, args: unknown, clientId: string, logCtx: ToolLogContext,
  options?: ToolCallOptions,
): Promise<unknown> {
  const input = parseInput(ConsolidateInputSchema, args);
  logCtx.namespace = input.namespace;

  if (!ctx.config.consolidation.enabled) {
    throw invalidInput('The consolidate tool is disabled (consolidation.enabled = false)');
  }

  if (input.action === 'list') {
    return handleConsolidateList(ctx, input, logCtx, options);
  }
  return handleConsolidateMerge(ctx, input, clientId);
}

async function handleConsolidateList(
  ctx: ToolContext, input: ConsolidateInput, logCtx: ToolLogContext, options?: ToolCallOptions,
): Promise<{ clusters: ConsolidateCluster[]; cursor: string | null }> {
  const { namespace, collection } = input;
  const maxScan = ctx.config.consolidation.max_scan_per_call;
  const page = ctx.storage.sqlite.listMemoriesInCollection(namespace, collection, maxScan, input.cursor);

  const byId = new Map(page.map(m => [m.id, m]));
  const parent = new Map<string, string>();
  for (const m of page) parent.set(m.id, m.id);

  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cur = x;
    while (parent.get(cur) !== root) {
      const next = parent.get(cur)!;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  // Bounded-concurrency, deadline-aware fan-out (bound-corpus-scale-workflows
  // task 2.5): the page's `findNeighborsById` ANN calls run in batches of at
  // most `neighbor_discovery_concurrency` in flight at once — neither
  // strictly serial (one Qdrant round trip at a time, as this loop used to
  // be) nor unbounded (the whole page fired concurrently). The deadline is
  // checked between batches, so at most one batch's worth of calls can run
  // past it; `processed` then names exactly how many leading page members
  // (in scan order) got their neighbors resolved, letting `cursor` below
  // resume precisely after them rather than either re-scanning already-
  // resolved members or skipping ones that were never reached.
  const startedAt = Date.now();
  const concurrency = Math.max(1, ctx.config.consolidation.neighbor_discovery_concurrency);
  const deadlineMs = ctx.config.consolidation.neighbor_discovery_deadline_ms;
  let processed = 0;
  let deadlineReached = false;
  for (let i = 0; i < page.length; i += concurrency) {
    // Safe point (adopt-mcp-sdk-v2 task 5.5): checked between neighbor
    // batches, beside the existing deadline check.
    options?.signal?.throwIfAborted();
    if (Date.now() - startedAt >= deadlineMs) {
      deadlineReached = true;
      break;
    }
    const batch = page.slice(i, i + concurrency);
    await Promise.all(batch.map(async m => {
      const neighbors = await ctx.storage.qdrant.findNeighborsById(
        namespace, collection, m.id,
        ctx.config.consolidation.neighbor_top_k,
        ctx.config.consolidation.similarity_threshold,
      );
      for (const n of neighbors) {
        // Only edges between memories both present in this scanned page can be
        // clustered — metadata for the suggested-target tie-break is only
        // available for page members (design.md: "union-find over the page's
        // neighbor edges").
        if (byId.has(n.id)) {
          union(m.id, n.id);
        }
      }
    }));
    processed += batch.length;
    logCtx.completedUnits = processed;
  }

  // Only members whose neighbors were actually resolved this call can be
  // safely clustered — an unresolved member (deadline cut the fan-out short
  // before reaching it) has no discovered edges yet and would otherwise
  // surface as a false singleton instead of being deferred to the next call.
  const resolvedIds = new Set(page.slice(0, processed).map(m => m.id));
  const groups = new Map<string, string[]>();
  for (const m of page) {
    if (!resolvedIds.has(m.id)) continue;
    const root = find(m.id);
    const arr = groups.get(root) ?? [];
    arr.push(m.id);
    groups.set(root, arr);
  }

  const clusters: ConsolidateCluster[] = [];
  for (const ids of groups.values()) {
    if (ids.length < input.min_cluster_size) continue;
    const members = ids.map(id => byId.get(id)!);
    const suggested = members.reduce((best, cur) => {
      if (cur.importance !== best.importance) return cur.importance > best.importance ? cur : best;
      if (cur.access_count !== best.access_count) return cur.access_count > best.access_count ? cur : best;
      return cur.updated_at > best.updated_at ? cur : best;
    });
    clusters.push({
      members: members.map(m => ({
        id: m.id, summary: m.summary, tags: m.tags,
        importance: m.importance, access_count: m.access_count, updated_at: m.updated_at,
      })),
      suggested_target: suggested.id,
    });
  }

  let cursor: string | null = null;
  if (deadlineReached && processed > 0) {
    const lastResolved = page[processed - 1]!;
    cursor = `${lastResolved.created_at}|${lastResolved.id}`;
  } else if (!deadlineReached) {
    const last = page[page.length - 1];
    cursor = page.length === maxScan && last ? `${last.created_at}|${last.id}` : null;
  } else {
    // deadlineReached but processed === 0: the very first batch alone
    // exceeded the deadline. Resume from the same input cursor (no progress
    // to advance past) rather than fabricating one from an empty result.
    cursor = input.cursor ?? null;
  }

  return { clusters, cursor };
}

async function handleConsolidateMerge(
  ctx: ToolContext, input: ConsolidateInput, clientId: string,
): Promise<{ target_id: string; merged: string[]; failed: string[]; failures: ConsolidationSourceFailure[] }> {
  const targetId = input.target_id!;
  const sourceIds = input.source_ids!;

  const target = ctx.storage.sqlite.getMemoryById(targetId);
  if (!target) throw notFound(`Target memory ${targetId} not found`);

  // Resolve every source up front, before any mutation: an unknown id or a
  // namespace/collection mismatch rejects the whole request without
  // archiving anything (spec: "No target/source overlap or cross-collection
  // merge"). Already-archived sources are excluded from the merge set
  // rather than rejected, so a retried merge over a partially-completed
  // attempt is safe (spec: "Retrying a partially completed merge").
  const liveSources: Array<Omit<MemoryRecord, 'embedding'>> = [];
  const failures: ConsolidationSourceFailure[] = [];
  for (const id of sourceIds) {
    const mem = ctx.storage.sqlite.getMemoryById(id);
    if (mem) {
      if (mem.namespace !== target.namespace || mem.collection !== target.collection) {
        throw invalidInput(
          `Source ${id} belongs to namespace/collection "${mem.namespace}/${mem.collection}", ` +
          `but target ${targetId} belongs to "${target.namespace}/${target.collection}"`,
        );
      }
      liveSources.push(mem);
    } else if (!ctx.storage.sqlite.getArchiveByMemoryId(id)) {
      failures.push({
        id,
        stage: 'lookup',
        code: 'NOT_FOUND',
        message: `Source memory ${id} not found`,
      });
    }
    // else: already archived — skipped (idempotent retry).
  }

  if (liveSources.length === 0) {
    for (const failure of failures) {
      ctx.logger.warn(withStableFields({ event: 'consolidation_source_failed', target_id: targetId }, failure));
    }
    return { target_id: targetId, merged: [], failed: failures.map(failure => failure.id), failures };
  }

  // Metadata-only update: no newVector, so the target's content/embedding
  // are left untouched (spec: "target's content and embedding SHALL remain
  // unchanged").
  const merged: string[] = [];
  for (const source of liveSources) {
    const nowIso = new Date().toISOString();
    try {
      ctx.storage.sqlite.archiveMemory(source, nowIso);
    } catch (err) {
      failures.push(consolidationFailure(source.id, 'archive', err));
      continue;
    }
    try {
      await ctx.storage.deleteMemory(source.id);
    } catch (err) {
      // Vector/SQLite removal failed: undo the archive row so the source
      // isn't left both archived and live (same rollback `review`'s
      // `archive` action uses).
      const failure = consolidationFailure(source.id, 'delete', err);
      try {
        ctx.storage.sqlite.deleteArchive(source.id);
        ctx.storage.sqlite.flushIfDirty();
      } catch (rollbackError) {
        failure.message += `; archive rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`;
      }
      failures.push(failure);
      continue;
    }

    ctx.storage.logAudit('ARCHIVE', source.id, source.namespace, clientId, {
      details: {
        memory_id: source.id,
        prior_tier: source.retention_tier,
        new_tier: null,
        actor: clientId,
        timestamp: nowIso,
        action: 'consolidate',
        merged_into: targetId,
      },
    });
    merged.push(source.id);
  }

  if (merged.length > 0) {
    const mergedSources = liveSources.filter(source => merged.includes(source.id));
    const unionTags = new Set(target.tags);
    for (const source of mergedSources) for (const tag of source.tags) unionTags.add(tag);
    const maxImportance = Math.max(target.importance, ...mergedSources.map(source => source.importance));
    const mergedFrom = target.merged_from
      ? `${target.merged_from},${merged.join(',')}`
      : merged.join(',');

    // No new vector is produced. The target keeps its content and embedding,
    // while its lineage records only source transitions that completed.
    await ctx.storage.updateMemory(targetId, {
      tags: [...unionTags],
      importance: maxImportance,
      merged_from: mergedFrom,
      updated_at: new Date().toISOString(),
    });
  }

  for (const failure of failures) {
    ctx.logger.warn(withStableFields({ event: 'consolidation_source_failed', target_id: targetId }, failure));
  }

  ctx.metrics.setGauge('bhgbrain_memory_count', ctx.storage.sqlite.countMemories());

  return { target_id: targetId, merged, failed: failures.map(failure => failure.id), failures };
}

async function handleCollections(
  ctx: ToolContext, args: unknown, logCtx: ToolLogContext,
): Promise<unknown> {
  const input = parseInput(CollectionsInputSchema, args);
  const namespace = input.namespace;
  logCtx.namespace = namespace;

  switch (input.action) {
    case 'create':
      if (!input.name) throw invalidInput('name is required for create');
      ctx.storage.sqlite.createCollection(
        namespace, input.name,
        ctx.embedding.model, ctx.embedding.dimensions,
      );
      ctx.storage.sqlite.flushIfDirty();
      ctx.notifyResourceListChanged?.();
      return { ok: true, namespace, name: input.name };

    case 'delete':
      if (!input.name) throw invalidInput('name is required for delete');
      const exists = ctx.storage.sqlite.getCollection(namespace, input.name);
      if (!exists) throw notFound(`Collection "${input.name}" not found`);

      // The guard must use the same row set `deleteCollectionData` removes:
      // `listMemoryIdsInCollection` covers every non-archived row (including
      // expired and deletion_pending ones), while a live count excludes them
      // — a collection holding only not-yet-cleaned expired memories is not
      // empty for deletion purposes and must not be hard-deleted without
      // `force`.
      const memoryIds = ctx.storage.sqlite.listMemoryIdsInCollection(namespace, input.name);
      if (memoryIds.length > 0 && !input.force) {
        throw conflict(
          `Collection "${input.name}" is not empty (${memoryIds.length} memories). ` +
          `Retry with force=true to delete all collection data.`,
        );
      }

      // Always drop the vector-side collection too (BIG-929): previously an
      // empty collection deleted without `force` lost its SQLite row while
      // its (empty) Qdrant collection survived, and namespace-wide search
      // kept fanning out to it. `deleteCollectionData` tolerates a missing
      // Qdrant collection, and a non-not-found Qdrant failure still throws
      // before the SQLite row is removed, so the collection row is
      // preserved for a retry exactly as on the forced path. An unforced
      // delete also rechecks inside `deleteCollectionData` after the awaited
      // Qdrant delete: rows a racing `remember` inserted meanwhile keep
      // their SQLite rows (marked unsynced) and the delete is refused.
      const removed = await ctx.storage.deleteCollectionData(namespace, input.name, {
        logger: ctx.logger,
        refuseIfRowsAppeared: !input.force,
      });
      const deletedMemoryCount = removed.deleted;
      for (const memoryId of removed.ids) {
        ctx.storage.logAudit('FORGET', memoryId, namespace);
      }

      const deleted = ctx.storage.sqlite.deleteCollection(namespace, input.name);
      if (!deleted) throw notFound(`Collection "${input.name}" not found`);
      ctx.storage.sqlite.flushIfDirty();

      ctx.metrics.setGauge('bhgbrain_memory_count', ctx.storage.sqlite.countMemories());
      ctx.notifyResourceListChanged?.();
      return { ok: true, namespace, name: input.name, deleted_memory_count: deletedMemoryCount };
  }
}

async function handleCollectionsList(
  ctx: ToolContext, args: unknown, logCtx: ToolLogContext,
): Promise<{ collections: Array<{ name: string; count: number }>; truncated: boolean }> {
  const input = parseInput(CollectionsListInputSchema, args);
  const namespace = input.namespace;
  logCtx.namespace = namespace;

  // bound-corpus-scale-workflows task 3.3: rows are tiny ({name, count}),
  // but a namespace with a very large number of collections still
  // deserves the same budget guarantee as every other list surface.
  const budgeted = assembleWithinCharBudget(
    ctx.storage.sqlite.listCollections(namespace),
    ctx.config.defaults?.max_response_chars ?? Number.POSITIVE_INFINITY,
    RESPONSE_BUDGET_RESERVED_CHARS,
  );
  return { collections: budgeted.items, truncated: budgeted.truncated };
}

async function handleCategory(ctx: ToolContext, args: unknown): Promise<unknown> {
  const input = parseInput(CategoryInputSchema, args);

  switch (input.action) {
    case 'set': {
      if (!input.name) throw invalidInput('name is required for set');
      if (!input.content) throw invalidInput('content is required for set');
      const slot = input.slot ?? 'custom';
      const result = ctx.storage.sqlite.setCategory(input.name, slot, input.content);
      ctx.storage.sqlite.flushIfDirty();
      ctx.notifyResourceListChanged?.();
      return result;
    }

    case 'delete': {
      if (!input.name) throw invalidInput('name is required for delete');
      const removed = ctx.storage.sqlite.deleteCategory(input.name);
      if (!removed) throw notFound(`Category "${input.name}" not found`);
      ctx.storage.sqlite.flushIfDirty();
      ctx.notifyResourceListChanged?.();
      return { ok: true, name: input.name };
    }
  }
}

async function handleCategoryGet(ctx: ToolContext, args: unknown): Promise<unknown> {
  const input = parseInput(CategoryGetInputSchema, args);

  if (input.name) {
    const cat = ctx.storage.sqlite.getCategory(input.name);
    if (!cat) throw notFound(`Category "${input.name}" not found`);
    return cat;
  }

  return { categories: ctx.storage.sqlite.listCategories().map(c => ({
    name: c.name,
    slot: c.slot,
    preview: c.content.substring(0, 200),
    revision: c.revision,
    updated_at: c.updated_at,
  }))};
}

async function handleBackup(
  ctx: ToolContext,
  args: unknown,
  caller: NonNullable<ToolCallOptions['caller']>,
  options?: ToolCallOptions,
): Promise<unknown> {
  const input = parseInput(BackupInputSchema, args);

  switch (input.action) {
    case 'create':
      return ctx.backup.create({ signal: options?.signal });

    case 'list':
      return { backups: ctx.backup.list() };

    case 'restore': {
      if (!input.path) throw invalidInput('path is required for restore');
      const backupPath = caller === 'cli' ? input.path : ctx.backup.resolveRestorePath(input.path);
      // Deliberately no AbortSignal: once restore activation begins, the
      // restore must run to completion rather than leave a half-swapped store.
      return ctx.backup.restore(backupPath);
    }
  }
}

// Dispatcher only: routes to one focused per-mode handler (strengthen-
// verification-and-code-boundaries task 3.3 — mirrors handleReview's/
// handleConsolidate's split). Public schema (RepairInputSchema) and
// dispatch-visible behavior are unchanged.
async function handleRepair(ctx: ToolContext, args: unknown, logCtx: ToolLogContext, options?: ToolCallOptions): Promise<unknown> {
  const input = parseInput(RepairInputSchema, args);
  if (input.mode === 're-embed') {
    return handleReembed(ctx, input, logCtx, options);
  }
  if (input.mode === 'reconcile') {
    return handleRepairReconcile(ctx, input, logCtx, options);
  }
  return handleRepairFromQdrant(ctx, input, logCtx, options);
}

async function handleRepairFromQdrant(ctx: ToolContext, input: RepairInput, logCtx: ToolLogContext, options?: ToolCallOptions): Promise<unknown> {
  const dryRun = input.dry_run;
  // `all_devices` and `device_id` are mutually exclusive (enforced by the
  // schema); omitting both is the documented, backward-compatible
  // all-devices default, same as passing `all_devices: true` explicitly.
  const filterDeviceId = input.all_devices ? undefined : input.device_id;

  const collections = await ctx.storage.qdrant.listAllCollections();
  // Preloaded once for the whole repair run, same rationale as
  // `bootstrapFromQdrant` (trim-sqlite-query-and-health-overhead task 2.3):
  // a Set lookup per point instead of a `getMemoryById` query, mutated in
  // place by `hydrateBatch` as it inserts so a later page/collection in this
  // same run sees an id inserted earlier as already present.
  const existingIds = ctx.storage.sqlite.listMemoryIds();
  let scannedPoints = 0;
  let recoveredCount = 0;
  let skippedNoContent = 0;
  let skippedDeviceFilter = 0;
  let alreadyInSqlite = 0;
  const errors: string[] = [];

  for (const collectionName of collections) {
    let pageIndex = 0;
    try {
      // Paged (bound-corpus-scale-workflows tasks 1.1/1.3) rather than
      // buffering the whole collection before processing any of it, and
      // routed through the same canonical payload mapper and transactional,
      // per-page-committed hydration `bootstrapFromQdrant` uses
      // (`SqliteStore.hydrateBatch`) instead of a bespoke field-by-field
      // reconstruction — the prior hand-rolled mapping here silently
      // dropped `expires_at`, `review_due`, `access_count`, `last_operation`,
      // and `derived_from` on every recovered record, and inserted each
      // point in its own autocommit transaction (blocking, and able to
      // split `memories`/`memories_fts` state on a crash mid-collection).
      // Because each page's `hydrateBatch` call commits before the next
      // page is requested, a process interrupted partway through a
      // collection leaves every already-hydrated page's rows valid and
      // searchable, and a later `repair` invocation simply skips them via
      // `existingIds` rather than duplicating or corrupting them.
      for await (const page of ctx.storage.qdrant.scrollAllPages(collectionName)) {
        // Safe point (adopt-mcp-sdk-v2 task 5.3): the previous page's
        // `hydrateBatch` + `flushIfDirty()` has already committed.
        options?.signal?.throwIfAborted();
        pageIndex++;
        scannedPoints += page.points.length;
        logCtx.completedUnits = scannedPoints;

        const toHydrate: Array<{ id: string; payload: Record<string, unknown> }> = [];
        for (const point of page.points) {
          const content = point.payload.content as string | undefined;
          if (!content) {
            skippedNoContent++;
            continue;
          }

          const pointDeviceId = (point.payload.device_id as string) ?? null;
          if (filterDeviceId && pointDeviceId !== filterDeviceId) {
            skippedDeviceFilter++;
            continue;
          }

          if (existingIds.has(point.id)) {
            alreadyInSqlite++;
            continue;
          }

          toHydrate.push(point);
        }

        if (dryRun) {
          recoveredCount += toHydrate.length;
        } else if (toHydrate.length > 0) {
          const { hydrated, failures } = ctx.storage.sqlite.hydrateBatch(toHydrate, existingIds);
          recoveredCount += hydrated;
          for (const failure of failures) {
            errors.push(`Failed to insert ${failure.id}: ${failure.error}`);
          }
          ctx.storage.sqlite.flushIfDirty();
        }

        ctx.logger.info({
          event: 'repair_progress',
          collection: collectionName,
          page: pageIndex,
          recovered_so_far: recoveredCount,
          done: page.done,
        });
        // Total point count is not known in advance, so `total` is omitted
        // (allowed by `notifications/progress`; adopt-mcp-sdk-v2 task 5.8).
        options?.onProgress?.({ completed: scannedPoints });
      }
    } catch (err) {
      // Cancellation is not a per-collection scroll failure — propagate it
      // so `handleTool` logs `tool_cancelled` instead of continuing.
      if (options?.signal?.aborted) throw err;
      errors.push(`Failed to scroll ${collectionName}: ${(err as Error).message}`);
      continue;
    }
  }

  if (recoveredCount > 0 && !dryRun) {
    ctx.metrics.setGauge('bhgbrain_memory_count', ctx.storage.sqlite.countMemories());
  }

  return {
    dry_run: dryRun,
    all_devices: input.all_devices || filterDeviceId === undefined,
    device_id_filter: filterDeviceId ?? null,
    collections_scanned: collections.length,
    points_scanned: scannedPoints,
    already_in_sqlite: alreadyInSqlite,
    skipped_no_content: skippedNoContent,
    skipped_device_filter: filterDeviceId ? skippedDeviceFilter : undefined,
    recovered: recoveredCount,
    errors: errors.length > 0 ? errors : undefined,
  };
}

async function handleReembed(ctx: ToolContext, input: RepairInput, logCtx: ToolLogContext, options?: ToolCallOptions): Promise<unknown> {
  const activeIdentity = ctx.embedding.identity;
  const expectedIdentity = ctx.storage.getExpectedEmbeddingIdentity();
  const staleCount = ctx.storage.sqlite.countMemoriesWithStaleEmbeddingStamp(activeIdentity, input.include_legacy);

  if (input.dry_run) {
    return {
      mode: 're-embed',
      dry_run: true,
      active_identity: activeIdentity,
      expected_identity: expectedIdentity,
      include_legacy: input.include_legacy,
      would_re_embed: staleCount,
    };
  }

  const result = await ctx.storage.reembedMismatchedVectors({
    includeLegacy: input.include_legacy,
    batchSize: input.batch_size,
    logger: ctx.logger,
    signal: options?.signal,
    onProgress: (completed) => {
      logCtx.completedUnits = completed;
      options?.onProgress?.({ completed, total: staleCount });
    },
  });

  ctx.metrics.setGauge('bhgbrain_memory_count', ctx.storage.sqlite.countMemories());

  return {
    mode: 're-embed',
    dry_run: false,
    active_identity: activeIdentity,
    include_legacy: input.include_legacy,
    updated: result.updated,
    failed: result.failed,
    remaining: result.remaining,
    bound_reached: result.boundReached,
    converged: result.converged,
  };
}

async function handleRepairReconcile(ctx: ToolContext, input: RepairInput, logCtx: ToolLogContext, options?: ToolCallOptions): Promise<unknown> {
  const unsyncedCount = ctx.storage.sqlite.countUnsyncedVectors();

  if (input.dry_run) {
    return {
      mode: 'reconcile',
      dry_run: true,
      unsynced_vectors: unsyncedCount,
    };
  }

  // Verify-and-flip first (fix-vector-sync-flag-and-collection-cleanup,
  // BIG-929): rows whose vector already exists in Qdrant with a matching
  // checksum/stamp only need their stale `vector_synced` flag flipped — no
  // embedding provider call. Rows still unsynced afterwards genuinely lack
  // a vector and go through the bounded rebuild pass. Both passes share one
  // budget (BIG-1543), and verification is capped at half of it (BIG-1544)
  // so the rebuild pass always receives a slice: rows the verification pass
  // could not confirm get rebuilt in the same run instead of leaving the
  // whole budget to stamp reads that will re-run identically on the next
  // call.
  const reconcileStartedAt = Date.now();
  const flags = await ctx.storage.reconcileVectorSyncFlags({
    batchSize: input.batch_size,
    timeoutMs: RECONCILE_VERIFY_TIMEOUT_MS,
    maxBatches: RECONCILE_VERIFY_MAX_BATCHES,
    signal: options?.signal,
    onProgress: (completed) => {
      logCtx.completedUnits = completed;
      options?.onProgress?.({ completed, total: unsyncedCount });
    },
  });
  const rebuildTimeoutMs = Math.max(
    0,
    RECONCILE_REBUILD_TIMEOUT_MS - (Date.now() - reconcileStartedAt),
  );
  const result = await ctx.storage.reconcileVectorsFromSqlite({
    batchSize: input.batch_size,
    timeoutMs: rebuildTimeoutMs,
    maxBatches: RECONCILE_REBUILD_MAX_BATCHES,
    signal: options?.signal,
    onProgress: (completed) => {
      logCtx.completedUnits = flags.checked + completed;
      options?.onProgress?.({ completed: flags.checked + completed, total: unsyncedCount });
    },
  });

  return {
    mode: 'reconcile',
    dry_run: false,
    verified: flags.confirmed,
    re_embedded: result.reconciled,
    // Rows whose stamp read failed stay unsynced and are retried by the
    // rebuild pass above, so its `failed` already covers them — adding
    // `flags.failed` here would report a rebuilt row as failed (or count a
    // row that failed both passes twice).
    failed: result.failed,
    remaining: result.remaining,
    bound_reached: flags.boundReached || result.boundReached,
  };
}
