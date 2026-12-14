## 1. Tool-call options

- [x] 1.1 Add the `ToolCallOptions` interface from design.md Decision 3 as the optional last argument of `handleTool`, and thread it to `dispatch`, or reuse it if another change already added it. Verify: `npm run lint` is clean and every existing caller compiles unchanged.
- [x] 1.2 Pass `caller: 'mcp'` from the `tools/call` handler in `src/transport/mcp-server.ts`, `caller: 'rest'` from `POST /tool/:name` in `src/transport/http.ts`, and `caller: 'cli'` from every `handleTool` call in `src/cli/index.ts`. Verify: a test per transport spies on `handleTool` and asserts the value, and a grep of `src/cli/index.ts` shows no `handleTool(` call without it.

## 2. Path confinement

- [x] 2.1 Add `resolveRestorePath(input: string): string` to `BackupService` in `src/backup/index.ts`, implementing design.md Decision 1 with `path.relative` and a first-segment test. Verify: unit tests in `src/backup/index.test.ts` cover a bare name, a full inside path, an outside path, a `..` traversal, an inside path whose file is missing, and an inside file whose name begins with `..`.
- [x] 2.2 Add a symbolic-link test: a link inside the backups directory that points outside is refused. Skip it with a stated reason where the test process cannot create links. Verify: the test passes in CI (Linux).
- [x] 2.3 Refuse anything that is not a regular file, using `lstat`, before reading. Verify: a test passes the name of a directory inside the backups directory and asserts `INVALID_INPUT` and that `readFileSync` was not called for it.
- [x] 2.4 In the `backup` handler's restore branch, call `resolveRestorePath` unless `options.caller === 'cli'`, and pass the resolved path to `ctx.backup.restore`. Verify: tests in `src/tools/index.test.ts` call the tool with an outside path as `mcp`, as `rest`, and with no options, and assert an `INVALID_INPUT` envelope and that `restore` was never called in all three.
- [x] 2.5 Assert the refusal is identical for an outside path that exists and one that does not. Verify: one test compares the two envelopes for equality.
- [x] 2.6 Preserve paths returned by `backup create` and `backup list` when `data_dir` is relative: resolve bare names against the backups directory and paths with directory segments from the working directory, keeping confinement unchanged. Verify: regression tests in `src/backup/index.test.ts` and an MCP/REST round-trip in `src/tools/index.test.ts` with `data_dir: 'data'`.

## 3. CLI

- [x] 3.1 Confirm the CLI still restores from any path through `handleTool`. Verify: a test in `src/cli/index.test.ts` restores from a temporary file outside the backups directory and succeeds.
- [x] 3.2 Confirm the CLI's failure handling is unchanged. Verify: a CLI test restores from a path that does not exist and asserts the printed error and the non-zero exit code, with no thrown exception.
- [x] 3.3 Update existing tests that restore through `handleTool` from a temporary path: place the file in the backups directory, or pass `caller: 'cli'` where the test is about the CLI. Verify: `npm test -- backup tools cli` shows no new failures against `main`.

## 4. Schema, docs and version

- [x] 4.1 Update the `path` description in the `backup` entry of `MCP_TOOL_DEFINITIONS` (`src/tools/schemas.ts`). Verify: `schemas.test.ts` passes and the description names the backups directory.
- [x] 4.2 Update the `backup` tool reference and the backup section of `README.md` to state the rule and the CLI exception. Verify: the README text matches the tool description.
- [x] 4.3 Mirror 4.2 in `README.de.md`, `README.es.md`, `README.fr.md` and `README.zh-CN.md`. Verify: the same passages changed in each.
- [x] 4.4 `npm run lint` clean and `npm test` with no new failures against `main`. Verify: compare the failing-test list with `main` on the same machine, since several backup tests already fail on Windows.
- [x] 4.5 Bump the patch version with `npm version patch --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.
