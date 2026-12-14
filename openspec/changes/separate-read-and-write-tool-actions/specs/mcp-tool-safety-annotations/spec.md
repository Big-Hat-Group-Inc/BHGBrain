## Purpose

Defines the rule that decides each tool's read-only and destructive hints, requires the hints to be derived from what the code does, and divides the tool surface so the read-only hint can be true for routine reads.

## ADDED Requirements

### Requirement: A tool's safety hints SHALL be true for every one of its actions
A tool SHALL be marked read-only only if none of its actions changes stored data. A tool that is not read-only SHALL be marked destructive if any of its actions can remove or overwrite stored content with no way to get it back through the server's own tools, and SHALL be marked non-destructive otherwise.

#### Scenario: Tool that can delete another memory while writing
- **WHEN** a client lists tools
- **THEN** `remember` and `import` are marked destructive, because storing content that invalidates an existing memory deletes that memory

#### Scenario: Tool whose changes can be re-applied
- **WHEN** a client lists tools
- **THEN** `tag` and `relate` are marked not read-only and not destructive

#### Scenario: Tool that only records
- **WHEN** a client lists tools
- **THEN** `feedback` is marked not read-only and not destructive

#### Scenario: Tool that deletes
- **WHEN** a client lists tools
- **THEN** `forget`, `collections`, `category`, `backup` and `bootstrap` are marked destructive

### Requirement: The hints SHALL be derived from a recorded classification of the code
Every tool action SHALL be classified as a read, a reversible change or a destructive change, with a reference to the code that justifies the class. Each tool's hints SHALL follow from the classes of its actions.

#### Scenario: Annotation disagrees with the classification
- **WHEN** a tool's declared hints differ from what its actions' classes imply
- **THEN** the test suite fails

#### Scenario: New tool or action
- **WHEN** a tool or an action is added without a class and a code reference
- **THEN** the test suite fails

#### Scenario: Archive and revert
- **WHEN** the classification is written
- **THEN** `review`, `consolidate` and `revisions` are classed by what archiving, restoring and reverting actually keep, with the code reference recorded

### Requirement: Routine reads SHALL be available as read-only tools
The server SHALL offer read-only tools for listing collections, reading categories, listing a memory's revisions, listing the review queue and listing a memory's links. Each SHALL return what the corresponding read action returned before.

#### Scenario: List collections
- **WHEN** a client calls `collections_list`
- **THEN** the result is the list of collections with their counts
- **AND** the tool called is marked read-only

#### Scenario: Read one category
- **WHEN** a client calls `category_get` with a name
- **THEN** the result is that category's content

#### Scenario: List all categories
- **WHEN** a client calls `category_get` without a name
- **THEN** the result is the list of categories with previews

#### Scenario: Page through the review queue
- **WHEN** a client calls `review_list` with a cursor from an earlier call
- **THEN** the result is the next page of memories due for review

### Requirement: Write tools SHALL NOT carry the reads that moved
`collections`, `category`, `revisions`, `review` and `relate` SHALL accept only actions that change stored data. A call that names a read action that has moved SHALL fail input validation.

#### Scenario: Old read action on a write tool
- **WHEN** a client calls `collections` with `action: "list"`
- **THEN** the call fails with `INVALID_INPUT`
- **AND** the error names the actions the tool accepts

#### Scenario: Write action still works
- **WHEN** a client calls `collections` with `action: "create"` and a name
- **THEN** the collection is created
