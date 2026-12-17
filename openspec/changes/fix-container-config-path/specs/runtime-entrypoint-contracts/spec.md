## ADDED Requirements

### Requirement: Configuration read and write paths SHALL resolve to the same file
When `--config=<path>` is supplied, the server and CLI SHALL read that file and SHALL NOT write a `config.json` into the data directory. When `--config` is absent, both entrypoints SHALL read `$BHGBRAIN_DATA_DIR/config.json` if `BHGBRAIN_DATA_DIR` is set, and otherwise the platform default config path under the home directory (`%LOCALAPPDATA%\BHGBrain\config.json` on Windows, `~/.bhgbrain/config.json` on Linux/macOS). Any first-boot or `device.id` persistence SHALL write only to that same resolved file.

#### Scenario: Container restart picks up edits to the data-directory config
- **WHEN** `BHGBRAIN_DATA_DIR=/data` is set with no `--config` flag
- **AND** first boot creates `/data/config.json`
- **AND** an operator edits a file-only setting (such as `embedding.provider` or `llm.base_url`) in `/data/config.json` and restarts
- **THEN** the restarted process resolves the edited setting
- **AND** no config file is written under `$HOME/.bhgbrain`

#### Scenario: Explicit `--config` never writes an unread config into the data directory
- **WHEN** the server starts with `--config=/config/config.json` and `BHGBRAIN_DATA_DIR=/data`
- **THEN** settings are read from `/config/config.json`
- **AND** no `config.json` is written to `/data`

#### Scenario: Config file sets a different data_dir
- **WHEN** `~/.bhgbrain/config.json` sets `"data_dir": "/mnt/bhgbrain"` with no `--config` and no `BHGBRAIN_DATA_DIR`
- **THEN** storage and backups use `/mnt/bhgbrain`
- **AND** any config write goes to `~/.bhgbrain/config.json`, not `/mnt/bhgbrain/config.json`

#### Scenario: Host default is unchanged without BHGBRAIN_DATA_DIR
- **WHEN** neither `--config` nor `BHGBRAIN_DATA_DIR` is set
- **THEN** the config path is the platform default under the home directory

### Requirement: Read-only explicit config mounts SHALL NOT fail startup or redirect writes
When an explicit `--config` file or its directory is not writable, the server SHALL keep resolved runtime values (including `device.id`) in memory, log `config_write_skipped`, and continue startup without writing to any other path.

#### Scenario: Mounted secret config is read-only
- **WHEN** the server starts with `--config=/config/config.json` on a read-only mount and `BHGBRAIN_DEVICE_ID` is set
- **THEN** startup succeeds using the mounted settings and the environment device id
- **AND** no `config.json` is written to the data directory

### Requirement: Server startup SHALL log the effective config path and embedding settings
The server's `startup` log event SHALL include the resolved `config_path` and the active `embedding_provider`, `embedding_model`, and `embedding_dimensions` so an operator can verify the live configuration without exposing secrets.

#### Scenario: Operator checks live configuration after restart
- **WHEN** the server starts in a container
- **THEN** the `startup` log record names `/data/config.json` and the active embedding provider, model, and dimensions
