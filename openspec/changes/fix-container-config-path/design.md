## Context

Startup in both `src/index.ts` and `src/cli/index.ts` follows three steps:

1. `loadFileConfig(configPath?)` — parses `--config=<path>` or `getDefaultConfigPath()` with no env overlay.
2. `ensureDataDir(fileConfig)` — creates the runtime data directory and `backups/`, resolves `device.id`, and writes `config.json` when missing or when `device.id` changed.
3. `deriveRuntimeConfig(fileConfig, configPath?)` — clones the raw file config, applies `BHGBRAIN_*` overrides, and revalidates.

Before this change, step 1 ignored `BHGBRAIN_DATA_DIR` while step 2 honoured it, and step 2 always wrote `join(runtimeDataDir, 'config.json')` regardless of which file step 1 read.

## Goals / Non-Goals

**Goals:**
- One resolved config path per process, used for both reading and any config write.
- Container edits to `/data/config.json` take effect on restart with no compose or Dockerfile change, for both the server and in-container CLI commands.
- Outside containers, the home-directory default and `--config` precedence stay unchanged.
- Read-only `--config` mounts (Azure Container Apps secret volumes, `AzureNativeSpec.md` §5.2) never cause a crash or a second unread `config.json`.
- Operators can see which config file and embedding settings the live server loaded.

**Non-Goals:**
- Adding new environment overrides (e.g. for `embedding.*` or `llm.base_url`).
- Adding `--config` parsing to the CLI (it inherits `BHGBRAIN_DATA_DIR` automatically).
- Changing `Dockerfile`, `docker-compose.yml`, or `deploy/azure-vm/docker-compose.yml`.

## Decisions

1. **Option A: resolve the default config path from `BHGBRAIN_DATA_DIR` when `--config` is absent.**
   - `getDefaultConfigPath()` becomes `join(process.env.BHGBRAIN_DATA_DIR || getDefaultDataDir(), 'config.json')`.
   - `resolveConfigPath(configPath?)` returns `configPath ?? getDefaultConfigPath()`.
   - `parseConfigFile` keeps defaulting an omitted `data_dir` to `getDefaultDataDir()` (never `BHGBRAIN_DATA_DIR`): `BHGBRAIN_DATA_DIR` is applied to `data_dir` only by `applyEnvOverrides` during runtime derivation (and read directly by `ensureDataDir` when creating directories), so a `device.id` write-back to an explicit `--config` file can never persist the environment-derived directory.
   - *Why not Option B (pass `--config=/data/config.json` in the image)?* The CLI (`src/cli/index.ts`) has no `--config` flag and calls `loadFileConfig()` with no arguments. Option B would fix the server while leaving `docker compose exec bhgbrain node dist/cli/index.js repair …` reading `/home/node/.bhgbrain/config.json`, and would miss custom `docker run` / orchestrator invocations that set `BHGBRAIN_DATA_DIR`. Option A fixes both entrypoints everywhere with zero image or compose changes.

2. **`ensureDataDir(config, configPath?)` writes only to the file that was read.**
   - Target is `configPath ?? getDefaultConfigPath()` — the exact path `loadFileConfig(configPath)` read.
   - When `--config` is absent, this is `$BHGBRAIN_DATA_DIR/config.json` (or `~/.bhgbrain/config.json` / `%LOCALAPPDATA%\BHGBrain\config.json`), preserving first-boot creation and fail-fast `EACCES` behaviour on the data directory.
   - When `--config` is given, no file is written to the data directory, even if `data_dir` in the file or `BHGBRAIN_DATA_DIR` points elsewhere. Device-id updates are written back to the `--config` file only if it already exists (or its parent directory exists) and is writable; `EACCES`, `EROFS`, `EPERM`, `EBUSY`, or `ENOENT` on that write logs one structured `config_write_skipped` warning on `console.warn` (config loads before the pino logger exists, matching `config_deprecated`) and continues with the in-memory config. A missing `--config` parent directory is never created, so a missing mount is not masked by a local directory.

3. **Startup log exposes the effective config source and embedding identity.**
   - `src/index.ts` resolves `resolvedConfigPath = resolveConfigPath(configPath)` once, passes it to `loadFileConfig`, `ensureDataDir`, and `deriveRuntimeConfig`, and logs `config_path`, `embedding_provider`, `embedding_model`, and `embedding_dimensions` on the existing `startup` event.
   - Only non-secret identifiers are logged; API keys and tokens are never part of `BrainConfig`.

4. **Existing test updated to the corrected contract, not weakened.**
   - `src/config/index.test.ts`'s `"ensureDataDir creates BHGBRAIN_DATA_DIR-overridden directory…"` previously asserted that loading from `originalDir/config.json` wrote `overriddenDir/config.json` — the defect itself. It now exercises the real container flow (`loadFileConfig()` + `ensureDataDir(fileConfig)` with `BHGBRAIN_DATA_DIR` set) and asserts that an explicit `--config` path does not write into `BHGBRAIN_DATA_DIR`. Tests that load an explicit path and call `ensureDataDir(config)` pass that path as the second argument so they never touch the developer's real home config.

## Risks / Trade-offs

- [An operator previously edited `/data/config.json` and forgot about it] → After upgrade, that file is read. The `startup` log names `config_path` and the active embedding provider/model/dimensions, and the VM guide tells operators to check it after redeploying. If the file sets a different embedding model than the stored vectors, the existing embedding-identity mismatch guard reports it in `/health` rather than silently mixing spaces.
- [A temporary `BHGBRAIN_DEVICE_ID` rewrites `/data/config.json`] → Pre-existing behaviour, unchanged; other `BHGBRAIN_*` overrides are still applied only to the cloned runtime config and never persisted.

## Migration Plan

1. Land code, tests, and docs; bump patch version.
2. Redeploy `bhgbrain-vm` (`sudo docker compose up -d --build bhgbrain`).
3. Check `docker compose logs bhgbrain` for `"event":"startup"` with `"config_path":"/data/config.json"` and the intended `embedding_provider` / `embedding_model`.
4. Verify a file-only edit in `/opt/bhgbrain/data/config.json` (e.g. `security.rate_limit_rpm`) takes effect after `sudo docker compose restart bhgbrain`.

Rollback: redeploy the previous image. No schema or data migration is involved.
