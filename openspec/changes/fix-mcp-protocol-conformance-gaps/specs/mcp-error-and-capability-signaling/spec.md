## Purpose

Defines how the MCP surface reports failed resource reads and prompt requests, and requires that every capability the server declares on a transport is one it delivers on that transport.

## ADDED Requirements

### Requirement: A read of a missing resource SHALL return the invalid-params error
When a client reads a resource that does not exist, the server SHALL answer with JSON-RPC error code `-32602`. It SHALL NOT answer with a successful result, with an empty contents list, or with code `-32600` or `-32002`.

#### Scenario: Memory id that does not exist
- **WHEN** a client sends `resources/read` for `memory://` followed by an id that is not stored
- **THEN** the response is a JSON-RPC error with code `-32602`
- **AND** the error message says the resource was not found

#### Scenario: Malformed resource URI
- **WHEN** a client sends `resources/read` with a URI the server cannot parse
- **THEN** the response is a JSON-RPC error with code `-32602`

#### Scenario: Storage failure during a read
- **WHEN** a resource read fails for an internal reason
- **THEN** the response is a JSON-RPC error with code `-32603`

### Requirement: A declared capability SHALL be delivered on the transport that declares it
The server SHALL declare `resources.listChanged` only on a transport where it sends `notifications/resources/list_changed` after the resource list changes.

#### Scenario: HTTP client reads the server's capabilities
- **WHEN** a client initializes over HTTP
- **THEN** the declared `resources` capability does not include `listChanged`

#### Scenario: stdio client reads the server's capabilities
- **WHEN** a client initializes over stdio
- **THEN** the declared `resources` capability includes `listChanged`

#### Scenario: Resource list changes on stdio
- **WHEN** a stdio client creates or deletes a collection, or sets or deletes a category
- **THEN** the server sends `notifications/resources/list_changed` to that client

### Requirement: A prompt SHALL NOT return an error payload as its content
When the content of a prompt cannot be produced, the server SHALL answer `prompts/get` with a JSON-RPC error. It SHALL NOT return a prompt whose message contains an error payload.

#### Scenario: Resource layer reports a failure to the prompt handler
- **WHEN** the resource layer returns an error payload while the `session-context` prompt is being built
- **THEN** the response is a JSON-RPC error with the code that a resource read would return for the same failure
- **AND** no prompt message is returned

#### Scenario: Session context is available
- **WHEN** a client requests the `session-context` prompt and the context is built
- **THEN** the response contains one user message with the context
