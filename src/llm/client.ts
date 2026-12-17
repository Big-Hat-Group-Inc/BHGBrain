import type { CircuitBreaker } from '../resilience/index.js';
import type { LlmTokenProvider } from './token-provider.js';

/**
 * Shared OpenAI-compatible chat/embedding request boundary
 * (unify-llm-client-boundaries). Before this module, embedding had its own
 * timeout/retry/classification helper (`src/embedding/request.ts`, now
 * removed) while extraction, reranking, summarization, query expansion,
 * entailment, and distillation each built a bare `fetch` + `AbortController`
 * by hand — with inconsistent timeouts, no retry, no status classification,
 * and (critically) an abort deadline that stopped covering the response once
 * headers arrived, so a provider that stalled mid-body never tripped a
 * breaker. Every one of those call sites now goes through
 * `executeLlmRequest` below, which owns the complete attempt lifecycle: the
 * abort timer stays armed through token resolution (entra mode), `fetch`,
 * body consumption, and the caller's own response validator, and only clears
 * in `finally` once all of that has settled — so a post-header stall aborts
 * and is recorded as a breaker failure, not a silent breaker success. See
 * design.md Decision #1.
 */

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/** Sane fallback for callers constructed from a hand-rolled (non-Zod-parsed)
 * config, e.g. unit tests that build a `BrainConfig`-shaped object without a
 * `llm` section. Real configs always populate `config.llm.retry` via the
 * schema's `prefault({})`, with these exact numbers. */
export const DEFAULT_LLM_RETRY: LlmRetryConfig = {
  maxAttempts: 3,
  backoffMs: 200,
  maxBackoffMs: 2000,
};

export type LlmErrorCode =
  | 'rate_limited'
  | 'server_error'
  | 'client_error'
  | 'timeout'
  | 'network_error'
  | 'invalid_response';

/**
 * A classified, retryability-preserving failure from `executeLlmRequest`.
 * Every feature adapter can rely on `.retryable` and `.code` reflecting the
 * *original* cause (HTTP status, abort, network error, or the caller's own
 * response validator) rather than a generic re-wrapped error — see design.md
 * Decision #6 ("Preserve original classified errors at feature boundaries").
 */
export class LlmRequestError extends Error {
  constructor(
    message: string,
    public readonly code: LlmErrorCode,
    public readonly retryable: boolean,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'LlmRequestError';
  }
}

export interface LlmRetryConfig {
  maxAttempts: number;
  backoffMs: number;
  maxBackoffMs: number;
}

export interface LlmRequestOptions<T> {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  retry: LlmRetryConfig;
  breaker?: CircuitBreaker;
  useBreaker: boolean;
  // Human-readable feature/provider name used to attribute classified error
  // messages, e.g. "Rerank", "Azure embeddings", "Entailment check".
  errorPrefix: string;
  /**
   * add-entra-auth-for-foundry: optional Microsoft Entra token provider.
   * When set, the boundary resolves a token on *every attempt* and sets
   * `Authorization: Bearer <token>` itself, overriding any Authorization
   * header the caller supplied — callers in entra mode pass only their
   * non-credential headers. Resolving per attempt (the provider caches, so
   * this is cheap) means a retry that outlives a token's remaining lifetime
   * picks up a refreshed token instead of re-sending an expired one.
   * Acquisition is bounded by the same per-attempt deadline as the request
   * itself: a stalled identity endpoint rejects as a retryable `timeout`
   * instead of pending forever.
   */
  tokenProvider?: LlmTokenProvider;
  /**
   * Parses and validates a successful (2xx) response's body, returning the
   * feature-specific typed result. Runs inside the same deadline and (when
   * `useBreaker`) the same breaker call as the rest of the attempt — a
   * validator that throws (including because the deadline aborted mid-read)
   * counts as a failed attempt, not a successful one.
   */
  parseResponse: (response: Response) => Promise<T>;
}

export interface LlmSingleRequestOptions {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  /** Same contract as `LlmRequestOptions.tokenProvider`, for health probes. */
  tokenProvider?: LlmTokenProvider;
}

/**
 * Resolves a feature's API key: the feature-specific env var name, optionally
 * falling back to `OPENAI_API_KEY` when that documented fallback applies
 * (extraction, query expansion, summarization, entailment, distillation) —
 * never for reranking, which is deliberately unfallback'd (README.md
 * "Environment Variables": "no fallback to OPENAI_API_KEY"). See design.md
 * Decision #3 and task 1.2.
 */
