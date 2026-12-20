# add-entra-auth-for-foundry — design

## Decision #1: the token provider lives in the request boundary, one place

Every outbound model call already passes through `executeLlmRequest` (and the
single-shot `executeSingleLlmRequest` used by embedding health probes) in
`src/llm/client.ts`. The token provider is therefore an *option on the
boundary*, not a per-feature header convention: when `tokenProvider` is set,
the boundary resolves a token on every attempt and sets
`Authorization: Bearer <token>` itself, overriding whatever credential header
the caller supplied. Features keep building their existing headers in
`api-key` mode and simply stop adding an `Authorization` header (and stop
resolving their key) in `entra` mode.

Resolving per *attempt* (not once per logical call) means a retry that runs
past a token's remaining lifetime picks up a refreshed token instead of
re-sending an expired one.

## Decision #2: caching/refresh contract of the token provider

`EntraTokenProvider` wraps a `@azure/identity` `TokenCredential`
(`ManagedIdentityCredential`, with the user-assigned identity's client ID
passed explicitly) and keeps at most one cached token:

- served from cache while `now < expiresOnTimestamp - refreshMarginMs`
  (default margin 5 minutes),
- refreshed otherwise, with concurrent calls deduplicated onto one in-flight
  fetch,
- a failed refresh leaves the cache untouched and rejects — callers see a
  classified failure; they never receive an expired token, satisfying
  "refreshed before it expires, with no failed request in between".

The margin is a constructor parameter so tests can drive expiry with a fake
clock and a fake `TokenCredential`; no test touches IMDS or `@azure/identity`.

## Decision #3: shared, memoized provider per identity configuration

Both the embedding provider and the six chat features need the *same*
identity and scope, and entailment resolves credentials per call. A memoized
factory (`getEntraTokenProvider`, keyed by `client_id|scope`) gives the
process one token cache without threading new wiring through `context.ts`;
every construction site accepts an explicit `tokenProvider` override so tests
inject a stub. The memo table is keyed by config values only — it holds no
request state, unlike the rate-limiter buckets the codebase avoids sharing.

## Decision #4: config shape

- `embedding.azure.auth: "api-key" | "entra"` (default `"api-key"`). In
  `entra` mode `api_key_env` is not read and `requireApiKey` never runs, so a
  keyless install starts with no key env var at all.
- `llm.auth: "api-key" | "entra"` (default `"api-key"`) — one switch for all
  six chat features, symmetric with the embedding switch, since they all
  target the shared `llm.base_url`.
- Top-level `entra: { scope, client_id }` shared by both modes of use.
  `scope` defaults to `https://cognitiveservices.azure.com/.default`: the
  Azure-native spike (question 7) confirmed this is the scope the
  `<resource>.openai.azure.com/openai/v1` endpoint accepts for embedding and
  chat calls made keyless; Microsoft's keyless guide names
  `https://ai.azure.com/.default`, which is the scope for Foundry
  project-scoped inference endpoints (`*.services.ai.azure.com`), not the
  per-resource endpoint BHGBrain builds. `client_id: null` (default) means the
  system-assigned identity.

## Decision #5: error sanitization and failure classification

Token acquisition happens before any request bytes carry a credential, so a
failure message cannot contain a token by construction; for defense in depth
the boundary never logs or embeds request headers, and the classified message
is bounded (200 chars) like provider error bodies. Acquisition failures
classify by the underlying Azure error's `statusCode` when present
(429/5xx retryable, other 4xx permanent, no status = non-retryable) so a
transient IMDS/AAD blip retries while a missing identity or missing role
fails fast. Through the embedding provider these surface as the existing
`EMBEDDING_UNAVAILABLE` taxonomy; health probes catch everything and report
`degraded`, so a missing or failed identity never crashes the server.

## Decision #6: provisioning script behaviour

`Deploy-AzureFoundry.ps1` stays idempotent:

- `-ManagedIdentityPrincipalId <object-id>` validates the GUID, lists
  assignments at the account scope, and creates `Cognitive Services OpenAI
  User` only when absent.
- `-ChatModel` (+ `-ChatModelVersion`, `-ChatCapacity`) creates a second
  deployment whose name equals the model, for the chat features via
  `llm.base_url`.
- `-DisableKeyAuth` sets the account's `disableLocalAuth` and, when BHGBrain
  config is written, passes `-AuthMode entra` to `Set-BhgBrainAzureConfig.ps1`
  so no key is persisted and `embedding.azure.auth: "entra"` is written; the
  script also prints the `llm.base_url` / `llm.auth` / deployment-name
  guidance for the chat features.
