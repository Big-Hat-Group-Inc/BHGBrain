import { z } from 'zod';
import type { BrainConfig } from '../config/index.js';
import type { MetricsCollector } from '../health/metrics.js';
import type { CircuitBreaker } from '../resilience/index.js';
import {
  executeLlmRequest,
  extractChatMessageContent,
  requireApiKey,
  resolveLlmBaseUrl,
  resolveLlmRetryConfig,
} from '../llm/client.js';
import { getEntraTokenProvider, type LlmTokenProvider } from '../llm/token-provider.js';

// A single recall candidate as offered to the rerank provider: only the
// fields the LLM needs to judge relevance, never the full SearchResult (no
// scores, tags, or metadata leak into the prompt).
export interface RerankCandidate {
  id: string;
  text: string;
}

/**
 * Mirrors `EmbeddingProvider`'s shape (`src/embedding/index.ts:25-35`): a
 * small interface so `SearchService` depends on an abstraction, not a
 * concrete HTTP client, and so tests can substitute a stub. `score` never
 * throws away request identity — every entry in the returned `Map` is keyed
 * by the candidate `id` the caller supplied.
 */
export interface RerankProvider {
  readonly provider: string;
  /**
   * Scores each candidate's relevance to `query` in `[0, 1]`. The returned
   * `Map` may omit candidates the underlying response didn't score (or
   * scored with an id the caller never requested) — callers must keep such
   * candidates at their pre-rerank score rather than treating absence as a
   * zero score. Rejects (never resolves to a partial/garbage `Map`) on
   * network error, timeout, a non-2xx response, or a response that fails
   * JSON parsing / schema validation.
   */
  score(query: string, candidates: RerankCandidate[]): Promise<Map<string, number>>;
}

function isMissingCredentialError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('Missing environment variable: ');
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

const RerankResponseSchema = z.object({
  scores: z.array(z.object({ id: z.string(), score: z.number() })),
});

const RERANK_SYSTEM_PROMPT =
  'You are a relevance-scoring assistant. You will receive a JSON object with a "query" ' +
  'string and a "candidates" array of {"id", "text"} objects. For each candidate, judge how ' +
  'relevant its text is to answering or satisfying the query, on a scale from 0 (irrelevant) ' +
  'to 1 (highly relevant). Respond with a JSON object of the exact shape ' +
  '{"scores": [{"id": "...", "score": 0.0}, ...]} containing exactly one entry per candidate, ' +
  'in any order. Do not include any other text.';

/**
 * One batched chat-completions call per `score()` invocation, reusing the
 * `fetch`-based HTTP pattern already established by
 * `OpenAIEmbeddingProvider.requestEmbeddings` (`src/embedding/index.ts:87-105`)
 * and `LLMQueryExpansionProvider.callChatCompletion`
 * (`src/search/query-expansion.ts:205-253`): same header shape, same
 * circuit-breaker-wrapped `fetch`, an `AbortController` timeout bounded by
 * `config.search.rerank.timeout_ms`, no new npm dependency.
 */
export class OpenAiRerankProvider implements RerankProvider {
  readonly provider = 'openai';
  // Exactly one of apiKey (api-key mode) / tokenProvider (llm.auth "entra")
  // is set; entra mode never reads the rerank key env var.
  private readonly apiKey: string | undefined;
  private readonly tokenProvider: LlmTokenProvider | undefined;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;
  private readonly retry: ReturnType<typeof resolveLlmRetryConfig>;

  constructor(
    config: BrainConfig,
    private readonly breaker?: CircuitBreaker,
    private readonly metrics?: MetricsCollector,
    tokenProvider?: LlmTokenProvider,
  ) {
    this.model = config.search.rerank.model;
    this.timeoutMs = config.search.rerank.timeout_ms;
    if (config.llm?.auth === 'entra') {
      // add-entra-auth-for-foundry: the boundary authenticates with the
      // managed-identity token; the (deliberately unfallback'd) rerank key
      // env var is not read.
      this.tokenProvider = tokenProvider ?? getEntraTokenProvider(config.entra);
    } else {
      // No OPENAI_API_KEY fallback — documented, deliberate: reranking is a
      // separately-keyed opt-in that never silently consumes the embedding or
      // extraction key/budget (README.md "Environment Variables").
      this.apiKey = requireApiKey(config.search.rerank.model_env);
    }
    this.baseUrl = resolveLlmBaseUrl(config.llm?.base_url);
    this.retry = resolveLlmRetryConfig(config.llm?.retry);
  }

  async score(query: string, candidates: RerankCandidate[]): Promise<Map<string, number>> {
    const start = Date.now();
    try {
      const raw = await this.callChatCompletion(query, candidates);
      return this.parseAndValidate(raw, candidates);
    } finally {
      this.metrics?.recordHistogram('search_rerank_ms', Date.now() - start);
    }
  }

