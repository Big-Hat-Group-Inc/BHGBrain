## Purpose

Defines which `Origin` and `Host` header values the HTTP server accepts, so that a web page cannot use DNS rebinding to drive a BHGBrain server that runs without a token.

## ADDED Requirements

### Requirement: A request with a disallowed Origin SHALL be refused
The HTTP server SHALL refuse, on every route, any request whose `Origin` header is present and is neither a loopback origin nor listed in `security.allowed_origins`. The origin's host SHALL be compared exactly. The refusal SHALL be HTTP `403` with a JSON error envelope, and SHALL happen before authentication and before any route handler runs.

#### Scenario: Request without an Origin header
- **WHEN** a client sends a request with no `Origin` header
- **THEN** the request is not refused on account of its origin

#### Scenario: Request from a loopback origin
- **WHEN** a request carries `Origin: http://localhost:5173`
- **THEN** the request is not refused on account of its origin

#### Scenario: Request from another site
- **WHEN** a request to any route carries `Origin: http://attacker.example:3721`
- **AND** that origin is not listed in `security.allowed_origins`
- **THEN** the response is `403` with a JSON error envelope
- **AND** no tool, resource or MCP handler runs

#### Scenario: Host name that only starts like a loopback name
- **WHEN** a request carries `Origin: http://localhost.attacker.example` or `Origin: http://127.0.0.1.attacker.example`
- **THEN** the response is `403`

#### Scenario: Request from an allow-listed origin
- **WHEN** `security.allowed_origins` contains `https://tools.example`
- **AND** a request carries `Origin: https://tools.example`
- **THEN** the request is not refused on account of its origin

#### Scenario: Null or unparseable origin
- **WHEN** a request carries `Origin: null` or an `Origin` value that is not a valid origin
- **THEN** the response is `403`

### Requirement: A server without a token SHALL refuse unexpected Host values
When no bearer token is configured, the server SHALL refuse any request whose `Host` header is missing, or names a host that is neither a loopback name nor listed in `security.allowed_hosts`. This SHALL hold whatever address the server is bound to. The port in the `Host` header SHALL NOT affect the decision. The health probe routes `/health/live` and `/health/ready` SHALL be exempt.

#### Scenario: Rebinding request to a local server
- **WHEN** the server is bound to `127.0.0.1` with no token
- **AND** a `GET /resource` request arrives with `Host: attacker.example:3721` and no `Origin` header
- **THEN** the response is `403`
- **AND** no resource is read

#### Scenario: Rebinding request to an open container
- **WHEN** the server is bound to `0.0.0.0` with no token, as in a container run with authentication turned off
- **AND** a `GET /resource` request arrives with `Host: attacker.example:3721` and no `Origin` header
- **THEN** the response is `403`

#### Scenario: Ordinary local request
- **WHEN** no token is configured
- **AND** a request arrives with `Host: localhost:3721`, `Host: 127.0.0.1:3721` or `Host: [::1]:3721`
- **THEN** the request is not refused on account of its host

#### Scenario: Extra name is allow-listed
- **WHEN** no token is configured and `security.allowed_hosts` contains `brain.local`
- **AND** a request arrives with `Host: brain.local:3721`
- **THEN** the request is not refused on account of its host

#### Scenario: Health probe by address
- **WHEN** no token is configured
- **AND** a `GET /health/live` request arrives with `Host: 10.0.0.12:3721`
- **THEN** the response is the liveness result

### Requirement: A server with a token SHALL check Host only when configured
When a bearer token is configured, the server SHALL check the `Host` header only if `security.allowed_hosts` is non-empty.

#### Scenario: Token and no host list
- **WHEN** a token is configured and `security.allowed_hosts` is empty
- **AND** a request arrives with any `Host` value and a valid token
- **THEN** the request is not refused on account of its host

#### Scenario: Token and a host list
- **WHEN** a token is configured and `security.allowed_hosts` contains `bhgbrain`
- **AND** a request to `/mcp` arrives with `Host: other.example`
- **THEN** the response is `403`

### Requirement: Refused requests SHALL be observable
The server SHALL log each refusal with the header that caused it and the refused value, and SHALL count refusals in a metric that separates origin refusals from host refusals.

#### Scenario: Operator investigates a refused client
- **WHEN** a request is refused for its `Origin`
- **THEN** a log event names the refused origin and the request path
- **AND** the refusal counter for origin increases by one
