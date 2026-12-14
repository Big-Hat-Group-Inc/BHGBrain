## Purpose

Defines how the HTTP transport serves MCP requests without protocol sessions, so that no request depends on an earlier one, on how long the client has been quiet, or on the server not having restarted.

## ADDED Requirements

### Requirement: The HTTP transport SHALL NOT create or require protocol sessions
The server SHALL answer every authenticated MCP request at `POST /mcp` on its own. It SHALL NOT issue an `Mcp-Session-Id`, and SHALL NOT require one.

#### Scenario: Client initializes
- **WHEN** a client sends `initialize` with valid credentials
- **THEN** the response is a successful initialize result
- **AND** the response has no `Mcp-Session-Id` header

#### Scenario: Request with no earlier initialize
- **WHEN** a client that has sent nothing before sends `tools/list` with valid credentials
- **THEN** the response is the tool list

#### Scenario: Client is quiet for a long time
- **WHEN** a client initializes, sends nothing for two hours, then sends `tools/call`
- **THEN** the call is served

#### Scenario: Server restarts between requests
- **WHEN** the server restarts between two requests from the same client
- **THEN** the second request is served without the client initializing again

#### Scenario: Session id from before the upgrade
- **WHEN** a request carries an `Mcp-Session-Id` header that the server never issued
- **THEN** the request is served and the header has no effect

### Requirement: Session-era methods SHALL be refused
`GET /mcp` and `DELETE /mcp` SHALL answer `405` with an `Allow` header naming `POST`. The server SHALL NOT hold an event stream open for a client.

#### Scenario: Client asks for the event stream
- **WHEN** a client sends `GET /mcp` with valid credentials
- **THEN** the response is `405` and the `Allow` header is `POST`

#### Scenario: Client tries to end a session
- **WHEN** a client sends `DELETE /mcp` with valid credentials
- **THEN** the response is `405`

#### Scenario: Unauthenticated request for the event stream
- **WHEN** a token is configured and a client sends `GET /mcp` without it
- **THEN** the response is `401`

### Requirement: Transport security checks SHALL still apply to every request
Authentication, rate limiting and the request size limit SHALL apply to every request to `/mcp` before any MCP method is handled.

#### Scenario: Unauthenticated initialize
- **WHEN** a token is configured and `initialize` arrives without it
- **THEN** the response is `401`

#### Scenario: Rate-limited client
- **WHEN** a client exceeds the configured request rate on `/mcp`
- **THEN** the response is `429`

### Requirement: Nothing SHALL remain allocated after a request ends
When a request to `/mcp` completes, or its client disconnects before it completes, the server SHALL release everything it created for that request.

#### Scenario: Many requests
- **WHEN** a client sends one thousand requests in sequence
- **THEN** the number of MCP servers and transports the process holds afterward is zero

#### Scenario: Client disconnects mid-request
- **WHEN** a client closes the connection while a tool call is running
- **THEN** the transport created for that request is closed

### Requirement: Existing configuration files SHALL keep loading
A configuration file that contains settings under `transport.http.mcp_session` SHALL load. The settings SHALL have no effect. The server SHALL log once at startup if any of them was set to a value other than its former default, and SHALL NOT log when they hold only the former defaults.

#### Scenario: File written by an earlier version
- **WHEN** the server starts with a configuration file that holds the three session settings at their former defaults
- **THEN** the server starts and logs nothing about them

#### Scenario: Operator had tuned a session setting
- **WHEN** the server starts with a file that sets `transport.http.mcp_session.idle_timeout_ms` to a non-default value
- **THEN** the server starts
- **AND** one log event says the setting is no longer used

#### Scenario: Newly written file
- **WHEN** the server writes a configuration file on first boot
- **THEN** the file has no `mcp_session` settings
