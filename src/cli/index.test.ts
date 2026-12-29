import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolContext } from '../tools/index.js';
import type { ErrorEnvelope, RestoreResult } from '../domain/types.js';
import type { MetricsCollector } from '../health/metrics.js';
import type pino from 'pino';

const retentionMocks = {
  runGc: vi.fn(),
  getTierStats: vi.fn(),
  listExpiringSoon: vi.fn(),
  buildMetadataForTier: vi.fn(),
  listArchive: vi.fn(),
  searchArchive: vi.fn(),
  restoreArchive: vi.fn(),
};

const distillationMocks = {
  runOnce: vi.fn(),
};

vi.mock('../config/index.js', () => ({
  loadConfig: vi.fn(),
  loadFileConfig: vi.fn(),
  deriveRuntimeConfig: vi.fn(),
  ensureDataDir: vi.fn(),
}));

vi.mock('../storage/sqlite.js', () => ({
  SqliteStore: class {},
}));

vi.mock('../storage/qdrant.js', () => ({
  QdrantStore: class {},
}));

vi.mock('../storage/index.js', () => ({
  StorageManager: class {},
}));

vi.mock('../embedding/index.js', () => ({
  createEmbeddingProvider: vi.fn(),
}));

vi.mock('../pipeline/index.js', () => ({
  WritePipeline: class {},
}));

vi.mock('../search/index.js', () => ({
  SearchService: class {},
}));

vi.mock('../backup/index.js', () => ({
  BackupService: class {},
}));

vi.mock('../health/index.js', () => ({
  HealthService: class {},
}));

vi.mock('../backup/retention.js', () => ({
  RetentionService: class {
    runGc = retentionMocks.runGc;
    getTierStats = retentionMocks.getTierStats;
    listExpiringSoon = retentionMocks.listExpiringSoon;
    buildMetadataForTier = retentionMocks.buildMetadataForTier;
    listArchive = retentionMocks.listArchive;
    searchArchive = retentionMocks.searchArchive;
    restoreArchive = retentionMocks.restoreArchive;
  },
}));

vi.mock('../pipeline/distillation.js', () => ({
  DistillationService: class {
    runOnce = distillationMocks.runOnce;
  },
}));

vi.mock('../pipeline/distillation-llm.js', () => ({
  DistillationLLMClient: class {},
}));

vi.mock('../health/metrics.js', () => ({
  MetricsCollector: class {},
}));

vi.mock('../health/logger.js', () => ({
  createLogger: vi.fn(),
}));

vi.mock('../resilience/index.js', () => ({
  CircuitBreaker: class {},
}));

vi.mock('../tools/index.js', () => ({
  handleTool: vi.fn(async (_ctx, name) => ({ ok: true, tool: name })),
}));

