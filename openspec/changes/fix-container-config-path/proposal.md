## Why

In the container, BHGBrain reads `config.json` from one path and writes it to another (`AzureNativeSpec.md` §2.3, Linear BIG-1277).

- `loadFileConfig()` reads `--config=<path>`, or else `getDefaultConfigPath()`, which is built from `HOME` (`~/.bhgbrain/config.json` on Linux) and ignores `BHGBRAIN_DATA_DIR` (`src/config/index.ts`).
- `ensureDataDir()` writes `config.json` into the runtime data directory, which does honour `BHGBRAIN_DATA_DIR` (same file).
- The `Dockerfile` sets `BHGBRAIN_DATA_DIR=/data`, leaves `HOME=/home/node`, and runs `node dist/index.js` with no `--config`. Neither compose file passes `--config`.

So on first boot `/data/config.json` is written, and on every boot `/home/node/.bhgbrain/config.json` is read (missing, so defaults apply). Reproduced against `main` (`35c81d9`): after boot 1 wrote `$BHGBRAIN_DATA_DIR/config.json`, editing `embedding.provider` to `azure-foundry` and `llm.base_url` in that file and restarting with no `--config` still resolved `openai` and `https://api.openai.com/v1`.

**Impact:**

- Section 5.4 of `docs/deploy-azure-vm-tailscale.md` tells operators to edit `/opt/bhgbrain/data/config.json` (mounted at `/data/config.json`) to select Azure AI Foundry. That edit has no effect.
- Every setting without a `BHGBRAIN_*` environment override (embedding provider/model/dimensions, `llm.base_url`, schedules, feature flags, `security.expose_admin_tools`, rate limits) cannot be changed in a container.
- `bhgbrain` CLI commands run inside the container (`docker compose exec bhgbrain node dist/cli/index.js …`) call `loadFileConfig()` with no `--config`, so they read `/home/node/.bhgbrain/config.json` too.
- Passing `--config=<path>` today still makes `ensureDataDir()` write a second, unread `config.json` into the data directory, and crashes if that directory is not writable — blocking the read-only mounted config volume planned in `AzureNativeSpec.md` §5.2.

## What Changes

- **Read from the data directory when `--config` is absent.** `getDefaultConfigPath()` resolves to `$BHGBRAIN_DATA_DIR/config.json` when `BHGBRAIN_DATA_DIR` is set, and otherwise keeps the platform default (`%LOCALAPPDATA%\BHGBrain\config.json` on Windows, `~/.bhgbrain/config.json` on Linux/macOS). Both the server and the CLI resolve the path the same way, so a container needs no `--config` flag.
- **Write only to the config file that was read.** `ensureDataDir(config, configPath?)` persists first-boot defaults and `device.id` updates only to the resolved config path — never a second `config.json` under `data_dir` when `--config` points elsewhere (or when `data_dir` inside the file differs from the file's directory).
- **Tolerate read-only `--config` mounts.** When an explicit `--config` file (or its directory) is not writable — e.g. a mounted secret volume — `device.id` resolution still applies in memory and startup logs `config_write_skipped` instead of crashing or writing an unread file elsewhere.
- **Make the live effective config checkable.** The server's `startup` log event now includes `config_path`, `embedding_provider`, `embedding_model`, and `embedding_dimensions` (no secrets).
- **Tests and docs.** Unit and process-level restart tests cover the container layout and explicit `--config`. `docs/deploy-azure-vm-tailscale.md`, `README.md` (all five languages), and `AGENTS.md` name the exact file in each environment.

Non-goals: no new `BHGBRAIN_*` overrides, no change to the nine existing overrides or env-overrides-never-persisted rule, no `--config` flag added to the CLI, no Dockerfile or compose changes.

## Capabilities

### New Capabilities

### Modified Capabilities
- `runtime-entrypoint-contracts`: config file read and write paths resolve to the same file across host and container defaults, `--config`, and read-only config mounts.

## Impact

- Affected code: `src/config/index.ts` (`getDefaultConfigPath`, `parseConfigFile`, `resolveConfigPath`, `ensureDataDir`), `src/index.ts` (resolved config path + startup log fields).
- Affected tests: `src/config/index.test.ts` (updated write-path expectations plus new container/`--config` cases), new `src/config/container-startup.test.ts` spawning the real server across restarts.
- Behaviour outside a container: unchanged when `BHGBRAIN_DATA_DIR` is unset (default path under the home directory) and `--config=<path>` still takes precedence. If `BHGBRAIN_DATA_DIR` is set outside a container without `--config`, `config.json` is now read from that directory too — matching where it was already written.
- Existing containers: any edits operators previously made to `/data/config.json` (or `/opt/bhgbrain/data/config.json` on the VM) start taking effect on the first restart after upgrade. Operators who edited that file expecting it to apply should verify the `startup` log after redeploying.
- Docs: `docs/deploy-azure-vm-tailscale.md`, `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.zh-CN.md`, `AGENTS.md`; patch version bump via `npm version patch`.
- Tracking: Linear BIG-1277.
