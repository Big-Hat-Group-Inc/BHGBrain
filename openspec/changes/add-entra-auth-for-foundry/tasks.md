# add-entra-auth-for-foundry — tasks

## 1. Token provider and config

- [x] 1.1 Add `@azure/identity` to `package.json` dependencies (`^4.14.1`; its `engines.node >=22` matches the repo floor).
- [x] 1.2 Config schema (`src/config/index.ts`): `embedding.azure.auth` (`z.enum(['api-key','entra']).default('api-key')`), `llm.auth` (same enum/default), and a top-level `entra` section (`scope` default `https://cognitiveservices.azure.com/.default`, `client_id` nullable default null) with `.strict().prefault({})`.
- [x] 1.3 New `src/llm/token-provider.ts`: `LlmTokenProvider` support types, `EntraTokenProvider` (cache until `expiresOnTimestamp - refreshMarginMs`, dedupe concurrent refreshes, failed refresh leaves cache untouched and rejects), built on a `ManagedIdentityCredential` with the user-assigned client ID passed explicitly; memoized `getEntraTokenProvider(client_id, scope)` factory plus `createEntraTokenProvider` for explicit construction.

## 2. Shared request boundary

- [x] 2.1 `src/llm/client.ts`: `tokenProvider?: LlmTokenProvider` option on `LlmRequestOptions` and `LlmSingleRequestOptions`; each attempt resolves a fresh token and sets `Authorization: Bearer <token>` itself, overriding any caller-supplied Authorization header.
- [x] 2.2 Token-acquisition failures classify by Azure error `statusCode` (429/5xx retryable, other 4xx/non-status non-retryable) into `LlmRequestError`s whose bounded message can never contain a token, key, or authorization header (`executeSingleLlmRequest` throws a plain sanitized Error).

## 3. Embeddings

- [x] 3.1 `AzureFoundryEmbeddingProvider` (`src/embedding/azure-foundry.ts`): `entra` mode sends no `api-key` header and passes the token provider through both the batched request path and the single-shot health probe; `api-key` mode byte-identical behaviour; constructor accepts an optional token-provider override (defaults to the memoized factory).
- [x] 3.2 `createEmbeddingProvider` (`src/embedding/index.ts`) threads an optional `tokenProvider` through. A missing/failed identity constructs normally and fails at request/probe time — no startup crash, `embedding` health `degraded`.

## 4. Chat features

- [x] 4.1 `llm.auth: "entra"` switches extraction, summarization, query expansion, rerank, entailment, and distillation to the token provider: the per-feature key env var is not read, no `Authorization` header is built by the feature, and the boundary supplies the bearer token. Default `api-key` mode unchanged (including the rerank no-fallback rule).
- [x] 4.2 Each feature accepts an explicit token-provider override for tests (constructor param or factory option).

## 5. Tests

- [x] 5.1 `src/llm/token-provider.test.ts`: caching, refresh-before-expiry with a fake clock/credential (no expired token ever served, no failure in between), concurrent dedupe, failed refresh keeps the previous token cached.
- [x] 5.2 `src/llm/client.test.ts`: tokenProvider sets/overrides the Authorization header per attempt; token-acquisition failure classification and sanitized messages; single-shot path.
- [x] 5.3 `src/config/index.test.ts`: defaults (`auth: "api-key"`, `entra.scope`, `client_id: null`) and rejection of unknown enum values.
- [x] 5.4 `src/embedding/azure-foundry.test.ts`: entra mode sends `Authorization: Bearer <token>`, no `api-key` header, no key env var required; health probe returns false on token failure; api-key mode unchanged.
- [x] 5.5 Chat features: at least extraction and rerank prove the entra path end-to-end against a mocked fetch (no key read, bearer token sent) — representative coverage for the shared pattern; the other four keep their existing api-key tests green.

## 6. Provisioning scripts

- [x] 6.1 `Deploy-AzureFoundry.ps1`: `-ManagedIdentityPrincipalId` (GUID-validated, idempotent `Cognitive Services OpenAI User` at account scope), `-ChatModel`/`-ChatModelVersion`/`-ChatCapacity` (optional chat deployment, name == model), `-DisableKeyAuth` (account `disableLocalAuth`, config written with `entra` mode, no key persisted, chat wiring guidance printed).
- [x] 6.2 `Set-BhgBrainAzureConfig.ps1`: `-AuthMode api-key|entra` writes `embedding.azure.auth` and only persists the key for `api-key`.
- [x] 6.3 Syntax-check both scripts with `pwsh` (no Azure sign-in available here; a live run is a manual check).

## 7. Docs

- [x] 7.1 `README.md`: config reference (`llm.auth`, `embedding.azure.auth`, `entra` section), environment-variable table (key not required in entra mode), a short "Azure Entra ID (managed identity)" subsection, Outbound AI Request Policy mention.
- [x] 7.2 Mirror 7.1 in `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md`.
- [x] 7.3 `.env.example` and `AGENTS.md` document the new mode.
- [x] 7.4 `scripts/azure/README.md`: new script parameters and keyless flow; `AzureFoundrySpec.md` out-of-scope note marked superseded for `entra` mode; `AzureNativeSpec.md` spike question 7 answer recorded.

## 8. Release

- [x] 8.1 `npm run lint` (tsc src + tests, eslint) and `npm test` green; `npm ci` reproduces the lockfile.
- [x] 8.2 Version bump (minor) via `npm version` in a clean-tree release commit mentioning BIG-1281.
