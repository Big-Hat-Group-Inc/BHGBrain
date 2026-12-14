## Why

The `backup` tool's `restore` action accepts any filesystem path from the caller. The input schema is `path: z.string().optional()` (`src/domain/schemas.ts:122`), and `BackupService.restore` checks the path exists and then reads the whole file into memory (`src/backup/index.ts:271-281`). Every MCP session and every REST caller can reach it. See finding F-7 in `docs/mcp-eval-2026-12-13.md`.

What a caller can do with that today:

- **Probe the filesystem.** A missing file and a file that is not a backup produce different errors, so a caller can learn whether any path exists.
- **Make the server read any file.** The server reads the named file in full before it validates anything. A very large file costs memory. What happens with a special file such as a device was not tested.
- **Restore from outside the backups folder.**

This is input validation on the one tool argument that names a file, and the MCP specification says servers must validate all tool inputs. It is not a defense against a caller who holds the token and wants to destroy data: that caller can already delete collections with `force`. The larger exposure around backups, that any session can restore an old backup, is handled in `separate-read-and-write-tool-actions`, not here. That repeated `backup create` calls rotate out older backups is left as it is by the owner's decision of 2026-12-13.

## What Changes

- For MCP and REST callers, `backup` with `action: "restore"` accepts only a regular file inside the server's backups directory. The caller may give a bare file name or a full path. A path that resolves outside the directory, including through `..` or a symbolic link, is refused with `INVALID_INPUT`, and the file is not opened.
- The refusal message is the same whether or not the outside path exists.
- The `bhgbrain backup restore <path>` CLI command keeps accepting any path. An operator at a shell already has file access, and restoring a backup copied from elsewhere is a normal recovery step.
- Tool calls carry who is calling (`mcp`, `rest` or `cli`), set by the transport code and never by tool input. A call that does not say is treated as `mcp`.
- The tool's `path` description says what it accepts.

No change to `backup create`, `backup list`, the backup format, or the restore procedure itself.

## Capabilities

### New Capabilities
- `backup-restore-path-confinement`: which backup files a restore may read, depending on whether the request comes from an MCP or REST caller or from the operator's CLI.

### Modified Capabilities

## Impact

- Affected code: `src/tools/index.ts` (`handleTool` gains the tool-call options argument, and the restore branch uses it), `src/backup/index.ts` (a path-resolution helper), `src/cli/index.ts` (passes `caller: 'cli'`), `src/transport/mcp-server.ts` and `src/transport/http.ts` (pass `caller`), `src/tools/schemas.ts` (the `path` description), tests in `src/backup/index.test.ts`, `src/tools/index.test.ts` and `src/cli/index.test.ts`.
- Existing tests that restore through `handleTool` from a temporary path outside the backups directory must either place the file inside it or pass `caller: 'cli'`.
- Behavior change: an MCP or REST caller that restored from a path outside `<data_dir>/backups` must first copy the file into that directory, or use the CLI.
- Shares the tool-call options object with `separate-read-and-write-tool-actions` and `adopt-mcp-sdk-v2`. Whichever is built first introduces it. See design.md Decision 3.
- Relationship to `make-backup-restore-transactional` and `restore-retention-cleanup` (both open): those concern what happens after the file is opened. This one concerns which file may be opened. All three touch `src/backup/index.ts`, so build them one at a time.
- Docs: `README.md` and the four translated READMEs (the `backup` tool reference and the backup section); patch version bump via `npm version patch`.
- Tracking: Linear BIG-1264.