export function resolveApiKey(envVarName: string, options?: { fallbackToOpenAI?: boolean }): string | undefined {
  const primary = process.env[envVarName];
  if (primary) return primary;
  return options?.fallbackToOpenAI ? process.env.OPENAI_API_KEY : undefined;
}

/** Like `resolveApiKey`, but throws the documented `Missing environment
 * variable: <name>` error (matching every provider constructor's existing
 * message) instead of returning `undefined`. */
export function requireApiKey(envVarName: string, options?: { fallbackToOpenAI?: boolean }): string {
  const key = resolveApiKey(envVarName, options);
  if (!key) {
    throw new Error(`Missing environment variable: ${envVarName}`);
  }
  return key;
}

export function resolveLlmBaseUrl(baseUrl: string | undefined): string {
  return baseUrl && baseUrl.length > 0 ? baseUrl : DEFAULT_BASE_URL;
}

export function resolveLlmRetryConfig(
  configRetry: { max_attempts: number; backoff_ms: number; max_backoff_ms: number } | undefined,
): LlmRetryConfig {
  return configRetry
    ? { maxAttempts: configRetry.max_attempts, backoffMs: configRetry.backoff_ms, maxBackoffMs: configRetry.max_backoff_ms }
    : DEFAULT_LLM_RETRY;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Extracts an HTTP status code from an Azure Identity error when it carries
 * one (AAD/IMDS failures surface as `RestError`-shaped objects with
 * `statusCode`), walking the `cause` chain to find it: the pinned
 * `ManagedIdentityCredential` wraps endpoint failures in a
 * `CredentialUnavailableError` with the original error preserved as `cause`,
 * and the outer wrapper carries no `statusCode` of its own — a wrapped
 * 429/5xx must still classify as transient (BIG-1303). `undefined` for
 * shapeless errors such as a bare `CredentialUnavailableError` (no managed
 * identity endpoint in this environment). The walk is cycle-guarded so a
 * self-referential `cause` can never loop.
 */
function tokenErrorStatusCode(err: unknown): number | undefined {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if ('statusCode' in current) {
      const statusCode = (current as { statusCode?: unknown }).statusCode;
      if (typeof statusCode === 'number') return statusCode;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Classifies a token-acquisition failure (add-entra-auth-for-foundry) into a
 * retryability-preserving `LlmRequestError`, mirroring the HTTP retry policy:
 * 429 and 5xx are transient (the identity endpoint or AAD hiccuped), other
 * 4xx (bad request, identity without the role) and shapeless errors (no
 * managed identity here at all) are permanent — retrying cannot fix them.
 *
 * Sanitization guarantee: acquisition failed *before* any credential existed,
 * and only the error's own text is included, bounded — no token, API key, or
 * authorization header can appear in the message (and headers are never
 * logged).
 */
function toTokenAcquisitionError(err: unknown, errorPrefix: string): LlmRequestError {
  const status = tokenErrorStatusCode(err);
  const message = `${errorPrefix} Entra token acquisition failed: ${errorMessage(err).slice(0, 200)}`;
  if (status === 429) {
    return new LlmRequestError(message, 'rate_limited', true, status);
  }
  if (typeof status === 'number' && status >= 500 && status < 600) {
    return new LlmRequestError(message, 'server_error', true, status);
  }
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new LlmRequestError(message, 'client_error', false, status);
  }
  return new LlmRequestError(message, 'client_error', false);
}

/**
 * Races `promise` against `signal`: rejects with `onAbort()` the moment the
 * signal fires (or immediately if it already has), bounding work whose
 * underlying API takes no `AbortSignal` — here `LlmTokenProvider.getToken()`.
 * The abandoned promise stays observed, so a late rejection from the stalled
 * operation can never surface as an unhandled rejection.
 */
function withAbortDeadline<T>(promise: Promise<T>, signal: AbortSignal, onAbort: () => Error): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(onAbort());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbortEvent = () => reject(onAbort());
    signal.addEventListener('abort', onAbortEvent, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbortEvent);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbortEvent);
        reject(err);
      },
    );
  });
}

/**
 * Resolves a token bounded by the attempt deadline. The provider's
 * `getToken()` takes no signal, so without the race a slow or stalled
 * identity endpoint would keep the attempt pending past `timeoutMs` and the
 * retry loop could never start; the stall instead surfaces as the same
 * retryable `timeout` classification as an aborted `fetch`.
 */
