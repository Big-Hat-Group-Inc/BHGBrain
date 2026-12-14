## Context

`BackupService` keeps backups in `join(config.data_dir, 'backups')` (`src/backup/index.ts:90`). `restore(backupPath)` checks the path exists, reads the file in full with `readFileSync`, then validates the header and contents before activating anything.

Three callers reach `restore`, all through `handleTool` and the `backup` handler in `src/tools/index.ts`:

- MCP `tools/call`, over HTTP or stdio.
- REST `POST /tool/backup`.
- The CLI: `handleTool(ctx, 'backup', { action: 'restore', path })` (`src/cli/index.ts:215`). The CLI relies on `handleTool` never throwing, and on its classification of lock errors (`src/cli/index.ts:16-28`, `src/tools/index.ts:138-153`).

`handleTool`'s signature is `(ctx, toolName, args, clientId, requestLogger)`. `clientId` is an address or `'unknown'`. Nothing tells the handler which kind of caller it is serving. The CLI and stdio MCP both arrive as `'unknown'`.

The tool input schema is strict, so a caller cannot add fields to it.

## Goals / Non-Goals

**Goals:**
- An MCP or REST caller can restore only from a regular file in the backups directory.
- The operator's CLI workflow is unchanged, including its error handling.
- A refused path reveals nothing about the filesystem.

**Non-Goals:**
- Stopping a token holder from destroying data. They have other tools for that.
- Removing `restore` from the MCP surface. That is in `separate-read-and-write-tool-actions`.
- Limiting `backup create`. No change does that: the owner decided on 2026-12-13 to keep it callable.
- Changing where backups are stored.

## Decisions

1. **Resolve, then compare with `path.relative`.**
   - A helper on `BackupService`, `resolveRestorePath(input)`, joins a bare file name onto the backups directory (inputs with directory segments resolve from the working directory, so a relative `data_dir` round-trips the path `create()`/`list()` returned), resolves the real path of the result and of the backups directory, and computes `path.relative(backupsDir, candidate)`.
   - The candidate is outside when the relative path is empty, is absolute, or has `..` as its first path segment. The test is on the segment, not on the string prefix, so a file named `..archive.bhgb` inside the directory is still accepted.
   - Real paths are used on both sides so a link inside the directory that points outside is refused, and a backups directory that is itself a link still works.
   - `realpathSync` throws for a missing file. The helper then resolves the real path of the parent directory and re-attaches the file name, so a missing file inside the directory reports "not found" and anything outside reports the confinement message.
   - Alternative considered: accept only a bare file name. Rejected. `backup create` and `backup list` return full paths, and callers pass those straight back.

2. **It must be a regular file.**
   - After confinement passes, `lstat` the path and refuse anything that is not a regular file, before reading it. This keeps the server from opening a directory, a pipe or a device that sits in the backups directory.

3. **Who is calling travels in one tool-call options object.**
   - `handleTool` gains one optional last argument:
     ```ts
     interface ToolCallOptions {
       caller?: 'mcp' | 'rest' | 'cli';   // set by transport code, never from tool input; absent means 'mcp'
       signal?: AbortSignal;
       onProgress?: (p: { completed: number; total?: number; message?: string }) => void;
     }
     ```
   - `mcp-server.ts` passes `caller: 'mcp'`, the REST route passes `'rest'`, the CLI passes `'cli'`. A call with no options is treated as `'mcp'`, so anything that forgets to say is confined.
   - This change uses only `caller`. `separate-read-and-write-tool-actions` also needs `caller`, and `adopt-mcp-sdk-v2` needs `signal` and `onProgress`. Whichever is built first adds the interface with all three fields, so no change adds its own positional argument.
   - Alternative considered: have the CLI call `ctx.backup.restore` directly. Rejected. It would bypass the never-throws contract and the lock-error classification the CLI depends on.
   - Alternative considered: an `allow_external_path` field on the tool. Rejected. Any caller could set it.

4. **Confinement applies unless the caller is the CLI.**
   - The restore branch calls `resolveRestorePath` when `caller` is not `'cli'`, and passes the resolved path on. For `'cli'` the path goes through as given.

5. **One refusal for everything outside.**
   - Outside the directory, or not resolvable: `INVALID_INPUT` with the message "Backup path must be inside the backups directory". The existence check runs only after confinement passes, so "file not found" is only ever said about a path inside the directory.

6. **Describe the rule in the tool schema.**
   - The `path` description becomes: "Backup file to restore: a file name from `backup list`, or its full path. Must be inside the server's backups directory (required for restore)."

## Risks / Trade-offs

- [An MCP or REST caller restored from another folder] → It now gets `INVALID_INPUT`. The message says where the file must be. The CLI remains for the operator.
- [A check-then-open race] → The path is checked and then opened by name. Someone who can swap files in the backups directory between the two already has write access to it, and could simply place a file there.
- [Existing tests restore from temporary paths through `handleTool`] → They are updated to put the file in the backups directory, or to pass `caller: 'cli'` where the test is about the CLI path.
- [Windows paths] → `path.relative` handles drive letters and separators. A candidate on another drive yields an absolute relative path, which is refused.
- [Three open changes touch `src/backup/index.ts`] → The helper is a new method. Build after, or rebase onto, whichever of the other two lands first.

## Migration Plan

Code-only change. No data or configuration migration.

1. Land the options argument, the helper, the handler check and tests.
2. Update the READMEs and bump the patch version.
3. Redeploy `bhgbrain-vm` with the next release.

Rollback is a redeploy of the previous image.