  // unify-llm-client-boundaries task 2.3: routed through the shared
  // OpenAI-compatible request executor — same base URL resolution,
  // deadline-through-body-parse coverage, HTTP/network classification, and
  // capped-jitter retry as every other migrated chat feature. The breaker
  // now wraps the whole retry loop (one outcome per `score()` call).
  // `parseAndValidate`'s own JSON.parse + schema check of the inner content
  // is unchanged from before this migration.
  private async callChatCompletion(query: string, candidates: RerankCandidate[]): Promise<string> {
    // Entra mode: no caller-built Authorization header — the boundary sets
    // the bearer token per attempt from the token provider.
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey !== undefined) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return executeLlmRequest({
      url: `${this.baseUrl}/chat/completions`,
      headers,
      body: {
        model: this.model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: RERANK_SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify({ query, candidates }) },
        ],
      },
      timeoutMs: this.timeoutMs,
      retry: this.retry,
      breaker: this.breaker,
      useBreaker: this.breaker !== undefined,
      errorPrefix: 'Rerank',
      tokenProvider: this.tokenProvider,
      parseResponse: async response => extractChatMessageContent(response, 'Rerank'),
    });
  }

  // Parses/validates the raw chat-completions message content and narrows it
  // to a `Map` keyed only by ids the caller actually requested — a candidate
  // the LLM invents an id for is silently dropped, never trusted. A JSON
  // parse failure or schema mismatch rejects the whole call (task 5.1:
  // "rejects on ... malformed JSON") rather than returning a partial map, so
  // the caller (`SearchService.rerank`) can distinguish "the provider is
  // broken, fall back entirely" from "the provider scored some candidates
  // but not others" (task 2.4's partial-response case, which stays inside a
  // successfully-resolved `Map`).
  private parseAndValidate(raw: string, candidates: RerankCandidate[]): Map<string, number> {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error('Rerank API response was not valid JSON');
    }

    const result = RerankResponseSchema.safeParse(json);
    if (!result.success) {
      throw new Error('Rerank API response failed schema validation');
    }

    const validIds = new Set(candidates.map(c => c.id));
    const scores = new Map<string, number>();
    for (const entry of result.data.scores) {
      if (!validIds.has(entry.id)) continue;
      scores.set(entry.id, clamp01(entry.score));
    }
    return scores;
  }
}

/**
 * Degraded rerank provider returned when reranking is enabled but no usable
 * API key resolved. Mirrors `DegradedEmbeddingProvider`
 * (`src/embedding/index.ts:127-152`): allows the server to start, and
 * `score()` always rejects so the caller's existing degrade-on-error path
 * (`SearchService.rerank`) handles it without a separate code path.
 */
export class DegradedRerankProvider implements RerankProvider {
  readonly provider: string;
  readonly degraded = true;

  constructor(config: BrainConfig) {
    this.provider = config.search.rerank.provider;
  }

  async score(): Promise<Map<string, number>> {
    throw new Error('Rerank provider is unavailable: missing API credentials');
  }
}

export function createRerankProvider(
  config: BrainConfig,
  options?: { breaker?: CircuitBreaker; metrics?: MetricsCollector; tokenProvider?: LlmTokenProvider },
): RerankProvider {
  switch (config.search.rerank.provider) {
    case 'openai':
      try {
        return new OpenAiRerankProvider(config, options?.breaker, options?.metrics, options?.tokenProvider);
      } catch (error) {
        if (isMissingCredentialError(error)) {
          return new DegradedRerankProvider(config);
        }
        throw error;
      }
    default: {
      const unsupported: never = config.search.rerank.provider;
      throw new Error(`Unknown rerank provider: ${unsupported as string}`);
    }
  }
}

/**
 * Emits a structured startup warning when reranking is enabled but resolved
 * to the degraded provider (missing credentials) — mirrors
 * `warnIfEmbeddingDegraded`/`warnIfQueryExpansionDegraded`, honoring the
 * project's "no silent degradation" rule instead of leaving the condition to
 * surface only at the first `recall` call.
 */
export function warnIfRerankDegraded(
  provider: RerankProvider,
  config: BrainConfig,
  logger: { warn: (obj: Record<string, unknown>) => void },
): void {
  if (config.search.rerank.enabled && provider instanceof DegradedRerankProvider) {
    logger.warn({
      event: 'rerank_degraded_startup',
      provider: config.search.rerank.provider,
      reason: 'missing rerank provider credentials',
    });
  }
}

export interface RerankBootstrapResult {
  rerank: RerankProvider | undefined;
  /**
   * The breaker to register in `HealthService`'s breakers map, or `undefined`
   * when reranking is disabled or resolved to `DegradedRerankProvider` — an
   * unreachable or turned-off feature must not be able to degrade aggregate
   * health (add-opt-in-rerank-stage design.md "Bootstrap wiring").
   */
  healthBreaker: CircuitBreaker | undefined;
}

/**
 * `src/index.ts` bootstrap wiring for the opt-in rerank stage, extracted so
 * it is unit-testable without instantiating the rest of `main()`'s
 * dependency graph (task 5.6): a provider is constructed only when
 * `search.rerank.enabled`, and the breaker is surfaced for health tracking
 * only when a live (non-degraded) provider actually came back.
 */
export function resolveRerankBootstrap(
  config: BrainConfig,
  options: {
    breaker: CircuitBreaker;
    metrics?: MetricsCollector;
    logger: { warn: (obj: Record<string, unknown>) => void };
    tokenProvider?: LlmTokenProvider;
  },
): RerankBootstrapResult {
  const rerank = config.search.rerank.enabled
    ? createRerankProvider(config, { breaker: options.breaker, metrics: options.metrics, tokenProvider: options.tokenProvider })
    : undefined;
  if (rerank) {
    warnIfRerankDegraded(rerank, config, options.logger);
  }
  return {
    rerank,
    healthBreaker: rerank instanceof OpenAiRerankProvider ? options.breaker : undefined,
  };
}