async function resolveToken(
  tokenProvider: LlmTokenProvider,
  errorPrefix: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  const timeoutError = new LlmRequestError(
    `${errorPrefix} Entra token acquisition timed out after ${timeoutMs}ms`,
    'timeout',
    true,
  );
  try {
    return await withAbortDeadline(tokenProvider.getToken(), signal, () => timeoutError);
  } catch (err) {
    if (err === timeoutError) throw err;
    throw toTokenAcquisitionError(err, errorPrefix);
  }
}

/**
 * The headers actually sent: in entra mode the boundary owns the
 * `Authorization` header and overrides whatever the caller supplied, so a
 * stale caller-built credential header can never leak through.
 */
async function resolveRequestHeaders<T>(options: LlmRequestOptions<T>, signal: AbortSignal): Promise<Record<string, string>> {
  if (!options.tokenProvider) {
    return options.headers;
  }
  const token = await resolveToken(options.tokenProvider, options.errorPrefix, signal, options.timeoutMs);
  return { ...options.headers, Authorization: `Bearer ${token}` };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * Parses a `Retry-After` header (seconds, or an HTTP-date) into milliseconds.
 * Returns `null` for a missing/invalid/unparseable header rather than
 * throwing — an untrusted provider header must never crash the request path.
 */
export function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (trimmed === '') return null;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? seconds * 1000 : null;
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return null;
  return Math.max(0, dateMs - Date.now());
}

/**
 * Classifies a non-2xx response into a retryable/non-retryable
 * `LlmRequestError`, reading (and bounding) the body for the error message.
 * Retry policy (design.md Decision #4): 429 and 408 are always retryable;
 * 500/502/503/504 ("selected 5xx" — transient/overload signals) are
 * retryable; every other 5xx (e.g. 501 Not Implemented, 505) and every other
 * 4xx (400/401/403/404/422/...) are permanent — retrying cannot fix bad
 * credentials, a bad payload, or an endpoint that fundamentally doesn't
 * support the request.
 */
async function classifyHttpError(response: Response, errorPrefix: string): Promise<LlmRequestError> {
  const status = response.status;
  const bodyText = await response.text().catch(() => '');
  const message = `${errorPrefix} API error ${status}: ${bodyText.slice(0, 200)}`;

  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    return new LlmRequestError(message, 'rate_limited', true, status, retryAfterMs ?? undefined);
  }
  if (status === 408) {
    return new LlmRequestError(message, 'timeout', true, status);
  }
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    return new LlmRequestError(message, 'server_error', true, status, retryAfterMs ?? undefined);
  }
  if (status >= 500 && status < 600) {
    return new LlmRequestError(message, 'server_error', false, status);
  }
  return new LlmRequestError(message, 'client_error', false, status);
}

/**
 * A single bounded attempt: fetch with an `AbortController` timeout that
 * stays armed through `parseResponse` (body read + validation), no retry, no
 * classification beyond wrapping into `LlmRequestError`, no breaker. Thrown
 * errors are always `LlmRequestError` so `executeWithRetry` can inspect
 * `.retryable` uniformly.
 */
