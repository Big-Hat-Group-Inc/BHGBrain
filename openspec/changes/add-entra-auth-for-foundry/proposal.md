# add-entra-auth-for-foundry

## Why

Every model call BHGBrain makes (embeddings plus the six chat features:
extraction, summarization, rerank, query expansion, entailment, distillation)
authenticates with a static API key held in an environment variable. On an
Azure deployment that means a stored model key: it must be provisioned,
rotated, and kept out of logs. `AzureNativeSpec.md` section 7.2 describes
keyless calls with a managed identity as the way to remove the last stored
model keys, and the VM deployment benefits from it today. This change
implements section 7.2 and the provisioning additions of section 7.3; it is
independent of the storage work in that spec.

`AzureFoundrySpec.md` listed Entra ID as out of scope. This change supersedes
that for the `entra` mode only; `api-key` mode is unchanged.

## What Changes

- New dependency `@azure/identity` and a small token provider
  (`src/llm/token-provider.ts`) that gets, caches, and refreshes a Microsoft
  Entra token for the managed identity before it expires, deduplicating
  concurrent refreshes. A user-assigned identity's client ID is passed
  explicitly to the Azure Identity library.
- `executeLlmRequest` / `executeSingleLlmRequest` (`src/llm/client.ts`) — the
  single boundary every outbound model call passes through — gain an optional
  token provider that sets `Authorization: Bearer <token>` on each attempt in
  place of the caller-supplied credential header. Token-acquisition failures
  are classified like provider errors, with a message that can never carry a
  token, key, or authorization header.
- Embeddings: `AzureFoundryEmbeddingProvider` gains an `entra` mode that sends
  the bearer token instead of the `api-key` header. New config
  `embedding.azure.auth`: `"api-key"` (default, behaviour unchanged) or
  `"entra"`.
- Chat features: with new config `llm.auth: "entra"`, all six features
  authenticate to `llm.base_url` (e.g. a Foundry resource's
  `https://<resource>.openai.azure.com/openai/v1`) with the token provider
  instead of their per-feature API key env var. With the default `"api-key"`
  nothing changes. On Foundry the request `model` must equal the deployment
  name (already how the embedding provider works).
- New shared config section `entra`: `scope` (default
  `https://cognitiveservices.azure.com/.default` — the scope the Azure-native
  spike confirmed against the `<resource>.openai.azure.com` endpoint; the
  keyless guide's `https://ai.azure.com/.default` is for project-scoped
  inference endpoints) and `client_id` (null = system-assigned identity).
- A missing or failed identity never crashes the server: the embedding
  provider constructs normally in `entra` mode, token failures surface as
  classified embedding errors, and the `embedding` health component reports
  `degraded`.
- `scripts/azure/Deploy-AzureFoundry.ps1` gains `-ManagedIdentityPrincipalId`
  (assigns `Cognitive Services OpenAI User` on the account, idempotently),
  `-ChatModel`/`-ChatCapacity`/`-ChatModelVersion` (optional chat deployment,
  name == model), and `-DisableKeyAuth` (switches the account to Entra-only).
  `Set-BhgBrainAzureConfig.ps1` gains `-AuthMode` so a keyless deployment
  writes `embedding.azure.auth: "entra"` instead of persisting a key.

## Capabilities

### New Capabilities

- `entra-auth-for-foundry`: how BHGBrain authenticates Azure AI Foundry calls
  with a managed-identity token — the config surface, the token provider's
  caching/refresh contract, the one-place request-boundary integration, the
  error-sanitization guarantee, health degradation, and the provisioning
  script additions.

### Modified Capabilities

## Impact

- Affected code: `src/config/index.ts` (+ tests), new `src/llm/token-provider.ts`
  (+ tests), `src/llm/client.ts` (+ tests), `src/embedding/azure-foundry.ts`
  (+ tests), `src/embedding/index.ts` (+ tests), the six chat feature modules
  (`src/pipeline/extraction.ts`, `src/pipeline/entailment.ts`,
  `src/pipeline/distillation-llm.ts`, `src/summarization/index.ts`,
  `src/rerank/index.ts`, `src/search/query-expansion.ts`) (+ tests),
  `package.json` / `package-lock.json` (new `@azure/identity` dependency).
- Affected scripts: `scripts/azure/Deploy-AzureFoundry.ps1`,
  `scripts/azure/Set-BhgBrainAzureConfig.ps1`, `scripts/azure/README.md`.
- Affected docs: `README.md` + the four translated READMEs, `.env.example`,
  `AGENTS.md`, `AzureNativeSpec.md` (spike-question-7 answer recorded),
  `AzureFoundrySpec.md` (out-of-scope note superseded for `entra` mode).
- No MCP tool/resource/prompt surface change.
- Version: minor bump (user-visible feature).
- Tracking: Linear BIG-1281.
