## 1. Reproduction and config resolution

- [x] 1.1 Reproduce the defect against pre-change code: with `BHGBRAIN_DATA_DIR` set, `HOME` pointing elsewhere, and no `--config`, boot once, edit `$BHGBRAIN_DATA_DIR/config.json` (`embedding.provider`, `llm.base_url`), restart, and show the edit is ignored. Verify: recorded in proposal and covered by an automated test that fails before the fix.
- [x] 1.2 Update `getDefaultConfigPath()` and `parseConfigFile()` in `src/config/index.ts` so that without `--config`, `BHGBRAIN_DATA_DIR` selects `$BHGBRAIN_DATA_DIR/config.json` (and defaults `data_dir`), falling back to the platform home directory when unset. Add `resolveConfigPath(configPath?)`. Verify: unit tests cover both environments and `--config` precedence.
- [x] 1.3 Update `ensureDataDir(config, configPath?)` to write first-boot defaults and `device.id` updates only to the config path actually read, never a second `config.json` in the data directory, and to skip persistence with a `config_write_skipped` warning when an explicit `--config` target is missing or read-only instead of crashing. Verify: unit tests cover `data_dir` inside the file differing from the config path, explicit `--config` with `BHGBRAIN_DATA_DIR` set, and a read-only `--config` file/directory.
- [x] 1.4 Keep `BHGBRAIN_DATA_DIR` out of `parseConfigFile()`'s `data_dir` default (`getDefaultDataDir()` only) so `loadFileConfig()` stays file-only and `ensureDataDir()`'s `device.id` write-back never persists the env-derived directory into an explicit `--config` file. Verify: regression test in `src/config/index.test.ts` covers an explicit `--config` omitting `data_dir` and `device.id` across boots with and without `BHGBRAIN_DATA_DIR`.

## 2. Entrypoint and effective-config visibility

- [x] 2.1 In `src/index.ts`, resolve the config path once, pass it to `loadFileConfig`, `ensureDataDir`, and `deriveRuntimeConfig`, and add `config_path`, `embedding_provider`, `embedding_model`, and `embedding_dimensions` to the `startup` log event. Verify: process-level test asserts the log fields and `npm run lint` passes.
- [x] 2.2 Add a process-level restart test (`src/config/container-startup.test.ts`) spawning `src/index.ts` without `--config` in a simulated container (`HOME` and `BHGBRAIN_DATA_DIR` as separate temp dirs): first boot writes `$BHGBRAIN_DATA_DIR/config.json`, an edit to a file-only setting takes effect after restart, `startup` logs the effective values, and nothing is written under `HOME`. Verify: test fails on pre-change code and passes after the fix.

## 3. Documentation and version

- [x] 3.1 Update `docs/deploy-azure-vm-tailscale.md` to state explicitly that `/opt/bhgbrain/data/config.json` on the host is `/data/config.json` in the container, that it is both written and read when `--config` is absent, and how to check the `startup` log after a restart. Verify: §5.4, §9, and §10 agree.
- [x] 3.2 Update the Configuration and Docker Volume sections of `README.md` and mirror them in `README.de.md`, `README.es.md`, `README.fr.md`, and `README.zh-CN.md`, naming the container file (`/data/config.json`), the `BHGBRAIN_DATA_DIR` rule, the host defaults, and `--config` precedence. Verify: all five READMEs match section-for-section.
- [x] 3.3 Update `AGENTS.md` (Configuration System) with the config path resolution order. Verify: matches `src/config/index.ts`.
- [x] 3.4 Run `npm run lint` and `npm test`, commit the change, then bump the patch version from a clean tree with `npm version patch --no-git-tag-version`. Verify: `package.json` and `package-lock.json` agree.

## 4. Deployment verification (manual, after merge)

- [ ] 4.1 Before redeploying `bhgbrain-vm`, confirm on the live VM whether `/opt/bhgbrain/data/config.json` has edits that were previously ignored, and record its effective settings. Verify: `startup` log and `/health` inspected.
- [ ] 4.2 Redeploy `bhgbrain-vm`, confirm the `startup` log reports `"config_path":"/data/config.json"` and the intended embedding provider/model, change a file-only setting in `/opt/bhgbrain/data/config.json`, run `sudo docker compose restart bhgbrain`, and confirm the new setting takes effect.