async function attemptOnce<T>(options: LlmRequestOptions<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const headers = await resolveRequestHeaders(options, controller.signal);

    let response: Response;
    try {
      response = await fetch(options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(options.body),
        signal: controller.signal,
      });
    } catch (err) {
      if (isAbortError(err)) {
        throw new LlmRequestError(`${options.errorPrefix} request timed out after ${options.timeoutMs}ms`, 'timeout', true);
      }
      throw new LlmRequestError(`${options.errorPrefix} request failed: ${errorMessage(err)}`, 'network_error', true);
    }

    if (!response.ok) {
      throw await classifyHttpError(response, options.errorPrefix);
    }

    try {
      return await options.parseResponse(response);
    } catch (err) {
      if (err instanceof LlmRequestError) throw err;
      if (isAbortError(err)) {
        throw new LlmRequestError(
          `${options.errorPrefix} request timed out after ${options.timeoutMs}ms while reading the response`,
          'timeout',
          true,
        );
      }
      // A validator failure (malformed JSON, schema mismatch, wrong
      // cardinality) is a bad provider response, not a transient condition —
      // retrying the exact same request would return the exact same
      // malformed body. Non-retryable by design (spec "Provider responses
      // SHALL be validated before use").
      throw new LlmRequestError(errorMessage(err), 'invalid_response', false);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Capped full-jitter backoff (design.md Decision #4 / spec "Retries SHALL
 * honor provider guidance and avoid synchronization"): the exponential
 * envelope `backoffMs * 2^(attempt-1)`, capped at `maxBackoffMs`, then a
 * uniform random delay in `[0, cap]` so concurrent callers don't retry in
 * lockstep. A valid `Retry-After` raises the floor to at least that delay
 * (still capped) rather than being ignored by the jitter.
 */
export function computeBackoffDelayMs(attempt: number, retry: LlmRetryConfig, retryAfterMs?: number): number {
  const exponential = retry.backoffMs * Math.pow(2, attempt - 1);
  const cap = Math.min(retry.maxBackoffMs, exponential);
  const jittered = Math.random() * cap;
  if (retryAfterMs !== undefined && retryAfterMs !== null) {
    const boundedFloor = Math.min(retryAfterMs, retry.maxBackoffMs);
    return Math.max(jittered, boundedFloor);
  }
  return jittered;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function executeWithRetry<T>(options: LlmRequestOptions<T>): Promise<T> {
  const run = async (attempt: number): Promise<T> => {
    try {
      return await attemptOnce(options);
    } catch (err) {
      const classified = err instanceof LlmRequestError
        ? err
        : new LlmRequestError(`${options.errorPrefix} request failed: ${errorMessage(err)}`, 'network_error', true);

      if (!classified.retryable || attempt >= options.retry.maxAttempts) {
        throw classified;
      }

      const delay = computeBackoffDelayMs(attempt, options.retry, classified.retryAfterMs);
      await sleep(delay);
      return run(attempt + 1);
    }
  };

  return run(1);
}

/**
 * The complete request-attempt executor (task 1.4): bounds every attempt
 * with a deadline that covers response validation, classifies HTTP/network/
 * abort failures, retries only classified-transient ones with capped
 * jittered backoff, and — when `useBreaker` and a breaker are supplied —
 * wraps the *whole* retry loop in one `breaker.execute` call, so one logical
 * operation records at most one breaker outcome regardless of how many
 * internal attempts it took (design.md Decision #1).
 */
export async function executeLlmRequest<T>(options: LlmRequestOptions<T>): Promise<T> {
  const op = () => executeWithRetry(options);
  if (options.useBreaker && options.breaker) {
    return options.breaker.execute(op);
  }
  return op();
}

/**
 * A single bounded attempt with no retry, no classification, no breaker —
 * used only for single-shot health-check probes (README.md-documented
 * "single-shot" probe contract), mirroring the old
 * `executeSingleEmbeddingRequest`.
 */
export async function executeSingleLlmRequest(options: LlmSingleRequestOptions): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs);

  // Health probes: same entra contract as the retried boundary, but failures
  // stay plain Errors (this path has no errorPrefix/classification) — the
  // embedding health probe catches everything and reports `degraded`.
  let headers = options.headers;
  if (options.tokenProvider) {
    const timeoutError = new Error(`Entra token acquisition timed out after ${options.timeoutMs}ms`);
    let token: string;
    try {
      token = await withAbortDeadline(options.tokenProvider.getToken(), controller.signal, () => timeoutError);
    } catch (err) {
      clearTimeout(timeoutId);
      if (err === timeoutError) throw err;
      throw new Error(`Entra token acquisition failed: ${errorMessage(err).slice(0, 200)}`);
    }
    headers = { ...options.headers, Authorization: `Bearer ${token}` };
  }

  return fetch(options.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(options.body),
    signal: controller.signal,
  }).finally(() => clearTimeout(timeoutId));
}

/**
 * Shared chat-completions response-body step used by every migrated chat
 * feature (extraction, rerank, summarization, query expansion, entailment,
 * distillation): parses the JSON envelope and extracts the assistant
 * message's raw string content. Each feature's own JSON.parse + schema
 * validation of *that* string happens outside this helper, unchanged from
 * before this migration — this only removes the five-times-duplicated
 * envelope-unwrapping step.
 */
export async function extractChatMessageContent(response: Response, errorPrefix: string): Promise<string> {
  const data = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
  const message = data.choices?.[0]?.message?.content;
  if (typeof message !== 'string' || message.length === 0) {
    throw new Error(`${errorPrefix} API response had no message content`);
  }
  return message;
}
