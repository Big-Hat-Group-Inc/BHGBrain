## Purpose

Defines which MCP protocol revisions each transport accepts, how a current-revision request is validated, and how an operator can tell the two protocol eras apart.

## ADDED Requirements

### Requirement: The HTTP transport SHALL serve the current protocol revision
The server SHALL accept MCP requests of revision `2026-07-28` at `POST /mcp`, each carrying its own protocol version and client capabilities, with no prior handshake.

#### Scenario: First request from a current-revision client
- **WHEN** a client that has made no earlier request sends `tools/list` for revision `2026-07-28` with valid credentials
- **THEN** the response is the tool list

#### Scenario: Tool call with no earlier request
- **WHEN** a current-revision client sends `tools/call` without first sending `tools/list` or `server/discover`
- **THEN** the call is served

### Requirement: The server SHALL answer discovery
The server SHALL answer `server/discover` with the protocol revisions it supports, its capabilities and its server information.

#### Scenario: Client discovers the server
- **WHEN** a client sends `server/discover`
- **THEN** the result lists `2026-07-28` among the supported versions
- **AND** the result declares the `tools`, `resources` and `prompts` capabilities

### Requirement: A request whose headers contradict its body SHALL be refused
For current-revision requests over HTTP, the server SHALL answer `400` when the protocol version, method or name carried in the request headers does not match the request body, and SHALL answer `400` listing the versions it supports when the requested protocol version is not supported.

#### Scenario: Method header does not match the body
- **WHEN** a request has an `Mcp-Method` header naming one method and a body naming another
- **THEN** the response is `400` with a JSON-RPC error
- **AND** no tool runs

#### Scenario: Unsupported protocol version
- **WHEN** a request names a protocol version the server does not support
- **THEN** the response is `400` and the error lists the versions the server supports

### Requirement: Earlier-revision clients SHALL keep working
The HTTP transport SHALL keep answering a client that opens with `initialize` for a `2025` revision, without sessions, exactly as before this change. `GET /mcp` and `DELETE /mcp` SHALL keep answering `405`.

#### Scenario: Earlier-revision client connects and calls a tool
- **WHEN** a client sends `initialize` for revision `2025-11-25` and then `tools/call`, with valid credentials
- **THEN** both are served
- **AND** neither response has an `Mcp-Session-Id` header

#### Scenario: Event stream request
- **WHEN** a client sends `GET /mcp` with valid credentials
- **THEN** the response is `405`

### Requirement: Transport security checks SHALL apply to both eras
Every request to `/mcp` SHALL pass the server's origin and host checks, authentication, rate limiting and size limit before any MCP method is handled, whichever protocol revision it uses.

#### Scenario: Unauthenticated current-revision request
- **WHEN** a token is configured and a `2026-07-28` request arrives without it
- **THEN** the response is `401`
- **AND** no MCP method is handled

#### Scenario: Rate-limited current-revision client
- **WHEN** a current-revision client exceeds the configured request rate
- **THEN** the response is `429`

### Requirement: stdio SHALL serve both protocol eras
The stdio transport SHALL serve a client of revision `2026-07-28` and a client that opens with `initialize` for a `2025` revision. The server process SHALL shut down cleanly when the client closes the connection.

#### Scenario: Current-revision stdio client
- **WHEN** a stdio client probes with `server/discover`
- **THEN** the server answers with a discovery result

#### Scenario: Earlier-revision stdio client
- **WHEN** a stdio client opens with `initialize`
- **THEN** the server answers with an initialize result and serves its later requests

#### Scenario: Client closes the pipe
- **WHEN** the stdio client closes its end of the connection
- **THEN** the server process runs its normal shutdown and exits

### Requirement: The protocol era of each request SHALL be observable
The server SHALL log, for each MCP request, the method and whether it was served as a current-revision or an earlier-revision request, and SHALL count requests by era.

#### Scenario: Operator checks whether old-protocol clients remain
- **WHEN** clients of both eras have made requests
- **THEN** the request counter reports a separate total for each era
