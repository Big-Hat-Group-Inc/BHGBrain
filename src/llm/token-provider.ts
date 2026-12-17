import { ManagedIdentityCredential, type TokenCredential } from '@azure/identity';

/**
 * Microsoft Entra (managed identity) token provider for Azure AI Foundry
 * calls (add-entra-auth-for-foundry). The shared request boundary
 * (`src/llm/client.ts`) consumes this: in `entra` auth mode the boundary
 * resolves a token per attempt and sets `Authorization: Bearer <token>`
 * itself, so no feature ever handles a raw token. Implementations must
 * guarantee the returned token is unexpired (refreshing ahead of expiry), so
 * a request is never sent with a stale token — see `EntraTokenProvider`.
 */
export interface LlmTokenProvider {
  getToken(): Promise<string>;
}

/**
 * How long before the token's true expiry a refresh begins. The Azure-native
 * spike (question 7) and Microsoft guidance both treat five minutes as a
 * comfortable window: it absorbs IMDS/AAD latency spikes without refreshing
 * on every request. Constructor-overridable so tests can drive expiry with a
 * fake clock.
 */
export const DEFAULT_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

/**
 * Caching token provider over an Azure Identity `TokenCredential` (in
 * production a `ManagedIdentityCredential`). Contract:
 *
 * - A cached token is served while `now < expiresOnTimestamp - margin`
 *   ("refreshed before it expires": callers crossing the margin trigger a
 *   refresh while the old token is still valid, so no request fails solely
 *   because the previous token expired, and an expired token is never
 *   returned).
 * - Concurrent callers needing a refresh share one in-flight fetch instead
 *   of stampeding the identity endpoint.
 * - A failed refresh leaves the cache untouched and rejects: the previous
 *   token is still served until it truly expires, then calls fail fast.
 *
 * `credential`/`now` are injected so tests can substitute a fake credential
 * and clock — no test touches IMDS or `@azure/identity`.
 */
export class EntraTokenProvider implements LlmTokenProvider {
  private cached: CachedToken | null = null;
  private inflight: Promise<string> | null = null;

  constructor(
    private readonly credential: TokenCredential,
    private readonly scope: string,
    private readonly refreshMarginMs: number = DEFAULT_TOKEN_REFRESH_MARGIN_MS,
    private readonly now: () => number = Date.now,
  ) {}

  getToken(): Promise<string> {
    const cached = this.cached;
    if (cached && this.now() < cached.expiresAtMs - this.refreshMarginMs) {
      return Promise.resolve(cached.token);
    }
    if (!this.inflight) {
      this.inflight = this.fetchToken().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async fetchToken(): Promise<string> {
    const result = await this.credential.getToken(this.scope);
    if (!result || typeof result.token !== 'string' || result.token.length === 0) {
      throw new Error('Entra credential returned an empty token');
    }
    this.cached = { token: result.token, expiresAtMs: result.expiresOnTimestamp };
    return result.token;
  }
}

/**
 * The subset of the resolved `entra` config section the provider factory
 * needs (decoupled from `BrainConfig` so the provider stays unit-testable
 * with a hand-rolled config object).
 */
export interface EntraIdentityConfig {
  /** Token scope, e.g. `https://cognitiveservices.azure.com/.default`. */
  scope: string;
  /** Client ID of a user-assigned managed identity; null = system-assigned. */
  client_id: string | null;
}

/**
 * Builds the production provider: a `ManagedIdentityCredential` (the
 * user-assigned identity's client ID passed explicitly, per the Azure
 * Identity contract) behind the caching `EntraTokenProvider`.
 */
export function createEntraTokenProvider(config: EntraIdentityConfig): LlmTokenProvider {
  // ManagedIdentityCredential overloads: the plain string form requires a
  // client ID, so the system-assigned case goes through the options form.
  return new EntraTokenProvider(
    new ManagedIdentityCredential({ clientId: config.client_id ?? undefined }),
    config.scope,
  );
}

// Process-wide provider memo, keyed by `client_id|scope`. Every feature and
// the embedding provider share one identity and scope, and entailment
// resolves credentials per call, so a single shared cache avoids a token
// fetch per entailment/distillation call. The table is keyed purely by
// config values and holds no request state — safe to share across server
// instances, unlike per-request limiter state. Tests that need control pass
// an explicit provider instead of calling this.
const providerCache = new Map<string, LlmTokenProvider>();

export function getEntraTokenProvider(config: EntraIdentityConfig): LlmTokenProvider {
  const key = `${config.client_id ?? ''}|${config.scope}`;
  let provider = providerCache.get(key);
  if (!provider) {
    provider = createEntraTokenProvider(config);
    providerCache.set(key, provider);
  }
  return provider;
}
