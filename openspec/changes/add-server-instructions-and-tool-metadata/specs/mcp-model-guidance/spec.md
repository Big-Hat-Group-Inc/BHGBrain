## Purpose

Defines what the server tells a model about itself and its tools, so that a model with only the server's own metadata can choose the right tool and namespace, and a client can rely on the shape of what comes back.

## ADDED Requirements

### Requirement: The server SHALL provide usage instructions
The server SHALL return an instructions text to clients on every transport. The text SHALL say what the server stores, when to recall, when to remember, how to choose between `recall` and `search`, which namespace each tool uses when none is given, and that actions which delete or overwrite stored data need the user's request. Every statement in the text SHALL be true of the running server. The text SHALL NOT exceed 1,500 characters.

#### Scenario: Client connects over HTTP
- **WHEN** a client initializes over HTTP
- **THEN** the server's answer includes the instructions text

#### Scenario: Client connects over stdio
- **WHEN** a client initializes over stdio
- **THEN** the server's answer includes the same instructions text

#### Scenario: Namespace defaults are stated
- **WHEN** a model reads the instructions
- **THEN** it can tell that `recall` with no namespace does not return what `import` stored with no namespace, and what to pass to find it

#### Scenario: Instructions stay within budget
- **WHEN** the instructions text is measured
- **THEN** it is no longer than 1,500 characters

### Requirement: Every tool description SHALL say what, when and what comes back
Each tool's description SHALL state what the tool does, when to use it, and what it returns. A tool that takes an `action` SHALL describe each action. A description SHALL be between 80 and 600 characters.

#### Scenario: Choosing between recall and search
- **WHEN** a model reads the descriptions of `recall` and `search`
- **THEN** each description names the other tool and says when to use it instead

#### Scenario: Action tool
- **WHEN** a model reads the description of a tool that takes an `action`
- **THEN** every allowed action is named with what it does

#### Scenario: No one-line descriptions
- **WHEN** the tool list is inspected
- **THEN** no description is shorter than 80 characters or longer than 600

### Requirement: Every tool SHALL declare a result shape that clients accept
Each tool SHALL declare an output schema. For every result a tool can return, a standard MCP client that validates results against the declared schema SHALL accept it. This SHALL hold for every action, every mode, and every option that changes the shape of the result.

#### Scenario: Tool list is complete
- **WHEN** a client lists tools
- **THEN** every tool has an output schema

#### Scenario: Result shapes that overlap
- **WHEN** a client that validates results calls `collections` with `action: "delete"`, whose result contains every field of a create result and one more
- **THEN** the client accepts the result

#### Scenario: Result shape chosen by an option
- **WHEN** a client that validates results calls `repair` in each of its modes, with and without `dry_run`
- **THEN** the client accepts every result

#### Scenario: Failed call
- **WHEN** a tool call fails
- **THEN** the result is marked as an error and carries no structured result
- **AND** a client that validates results reports the tool's error, not a schema error

#### Scenario: New tool, action or result shape without coverage
- **WHEN** a tool or an action is added without a test case that calls it through a validating client
- **THEN** the test suite fails

### Requirement: The tool list SHALL stay within a size ceiling
The serialized tool list SHALL NOT exceed a ceiling recorded in the test suite.

#### Scenario: Tool list grows past the ceiling
- **WHEN** a change makes the serialized tool list larger than the ceiling
- **THEN** the test suite fails
