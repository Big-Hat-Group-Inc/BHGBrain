## ADDED Requirements

### Requirement: A session with an open event stream SHALL NOT be evicted as idle
The idle sweep SHALL NOT close an HTTP MCP session while that session has an open standalone event stream (`GET /mcp`), regardless of how long it has been since the session's last request.

#### Scenario: Connected client sends no requests
- **WHEN** a client initializes a session, opens its event stream, and sends no further requests for longer than `idle_timeout_ms`
- **THEN** the session remains in the registry
- **AND** the event stream stays open
- **AND** a later request with that session id succeeds

#### Scenario: Session without an event stream
- **WHEN** a client initializes a session, never opens an event stream, and sends no further requests for longer than `idle_timeout_ms`
- **THEN** the session is closed by the idle sweep
- **AND** a later request with that session id receives `404 Session not found`

### Requirement: The idle interval SHALL be measured from the later of the last request and the last stream close
Closing a session's event stream SHALL refresh that session's activity time, so the session is evicted only after a full `idle_timeout_ms` has passed with neither a request nor an open stream.

#### Scenario: Client disconnects without DELETE
- **WHEN** a session has held an event stream open for longer than `idle_timeout_ms` and the client then drops the stream without sending `DELETE /mcp`
- **THEN** the session is still resident immediately after the disconnect
- **AND** it is closed by the idle sweep once `idle_timeout_ms` has passed since the disconnect

#### Scenario: Client reconnects its stream within the idle interval
- **WHEN** a session's event stream closes and the client opens a new one before `idle_timeout_ms` has passed
- **THEN** the session is not evicted
- **AND** the new stream is served on the same session id

### Requirement: A rejected stream request SHALL NOT keep a session alive
A `GET /mcp` request that does not result in an open event stream SHALL NOT exempt its session from idle eviction once the request has completed.

#### Scenario: Second stream on a session is refused
- **WHEN** a session already has an open event stream and a second `GET /mcp` for the same session is refused
- **AND** the first stream later closes
- **THEN** the session is evicted once `idle_timeout_ms` has passed since that close

### Requirement: Session capacity SHALL remain a hard bound
At `max_sessions`, a new session SHALL evict the least-recently-active session that has no open event stream and has been inactive for at least `sweep_interval_ms`. When no resident session meets both conditions, it SHALL evict the least-recently-active session overall.

#### Scenario: Capacity reached with a quiet disconnected session present
- **WHEN** the registry is at `max_sessions`, one session has no open event stream and has been inactive for at least `sweep_interval_ms`, and another session has an open event stream and was last active earlier
- **AND** a new client sends `initialize`
- **THEN** the session without an open event stream is evicted
- **AND** the connected session and the new session both remain usable

#### Scenario: Capacity reached with a recently active session that has no stream
- **WHEN** the registry is at `max_sessions`, one session has no open event stream but was active within `sweep_interval_ms`, and every other session has an open event stream and was last active earlier
- **AND** a new client sends `initialize`
- **THEN** the least-recently-active connected session is evicted
- **AND** the recently active session remains usable and can still open its event stream

#### Scenario: Capacity reached with every session connected
- **WHEN** the registry is at `max_sessions`, every session has an open event stream, and a new client sends `initialize`
- **THEN** the least-recently-active session is evicted
- **AND** the registry does not exceed `max_sessions`

### Requirement: Event stream lifecycle SHALL be observable
The server SHALL log when a client requests a session's event stream, when an accepted stream closes, and when a stream request is refused, identifying the session each time. A refused request SHALL NOT be logged as a stream close.

#### Scenario: Stream closes after the client goes away
- **WHEN** a client's accepted event stream ends for any reason
- **THEN** a log event names the session whose stream closed
- **AND** a later idle eviction of that session is logged with reason `idle`

#### Scenario: Stream request is refused while another stream is open
- **WHEN** a session has an open event stream and a second `GET /mcp` for the same session is refused
- **THEN** a log event names the session and the refusal status
- **AND** no stream-close event is logged for that session while the first stream stays open
