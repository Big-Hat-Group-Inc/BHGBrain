## Purpose

Defines how the HTTP server answers a request that lacks a valid bearer token, so clients receive a standard authentication challenge.

## ADDED Requirements

### Requirement: An unauthenticated request SHALL receive a Bearer challenge
When a bearer token is configured and a request does not present a valid one, the server SHALL answer `401` with a `WWW-Authenticate` header whose scheme is `Bearer`. The JSON error envelope in the body SHALL be unchanged.

#### Scenario: No Authorization header
- **WHEN** a token is configured and a request has no `Authorization` header
- **THEN** the response is `401`
- **AND** the response has a `WWW-Authenticate` header that starts with `Bearer`
- **AND** the header carries no `error` parameter

#### Scenario: Wrong token
- **WHEN** a token is configured and a request presents a different bearer token
- **THEN** the response is `401`
- **AND** the `WWW-Authenticate` header carries `error="invalid_token"`

#### Scenario: Challenge does not advertise OAuth metadata
- **WHEN** the server answers `401`
- **THEN** the `WWW-Authenticate` header has no `resource_metadata` parameter

#### Scenario: No token configured
- **WHEN** no token is configured on a loopback binding
- **THEN** requests are served without a challenge, as before
