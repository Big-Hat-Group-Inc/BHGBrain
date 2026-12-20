# entra-auth-for-foundry Specification

## Purpose

Defines how BHGBrain calls Azure AI Foundry with a Microsoft Entra
managed-identity token instead of a stored API key: the configuration
surface, the token provider's caching and refresh contract, how the shared
request boundary applies the token, the error-sanitization guarantee, health
degradation, and the provisioning-script additions.

## Requirements

### Requirement: Keyless authentication SHALL be selectable per model surface
The configuration SHALL provide an `entra` mode for both the Azure Foundry
embedding provider (`embedding.azure.auth`, default `"api-key"`) and the
shared chat boundary (`llm.auth`, default `"api-key"`). With the defaults,
behaviour SHALL be unchanged for existing installs. In `entra` mode the
corresponding API key environment variable SHALL NOT be required or read.

#### Scenario: Embeddings with a managed identity
- **WHEN** `embedding.provider = "azure-foundry"`, `embedding.azure.auth = "entra"`, and no Azure API key env var is set
- **THEN** the server starts and embedding requests to `https://<resource_name>.openai.azure.com/openai/v1/embeddings` carry `Authorization: Bearer <token>` and no `api-key` header

#### Scenario: Existing installs unchanged
- **WHEN** `embedding.azure.auth` is omitted
- **THEN** the provider sends the `api-key` header exactly as before, and a missing key env var still degrades startup as it does today

#### Scenario: Chat features against Foundry
- **WHEN** `llm.auth = "entra"` and `llm.base_url` points at a Foundry resource's `/openai/v1` endpoint
- **THEN** extraction, summarization, rerank, query expansion, entailment, and distillation authenticate with the managed-identity token instead of their per-feature key, and their key env vars are not read

### Requirement: The token provider SHALL cache and refresh before expiry
A token provider SHALL acquire tokens for the managed identity through the
Azure Identity library (user-assigned identities identified by an explicit
client ID), serve cached tokens until within a refresh margin of expiry,
refresh before the token actually expires, and deduplicate concurrent
refreshes. The scope SHALL be configurable and default to
`https://cognitiveservices.azure.com/.default`.

#### Scenario: Refresh before expiry
- **WHEN** a cached token crosses the refresh margin while still valid
- **THEN** the next request triggers a refresh and succeeds with the new token — no request is sent with an expired token and no request fails solely because the previous token expired

#### Scenario: Configurable scope and user-assigned identity
- **WHEN** `entra.scope` is set, or `entra.client_id` names a user-assigned identity
- **THEN** tokens are requested for that scope, and the client ID is passed explicitly to the Azure Identity library

### Requirement: Credentials SHALL never appear in logs or error bodies
Neither the token, any API key, nor an authorization header value SHALL
appear in log output or in any error message or error body produced by the
request boundary, embedding provider, or chat features in `entra` mode.

#### Scenario: Token acquisition failure
- **WHEN** the managed identity is missing or token acquisition fails
- **THEN** the failure is classified (transient Azure failures retryable, permanent ones not) with a bounded message that contains no token, key, or authorization header

### Requirement: A failed identity SHALL degrade, not crash
A missing or failed managed identity SHALL NOT prevent the server from
starting, and the `embedding` component of `/health` SHALL report
`degraded` while the identity cannot produce tokens.

#### Scenario: Health with a failed identity
- **WHEN** `embedding.azure.auth = "entra"` and token acquisition fails during the embedding health probe
- **THEN** `/health` reports the embedding component as `degraded` and the server keeps serving requests

### Requirement: The provisioning script SHALL support keyless deployment
`scripts/azure/Deploy-AzureFoundry.ps1` SHALL be able to assign `Cognitive
Services OpenAI User` on the account to a managed identity (idempotently),
optionally create a chat deployment whose name equals the model, and run with
key authentication disabled, writing `embedding.azure.auth: "entra"` to the
BHGBrain config instead of persisting a key.

#### Scenario: Role assignment
- **WHEN** `-ManagedIdentityPrincipalId` is given
- **THEN** the identity holds `Cognitive Services OpenAI User` at the account scope afterwards, and a rerun creates no duplicate assignment

#### Scenario: Key authentication disabled
- **WHEN** the script runs with `-DisableKeyAuth` and BHGBrain config is written
- **THEN** the account rejects key authentication and the config selects `entra` mode with no key persisted