describe('CLI', () => {
  beforeEach(() => {
    retentionMocks.runGc.mockReset().mockResolvedValue({ deleted: 2 });
    retentionMocks.getTierStats.mockReset().mockReturnValue({
      archived: 3,
      unsynced_vectors: 1,
      counts: { T0: 1, T1: 2, T2: 3, T3: 4 },
    });
    retentionMocks.listExpiringSoon.mockReset().mockReturnValue([{
      id: '12345678-1234-1234-1234-123456789abc',
      retention_tier: 'T2',
      expires_at: '2026-04-01T00:00:00.000Z',
      summary: 'Expiring soon',
    }]);
    retentionMocks.buildMetadataForTier.mockReset().mockReturnValue({
      expires_at: '2026-04-01T00:00:00.000Z',
      decay_eligible: true,
      review_due: '2026-03-25T00:00:00.000Z',
    });
    retentionMocks.listArchive.mockReset().mockReturnValue([{ id: 'arch-1' }]);
    retentionMocks.searchArchive.mockReset().mockReturnValue([{ id: 'arch-2' }]);
    retentionMocks.restoreArchive.mockReset().mockResolvedValue({ restored: true });
    distillationMocks.runOnce.mockReset().mockResolvedValue({
      clustersFound: 1, distilled: 1, skipped: [], archived: 3, degraded: false, candidates: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    process.exitCode = undefined;
  });

  function createMockContext(): ToolContext {
    return {
      config: {
        retention: { max_memories: 500000, tier_budgets: { T0: null, T1: 100000, T2: 200000, T3: 200000 } },
      } as never,
      storage: {
        sqlite: {
          listMemories: vi.fn(() => [{
            id: '12345678-1234-1234-1234-123456789abc',
            type: 'semantic',
            summary: 'Remember this',
            tags: ['tag1'],
            importance: 0.7,
            created_at: '2026-03-19T00:00:00.000Z',
            retention_tier: 'T1',
            expires_at: '2026-04-01T00:00:00.000Z',
            decay_eligible: false,
            review_due: '2026-03-25T00:00:00.000Z',
          }]),
          getMemoryById: vi.fn((id: string) => id === 'missing'
            ? null
            : {
                id,
                type: 'semantic',
                summary: 'Memory',
                tags: ['tag1'],
                importance: 0.7,
                created_at: '2026-03-19T00:00:00.000Z',
                retention_tier: 'T1',
                expires_at: '2026-04-01T00:00:00.000Z',
                decay_eligible: false,
                review_due: '2026-03-25T00:00:00.000Z',
              }),
          updateMemory: vi.fn(),
          flushIfDirty: vi.fn(),
          countMemories: vi.fn(() => 10),
          listCollections: vi.fn(() => [{ name: 'general', count: 1 }]),
          listCategories: vi.fn(() => [{ name: 'policy', slot: 'custom', revision: 2 }]),
          getDbSizeBytes: vi.fn(() => 2048),
          listAudit: vi.fn(() => [{
            timestamp: '2026-03-19T00:00:00.000Z',
            operation: 'remember',
            memory_id: '12345678',
            namespace: 'global',
            client_id: 'cli',
          }]),
          close: vi.fn(),
        },
      } as never,
      health: {
        check: vi.fn(async () => ({ status: 'healthy' })),
      } as never,
      embedding: {} as never,
      pipeline: {} as never,
      search: {} as never,
      backup: {} as never,
      metrics: {} as never,
      logger: {} as never,
    };
  }

  async function runProgram(args: string[], context?: ToolContext) {
    const { createProgram } = await import('./index.js');
    const createContext = vi.fn(async () => context ?? createMockContext());
    await createProgram(createContext as never).parseAsync(['node', 'bhgbrain', ...args]);
    return { createContext };
  }

  it('reports --version equal to package.json version', async () => {
    const { createProgram } = await import('./index.js');
    const { PACKAGE_VERSION } = await import('../version.js');

    expect(createProgram(vi.fn() as never).version()).toBe(PACKAGE_VERSION);
  });

  it('exits with code 1 and logs a fatal error when config loading fails', async () => {
    const { loadFileConfig } = await import('../config/index.js');
    vi.mocked(loadFileConfig).mockImplementation(() => {
      throw new Error('Invalid config: embedding.provider');
    });

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { runCli } = await import('./index.js');
    await runCli(['node', 'bhgbrain', 'list']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith('Fatal error:', expect.any(Error));
    expect(String(errorSpy.mock.calls[0]?.[1])).toContain('Invalid config: embedding.provider');
  });

  it('covers memory and tool-backed commands', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handleTool } = await import('../tools/index.js');
    vi.mocked(handleTool).mockImplementation(async (_ctx, name) => {
      if (name === 'search') {
        return { results: [{ id: '12345678-1234-1234-1234-123456789abc', score: 0.9, summary: 'Search result' }] };
      }
      return { ok: true, tool: name };
    });

    const context = createMockContext();
    await runProgram(['list'], context);
    await runProgram(['search', 'query'], context);
    await runProgram(['show', '12345678-1234-1234-1234-123456789abc'], context);
    await runProgram(['show', 'missing'], context);
    await runProgram(['forget', '12345678-1234-1234-1234-123456789abc'], context);
    await runProgram(['category', 'list'], context);
    await runProgram(['category', 'get', 'policy'], context);
    await runProgram(['category', 'set', 'policy', '--content', 'content'], context);
    await runProgram(['backup', 'create'], context);
    await runProgram(['backup', 'list'], context);
    await runProgram(['backup', 'restore', 'backup.zip'], context);

    expect(handleTool).toHaveBeenCalledWith(context, 'category_get', {}, 'unknown', undefined, { caller: 'cli' });
    expect(handleTool).toHaveBeenCalledWith(context, 'category_get', { name: 'policy' }, 'unknown', undefined, { caller: 'cli' });
    for (const call of vi.mocked(handleTool).mock.calls) {
      expect(call[5]).toEqual({ caller: 'cli' });
    }
    expect(logSpy).toHaveBeenCalledWith('[12345678] (semantic) Remember this');
    expect(logSpy).toHaveBeenCalledWith('[12345678] score: 0.900  Search result');
    expect(errorSpy).toHaveBeenCalledWith('Memory missing not found.');
  });

  it('sets a non-zero exit code when a tool call returns an error envelope (align-runtime-entrypoint-contracts task 2.2)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { handleTool } = await import('../tools/index.js');
    vi.mocked(handleTool).mockImplementation(async () => (
      { error: { code: 'NOT_FOUND', message: 'Memory not found', retryable: false } }
    ));

    const context = createMockContext();
    await runProgram(['forget', '12345678-1234-1234-1234-123456789abc'], context);

    expect(process.exitCode).toBe(1);
  });

  it('leaves the exit code untouched on a successful tool call', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { handleTool } = await import('../tools/index.js');
    vi.mocked(handleTool).mockImplementation(async () => ({ ok: true }));

    const context = createMockContext();
    await runProgram(['forget', '12345678-1234-1234-1234-123456789abc'], context);

    expect(process.exitCode).toBeUndefined();
  });

  it('covers server and maintenance commands', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const execFileSync = vi.fn();
    const randomBytes = vi.fn(() => ({ toString: () => 'token-1234' }));
    vi.doMock('node:child_process', () => ({ execFileSync }));
    vi.doMock('node:crypto', () => ({ randomBytes }));

    const context = createMockContext();
    await runProgram(['server', 'start', '--stdio']);
    await runProgram(['server', 'status'], context);
    await runProgram(['server', 'token']);
    await runProgram(['gc', '--dry-run', '--tier', 'T2'], context);
    await runProgram(['distill', '--dry-run'], context);
    await runProgram(['stats', '--by-tier', '--expiring'], context);
    await runProgram(['health'], context);
    await runProgram(['audit'], context);

    expect(execFileSync).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(['--stdio']),
      { stdio: 'inherit' },
    );
    // align-runtime-entrypoint-contracts task 3.4: the spawned entry path
    // must be a real filesystem path (via fileURLToPath), not a raw file:
    // URL .pathname — which stays percent-encoded and, on Windows, keeps a
    // leading slash before the drive letter.
    const [, spawnArgs] = execFileSync.mock.calls[0] as [string, string[]];
    const entryPath = spawnArgs[0]!;
    expect(entryPath).not.toContain('file://');
    expect(entryPath).not.toMatch(/%[0-9A-Fa-f]{2}/);
    expect(entryPath.endsWith('index.js')).toBe(true);
    expect(logSpy).toHaveBeenCalledWith('New token: token-1234');
    expect(distillationMocks.runOnce).toHaveBeenCalledWith({ dryRun: true });
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(
      { clustersFound: 1, distilled: 1, skipped: [], archived: 3, degraded: false, candidates: [] },
      null, 2,
    ));
    expect(logSpy).toHaveBeenCalledWith('Total memories: 10');
    expect(logSpy).toHaveBeenCalledWith('  T0: 1');
    expect(logSpy).toHaveBeenCalledWith('  12345678 T2 expires 2026-04-01T00:00:00.000Z Expiring soon');
    expect(logSpy).toHaveBeenCalledWith('[2026-03-19T00:00:00.000Z] remember 12345678 ns:global client:cli');
  });

  // add-memory-distillation, task 5.4: a live (non-dry-run) `distill` reports
  // the DistillationResult summary, distinct from the --dry-run coverage
  // exercised in the sweep test above.
  it('runs a live distill and reports the DistillationResult summary', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    distillationMocks.runOnce.mockResolvedValueOnce({
      clustersFound: 2, distilled: 1, skipped: [{ reason: 'no_key', count: 1 }], archived: 3, degraded: false, candidates: [],
    });

    await runProgram(['distill']);

    expect(distillationMocks.runOnce).toHaveBeenCalledWith({ dryRun: false });
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(
      { clustersFound: 2, distilled: 1, skipped: [{ reason: 'no_key', count: 1 }], archived: 3, degraded: false, candidates: [] },
      null, 2,
    ));
  });

  it('covers tier and archive commands including missing-memory branches', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const context = createMockContext();
    await runProgram(['tier', 'show', '12345678-1234-1234-1234-123456789abc'], context);
    await runProgram(['tier', 'show', 'missing'], context);
    await runProgram(['tier', 'set', '12345678-1234-1234-1234-123456789abc', 'T2'], context);
    await runProgram(['tier', 'set', 'missing', 'T2'], context);
    await runProgram(['tier', 'list', '--tier', 'T1'], context);
    await runProgram(['archive', 'list'], context);
    await runProgram(['archive', 'search', 'query'], context);
    await runProgram(['archive', 'restore', 'arch-1'], context);

    expect(errorSpy).toHaveBeenCalledWith('Memory missing not found.');
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ ok: true, id: '12345678-1234-1234-1234-123456789abc', tier: 'T2' }, null, 2));
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify([{ id: 'arch-1' }], null, 2));
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ restored: true }, null, 2));
  });

  it('repair --from-qdrant calls bootstrapFromQdrant and prints summary', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const context = createMockContext();
    (context.storage as unknown as Record<string, unknown>).bootstrapFromQdrant = vi.fn(async () => 42);

    await runProgram(['repair', '--from-qdrant'], context);

    expect((context.storage as unknown as { bootstrapFromQdrant: ReturnType<typeof vi.fn> }).bootstrapFromQdrant).toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('[repair] hydrated 42 memories from Qdrant');
  });

  it('repair --from-qdrant scopes to the configured device by default', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const context = createMockContext();
    (context.config as unknown as { device: { id: string } }).device = { id: 'device-a' };
    const bootstrapMock = vi.fn(async () => 5);
    (context.storage as unknown as Record<string, unknown>).bootstrapFromQdrant = bootstrapMock;

    await runProgram(['repair', '--from-qdrant'], context);

    expect(bootstrapMock).toHaveBeenCalledWith(undefined, { deviceId: 'device-a', allDevices: false });
  });

  it('repair --from-qdrant --all-devices hydrates every device', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const context = createMockContext();
    (context.config as unknown as { device: { id: string } }).device = { id: 'device-a' };
    const bootstrapMock = vi.fn(async () => 9);
    (context.storage as unknown as Record<string, unknown>).bootstrapFromQdrant = bootstrapMock;

    await runProgram(['repair', '--from-qdrant', '--all-devices'], context);

    expect(bootstrapMock).toHaveBeenCalledWith(undefined, { deviceId: 'device-a', allDevices: true });
  });

  it('passes caller: cli on backup restore and repair --re-embed with expose_admin_tools off', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { handleTool } = await import('../tools/index.js');
    const context = createMockContext();
    (context.config as unknown as { security: { expose_admin_tools: boolean } }).security = { expose_admin_tools: false };

    await runProgram(['backup', 'restore', 'backup.bhgb'], context);
    await runProgram(['repair', '--re-embed'], context);

    expect(handleTool).toHaveBeenCalledWith(
      context, 'backup', { action: 'restore', path: 'backup.bhgb' }, 'unknown', undefined, { caller: 'cli' },
    );
    expect(handleTool).toHaveBeenCalledWith(
      context, 'repair', {
        mode: 're-embed', include_legacy: false, batch_size: 50, dry_run: false,
      }, 'unknown', undefined, { caller: 'cli' },
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('restores from a file outside the backups directory through the real handleTool (confine-backup-restore-path)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-cli-restore-'));
    try {
      mkdirSync(join(tempDir, 'backups'));
      const outsidePath = join(tempDir, 'copied-backup.bhgb');
      writeFileSync(outsidePath, 'copied-from-elsewhere');
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { handleTool } = await import('../tools/index.js');
      const actualTools = await vi.importActual<typeof import('../tools/index.js')>('../tools/index.js');
      const handleToolSpy = vi.mocked(handleTool).mockImplementation(actualTools.handleTool);
      const { BackupService: ActualBackupService } = await vi.importActual<typeof import('../backup/index.js')>('../backup/index.js');

      const context = createMockContext();
      (context.config as unknown as { data_dir: string }).data_dir = tempDir;
      context.metrics = { incCounter: vi.fn(), recordHistogram: vi.fn(), setGauge: vi.fn() } as unknown as MetricsCollector;
      context.logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
      const backup = new ActualBackupService(context.config, context.storage);
      const restored: RestoreResult = {
        memory_count: 2,
        metadata_activated: true,
        vector_reconciliation: { status: 'healthy', state: 'reconciled', unsynced_vectors: 0 },
      };
      const restoreSpy = vi.spyOn(backup, 'restore').mockResolvedValue(restored);
      context.backup = backup;

      await runProgram(['backup', 'restore', outsidePath], context);

      expect(handleToolSpy).toHaveBeenCalledWith(
        context, 'backup', { action: 'restore', path: outsidePath }, 'unknown', undefined, { caller: 'cli' },
      );
      expect(restoreSpy).toHaveBeenCalledWith(outsidePath);
      expect(process.exitCode).toBeUndefined();
      expect(logSpy).toHaveBeenCalledWith(JSON.stringify(restored, null, 2));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reports a missing restore file as an INVALID_INPUT envelope and exits 1 without throwing', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-cli-restore-'));
    try {
      mkdirSync(join(tempDir, 'backups'));
      const missingPath = join(tempDir, 'missing.bhgb');
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { handleTool } = await import('../tools/index.js');
      const actualTools = await vi.importActual<typeof import('../tools/index.js')>('../tools/index.js');
      vi.mocked(handleTool).mockImplementation(actualTools.handleTool);
      const { BackupService: ActualBackupService } = await vi.importActual<typeof import('../backup/index.js')>('../backup/index.js');

      const context = createMockContext();
      (context.config as unknown as { data_dir: string }).data_dir = tempDir;
      context.metrics = { incCounter: vi.fn(), recordHistogram: vi.fn(), setGauge: vi.fn() } as unknown as MetricsCollector;
      context.logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
      context.backup = new ActualBackupService(context.config, context.storage);

      await expect(runProgram(['backup', 'restore', missingPath], context)).resolves.toBeDefined();

      expect(process.exitCode).toBe(1);
      expect(logSpy).toHaveBeenCalledTimes(1);
      const printed = JSON.parse(logSpy.mock.calls[0]![0] as string) as ErrorEnvelope;
      expect(printed.error.code).toBe('INVALID_INPUT');
      expect(printed.error.message).toContain(`Backup file not found: ${missingPath}`);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('passes caller: cli on repair --reconcile with expose_admin_tools off', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { handleTool } = await import('../tools/index.js');
    // Earlier restore tests swap in the real implementation; pin the default
    // mock so this test only asserts the CLI's dispatch.
    vi.mocked(handleTool).mockImplementation(async (_ctx, name) => ({ ok: true, tool: name }));
    const context = createMockContext();
    (context.config as unknown as { security: { expose_admin_tools: boolean } }).security = { expose_admin_tools: false };

    await runProgram(['repair', '--reconcile'], context);

    expect(handleTool).toHaveBeenCalledWith(
      context, 'repair', {
        mode: 'reconcile', batch_size: 50, dry_run: false,
      }, 'unknown', undefined, { caller: 'cli' },
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('repair without flags shows error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const context = createMockContext();

    await runProgram(['repair'], context);

    expect(errorSpy).toHaveBeenCalledWith('Please specify a repair source. Available: --from-qdrant, --re-embed, --reconcile');
    expect(process.exitCode).toBe(1);
  });
});
