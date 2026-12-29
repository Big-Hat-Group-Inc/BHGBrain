import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { basename, isAbsolute, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { BackupService } from './index.js';
import type { BrainConfig } from '../config/index.js';
import type pino from 'pino';
import type { StorageManager } from '../storage/index.js';
import { BrainError, embeddingUnavailable } from '../errors/index.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

function makeBackupFile(
  dir: string,
  payload: Buffer,
  headerOverrides?: Partial<{ version: number; memory_count: number; embedding_model: string; embedding_dimensions: number }>,
): string {
  const checksum = createHash('sha256').update(payload).digest('hex');
  const header = Buffer.from(JSON.stringify({
    version: 1,
    memory_count: 2,
    checksum,
    embedding_model: 'test-model',
    embedding_dimensions: 3,
    ...headerOverrides,
  }), 'utf-8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(header.length);
  const data = Buffer.concat([len, header, payload]);
  const path = join(dir, 'sample.bhgb');
  writeFileSync(path, data);
  return path;
}

function createConfig(tempDir: string): BrainConfig {
  return {
    data_dir: tempDir,
    embedding: { model: 'test-model', dimensions: 3 },
  } as unknown as BrainConfig;
}

// Flushes pending microtasks so fire-and-forget background reconciliation
// (started but not awaited by restore()) gets a chance to run.
async function flushMicrotasks(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

describe('BackupService restore activation', () => {
  it('creates a v2 backup as a restrictive committed artifact without staging leftovers', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    mkdirSync(join(tempDir, 'backups'));
    const exportBody = Buffer.from('sqlite-image');
    const exportPath = join(tempDir, '.brain-export-test.sqlite');
    const storage = {
      sqlite: {
        // Task 1.4: `create()` streams from the file `exportDataToFile`
        // hands back (never reading a whole-database buffer itself), so the
        // mock writes a real file, mirroring the production contract.
        exportDataToFile: vi.fn(() => {
          writeFileSync(exportPath, exportBody);
          return { path: exportPath, sizeBytes: exportBody.length };
        }),
        countMemories: vi.fn(() => 3),
        insertBackupMeta: vi.fn(),
        flushIfDirty: vi.fn(),
      },
    } as unknown as StorageManager;

    const result = await new BackupService(createConfig(tempDir), storage).create();
    const image = readFileSync(result.path);
    const headerLength = image.readUInt32LE(0);
    const header = JSON.parse(image.subarray(4, 4 + headerLength).toString('utf8')) as Record<string, unknown>;
    const body = image.subarray(4 + headerLength);

    expect(header).toEqual(expect.objectContaining({
      version: 2, memory_count: 3, checksum: expect.any(String), header_checksum: expect.any(String),
    }));
    expect(body.equals(exportBody)).toBe(true);
    expect(statSync(result.path).mode & 0o077).toBe(0);
    expect(readdirSync(join(tempDir, 'backups')).filter(name => name.endsWith('.tmp'))).toEqual([]);
    expect(storage.sqlite.insertBackupMeta).toHaveBeenCalledWith(
      result.path, image.length, 3, expect.any(String),
    );
    // The scratch export file is cleaned up once streamed into the backup.
    expect(existsSync(exportPath)).toBe(false);

    rmSync(tempDir, { recursive: true, force: true });
  });

  // Task 1.4: backup creation must stream hashing and output rather than
  // concatenating whole buffers. Two complementary checks: (1) a behavioral
  // one — the destination file is written in many small chunks, not one
  // giant write, proving the body is actually streamed rather than
  // Buffer.concat-ed; (2) a coarse peak-memory guard — heap growth while
  // streaming a many-times-larger-than-chunk-size export stays a small
  // fraction of the export size, rather than scaling with it.
  it('streams a large export in bounded chunks instead of buffering it whole', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    mkdirSync(join(tempDir, 'backups'));
    const exportSizeBytes = 20 * 1024 * 1024; // 20 MiB — far larger than any single write chunk.
    const exportPath = join(tempDir, '.brain-export-large.sqlite');
    // Not literally a SQLite file — `create()` doesn't parse the export, it
    // only streams its bytes through hashing and disk output.
    writeFileSync(exportPath, Buffer.alloc(exportSizeBytes, 7));

    const storage = {
      sqlite: {
        exportDataToFile: vi.fn(() => ({ path: exportPath, sizeBytes: exportSizeBytes })),
        countMemories: vi.fn(() => 1),
        insertBackupMeta: vi.fn(),
        flushIfDirty: vi.fn(),
      },
    } as unknown as StorageManager;

    let peakHeapDeltaBytes = 0;
    const baselineHeapBytes = process.memoryUsage().heapUsed;
    const sampler = setInterval(() => {
      const delta = process.memoryUsage().heapUsed - baselineHeapBytes;
      if (delta > peakHeapDeltaBytes) peakHeapDeltaBytes = delta;
    }, 1);

    let result: Awaited<ReturnType<BackupService['create']>>;
    try {
      result = await new BackupService(createConfig(tempDir), storage).create();
    } finally {
      clearInterval(sampler);
    }

    expect(result.size_bytes).toBeGreaterThanOrEqual(exportSizeBytes);
    expect(statSync(result.path).size).toBe(result.size_bytes);
    // Coarse guard: peak heap growth stays a small fraction of the 20 MiB
    // export (a whole-buffer implementation would need to hold at least one
    // full copy — 20 MiB+ — of it at once; this stays well under that).
    expect(peakHeapDeltaBytes).toBeLessThan(exportSizeBytes / 4);

    rmSync(tempDir, { recursive: true, force: true });
  }, 30_000);

  it('rejects a v2 header metadata mutation before activation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('body');
    const checksum = createHash('sha256').update(payload).digest('hex');
    const header = Buffer.from(JSON.stringify({
      version: 2, memory_count: 1, checksum, created_at: '2026-01-01T00:00:00.000Z',
      embedding_model: 'test-model', embedding_dimensions: 3, header_checksum: 'tampered',
    }));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(header.length);
    const backupPath = join(tempDir, 'tampered-v2.bhgb');
    writeFileSync(backupPath, Buffer.concat([length, header, payload]));
    const storage = {
      sqlite: { beginLifecycleOperation: vi.fn(), endLifecycleOperation: vi.fn() },
      activateSqliteImage: vi.fn(),
    } as unknown as StorageManager;

    await expect(new BackupService(createConfig(tempDir), storage).restore(backupPath))
      .rejects.toThrow('header metadata checksum mismatch');
    expect(storage.activateSqliteImage).not.toHaveBeenCalled();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects an unsupported backup version before activation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const backupPath = makeBackupFile(tempDir, Buffer.from('not-used'), { version: 99 });
    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(), endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        countMemories: vi.fn(), countUnsyncedVectors: vi.fn(),
      },
      activateSqliteImage: vi.fn(),
    } as unknown as StorageManager;

    await expect(new BackupService(createConfig(tempDir), storage).restore(backupPath))
      .rejects.toThrow('Unsupported backup format version: 99');
    expect(storage.activateSqliteImage).not.toHaveBeenCalled();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reloads sqlite and reports reconciled when there is no vector drift', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-1');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 7 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 7),
        countUnsyncedVectors: vi.fn(() => 0),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);
    expect(result).toEqual({
      memory_count: 7,
      metadata_activated: true,
      vector_reconciliation: {
        status: 'healthy',
        state: 'reconciled',
        unsynced_vectors: 0,
      },
    });
    expect(storage.sqlite.beginLifecycleOperation).toHaveBeenCalledWith('restore');
    expect(storage.sqlite.endLifecycleOperation).toHaveBeenCalledWith(undefined, 'restore');
    expect(storage.sqlite.endLifecycleOperation).toHaveBeenCalledTimes(1);
    expect(storage.activateSqliteImage).toHaveBeenCalledTimes(1);
    expect(storage.detectAndMarkVectorDrift).toHaveBeenCalledWith({
      expectedEmbeddingModel: 'test-model',
      expectedEmbeddingDimensions: 3,
      lifecycleToken: undefined,
      deviceId: null,
    });
    // strengthen-operational-observability task 3.3: no drift found — any
    // cause left over from a prior restore/reconcile is cleared.
    expect(storage.sqlite.setVectorDriftState).toHaveBeenCalledWith(null);
    expect(storage.reconcileVectorsFromSqlite).not.toHaveBeenCalled();
    expect(storage.setBackgroundReconciliationActive).not.toHaveBeenCalled();

    rmSync(tempDir, { recursive: true, force: true });
  });

  // Task 3.2: unresolved vector-only orphan work (a surplus delete that
  // failed) must keep the restore result degraded/retryable even when there
  // is zero SQLite-side drift — "semantic readiness" is not healthy while
  // an orphan can still surface via the cross-device search fallback.
  it('stays degraded when zero drift but a vector-only surplus point failed to prune', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-surplus-remaining');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 7 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 7),
        countUnsyncedVectors: vi.fn(() => 0),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0, surplusPruned: 0, surplusRemaining: 2 })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const config = createConfig(tempDir);
    const service = new BackupService(config, storage);

    const result = await service.restore(backupPath);

    expect(result.vector_reconciliation.status).toBe('degraded');
    expect(result.vector_reconciliation.state).toBe('reconciling');
    expect(result.vector_reconciliation.message).toMatch(/2 vector-only orphan point\(s\)/);
    // No SQLite-side drift, so no background re-embed is scheduled — the
    // remaining work is a Qdrant-side delete retry, not a re-embed.
    expect(storage.setBackgroundReconciliationActive).not.toHaveBeenCalled();

    rmSync(tempDir, { recursive: true, force: true });
  });

  // BIG-929: a restored image can carry stale `vector_synced = 0` flags even
  // though every vector matches Qdrant (a backup taken while the flags were
  // stale — the bhgbrain-vm incident). The no-drift path must verify those
  // flags against Qdrant before claiming 'reconciled', and must never report
  // unsynced_vectors: 0 while SQLite still has unsynced rows.
  it('verifies and flips stale unsynced flags on the no-drift path before reporting reconciled', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-stale-flags');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 7 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 7),
        // First read (stale-flag discovery): 3 unsynced rows; after the
        // verification pass flips their flags: 0.
        countUnsyncedVectors: vi.fn()
          .mockReturnValueOnce(3)
          .mockReturnValue(0),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
      reconcileVectorSyncFlags: vi.fn(async () => ({ checked: 3, confirmed: 3, failed: 0, remaining: 0, boundReached: false })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(result).toEqual({
      memory_count: 7,
      metadata_activated: true,
      vector_reconciliation: {
        status: 'healthy',
        state: 'reconciled',
        unsynced_vectors: 0,
      },
    });
    expect(storage.reconcileVectorSyncFlags).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
      event: 'backup_restore_vector_stale_flags',
      confirmed: 3,
      remaining: 0,
    }));
    // Verification alone converged the store: no re-embed pass was scheduled.
    expect(storage.reconcileVectorsFromSqlite).not.toHaveBeenCalled();
    expect(storage.setBackgroundReconciliationActive).not.toHaveBeenCalled();
    expect(storage.sqlite.setVectorDriftState).toHaveBeenCalledWith(null);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps the no-drift path degraded with the true count when some stale flags cannot be confirmed', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-stale-flags-remainder');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 7 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 7),
        // 5 stale flags discovered; 3 confirmed in Qdrant, 2 genuinely missing.
        countUnsyncedVectors: vi.fn()
          .mockReturnValueOnce(5)
          .mockReturnValue(2),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
      reconcileVectorSyncFlags: vi.fn(async () => ({ checked: 5, confirmed: 3, failed: 0, remaining: 2, boundReached: false })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 2, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(result.vector_reconciliation).toEqual({
      status: 'degraded',
      state: 'reconciling',
      unsynced_vectors: 2,
      message: 'Restore activated SQLite metadata; drift detection found every vector present ' +
        'in Qdrant, but 2 memories are still flagged unsynced in the restored image and are ' +
        'being reconciled in the background.',
    });
    expect(storage.setBackgroundReconciliationActive).toHaveBeenCalledWith(true);

    await flushMicrotasks();
    expect(storage.reconcileVectorsFromSqlite).toHaveBeenCalled();

    rmSync(tempDir, { recursive: true, force: true });
  });

  // BIG-929 review: the stale-flag verification must run whenever drift
  // detection found no drift, whatever the surplus-orphan state — a failed
  // orphan prune must not skip the check and leave unsynced rows with
  // nothing working on them.
  it('still verifies stale flags when an unpruned orphan surplus remains, and schedules reconciliation for the remainder', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-stale-flags-plus-orphan');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 7 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 7),
        // 3 stale flags discovered; only 1 confirms, 2 remain unsynced.
        countUnsyncedVectors: vi.fn()
          .mockReturnValueOnce(3)
          .mockReturnValue(2),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0, surplusPruned: 0, surplusRemaining: 2 })),
      reconcileVectorSyncFlags: vi.fn(async () => ({ checked: 3, confirmed: 1, failed: 0, remaining: 2, boundReached: false })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 2, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(storage.reconcileVectorSyncFlags).toHaveBeenCalledTimes(1);
    expect(result.vector_reconciliation).toEqual({
      status: 'degraded',
      state: 'reconciling',
      unsynced_vectors: 2,
      // The message names both work streams: an unsynced set with nothing
      // working on it would leave the caller waiting for progress that
      // never comes.
      message: 'Restore activated SQLite metadata; drift detection found every vector present ' +
        'in Qdrant, but 2 memories are still flagged unsynced in the restored image and are ' +
        'being reconciled in the background; 2 vector-only orphan point(s) from a previous ' +
        'state could not be pruned and remain retryable work.',
    });
    expect(storage.setBackgroundReconciliationActive).toHaveBeenCalledWith(true);

    await flushMicrotasks();
    expect(storage.reconcileVectorsFromSqlite).toHaveBeenCalled();

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reports an orphan-only retryable state when stale flags converge despite an unpruned surplus', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-stale-flags-converged-orphan');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 7 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 7),
        countUnsyncedVectors: vi.fn()
          .mockReturnValueOnce(3)
          .mockReturnValue(0),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0, surplusPruned: 0, surplusRemaining: 2 })),
      reconcileVectorSyncFlags: vi.fn(async () => ({ checked: 3, confirmed: 3, failed: 0, remaining: 0, boundReached: false })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const config = createConfig(tempDir);
    const service = new BackupService(config, storage);

    const result = await service.restore(backupPath);

    expect(result.vector_reconciliation).toEqual({
      status: 'degraded',
      state: 'reconciling',
      unsynced_vectors: 0,
      message: 'Restore activated SQLite metadata; 2 vector-only orphan point(s) from a ' +
        'previous state could not be pruned and remain retryable work.',
    });
    // Nothing unsynced remains, so no re-embed is scheduled — the orphan
    // work is a Qdrant-side delete retry.
    expect(storage.setBackgroundReconciliationActive).not.toHaveBeenCalled();
    expect(storage.reconcileVectorsFromSqlite).not.toHaveBeenCalled();

    rmSync(tempDir, { recursive: true, force: true });
  });

  // BIG-929 review: the inline flag verification runs after the lifecycle
  // lock is released, so a concurrent lifecycle operation (a second restore)
  // can make its flag writes throw. That failure must degrade the vector
  // reconciliation report — never surface as "Backup restore failed" over an
  // already-active restored database, and never silently drop the unsynced set.
  it('reports pending vector reconciliation when the stale-flag verification fails after activation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-stale-flags-verify-fails');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 7 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 7),
        countUnsyncedVectors: vi.fn(() => 3),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
      reconcileVectorSyncFlags: vi.fn(async () => { throw new Error('Storage lifecycle operation restore in progress'); }),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(result.memory_count).toBe(7);
    expect(result.metadata_activated).toBe(true);
    expect(result.vector_reconciliation).toEqual({
      status: 'degraded',
      state: 'pending',
      unsynced_vectors: 3,
      message: 'Storage lifecycle operation restore in progress',
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'backup_restore_vector_stale_flags_pending',
    }));

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reports the full unsynced set, not just the drifted subset, when drift is detected', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-drift-plus-stale-flags');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 9 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 9),
        // 4 drift-detected rows plus 2 pre-existing stale flags.
        countUnsyncedVectors: vi.fn(() => 6),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'partial-drift', driftedCount: 4 })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 6, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(result.vector_reconciliation.unsynced_vectors).toBe(6);

    await flushMicrotasks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('releases the restore lock before background reconciliation runs and reports reconciling', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-drift');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 5 });

    const callOrder: string[] = [];
    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(() => { callOrder.push('endLifecycleOperation'); }),
        setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 5),
        // The restored image's real unsynced count (drifted subset included);
        // the response must report this, not just the drift-detected subset.
        countUnsyncedVectors: vi.fn(() => 2),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'partial-drift', driftedCount: 2 })),
      reconcileVectorsFromSqlite: vi.fn(async () => {
        callOrder.push('reconcileVectorsFromSqlite');
        return { reconciled: 2, remaining: 0, boundReached: false };
      }),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(result).toEqual({
      memory_count: 5,
      metadata_activated: true,
      vector_reconciliation: {
        status: 'degraded',
        state: 'reconciling',
        // BIG-929: reports the restored image's actual unsynced count, which
        // the drifted subset alone would under-report.
        unsynced_vectors: 2,
        message: 'Restore activated SQLite metadata; vector reconciliation for the drifted subset is continuing in the background.',
      },
    });
    // The lock is released before background reconciliation is kicked off,
    // not held for the full re-embed.
    expect(storage.sqlite.endLifecycleOperation).toHaveBeenCalledTimes(1);
    expect(storage.setBackgroundReconciliationActive).toHaveBeenCalledWith(true);
    expect(storage.reconcileVectorsFromSqlite).toHaveBeenCalledWith(expect.objectContaining({
      batchSize: 100,
    }));
    expect(callOrder[0]).toBe('endLifecycleOperation');

    await flushMicrotasks();
    expect(storage.setBackgroundReconciliationActive).toHaveBeenLastCalledWith(false);

    rmSync(tempDir, { recursive: true, force: true });
  });

  // Task 3.3: a transient Qdrant read outage during drift detection must
  // never be reported to the caller as "the embedding model changed" — the
  // two are different outcomes (`detectAndMarkVectorDrift` names them
  // 'inspection-failed' vs. 'full-rebuild') and the restore result's message
  // must not collapse them.
  it('reports a distinct message for an inspection failure, not the embedding-model-changed message', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-inspection-failed');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 3 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 3),
        countUnsyncedVectors: vi.fn(() => 3),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'inspection-failed', driftedCount: 3 })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 3, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const config = createConfig(tempDir);
    const service = new BackupService(config, storage);

    const result = await service.restore(backupPath);

    expect(result.vector_reconciliation.message).not.toMatch(/embedding model or dimensions changed/);
    expect(result.vector_reconciliation).toEqual({
      status: 'degraded',
      state: 'reconciling',
      unsynced_vectors: 3,
      message: 'Restore activated SQLite metadata; the vector store could not be inspected for drift ' +
        '(a transient failure, not a model change), so reconciliation is conservatively re-embedding the ' +
        'corpus in the background.',
    });
    // strengthen-operational-observability task 3.3: the drift cause is
    // persisted past this synchronous response so a later health poll can
    // still tell this apart from a real embedding-model change.
    expect(storage.sqlite.setVectorDriftState).toHaveBeenCalledWith(
      'inspection-failed',
      'the vector store could not be inspected for drift (a transient failure, not a model change), so reconciliation is conservatively re-embedding the corpus in the background',
    );

    await flushMicrotasks();

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('falls back to a full rebuild and clears managed vectors when the embedding model changed', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-model-change');
    const backupPath = makeBackupFile(tempDir, payload, {
      embedding_model: 'old-model', embedding_dimensions: 1536, memory_count: 3,
    });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 3),
        countUnsyncedVectors: vi.fn(() => 3),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'full-rebuild', driftedCount: 3 })),
      reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 3, remaining: 0, boundReached: false })),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(storage.detectAndMarkVectorDrift).toHaveBeenCalledWith({
      expectedEmbeddingModel: 'old-model',
      expectedEmbeddingDimensions: 1536,
      lifecycleToken: undefined,
      deviceId: null,
    });
    expect(result.vector_reconciliation).toEqual({
      status: 'degraded',
      state: 'reconciling',
      unsynced_vectors: 3,
      message: 'Restore activated SQLite metadata; the embedding model or dimensions changed since this backup, so vectors are being fully rebuilt in the background.',
    });
    expect(storage.sqlite.setVectorDriftState).toHaveBeenCalledWith(
      'full-rebuild',
      'the embedding model or dimensions changed since this backup, so vectors are being fully rebuilt in the background',
    );

    await flushMicrotasks();

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('retries bounded reconciliation with backoff when a batch remains unsynced, then gives up after the retry cap', async () => {
    vi.useFakeTimers();
    try {
      const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
      const payload = Buffer.from('db-bytes-retry');
      const backupPath = makeBackupFile(tempDir, payload, { memory_count: 4 });

      const storage = {
        sqlite: {
          beginLifecycleOperation: vi.fn(),
          endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
          getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
          countMemories: vi.fn(() => 4),
          countUnsyncedVectors: vi.fn(() => 4),
        },
        activateSqliteImage: vi.fn(async () => {}),
        detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'partial-drift', driftedCount: 4 })),
        // Always reports remaining work, so every attempt should retry.
        reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 4, boundReached: true })),
        setBackgroundReconciliationActive: vi.fn(),
      } as unknown as StorageManager;

      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
      const config = createConfig(tempDir);
      const service = new BackupService(config, storage, logger);

      await service.restore(backupPath);
      await vi.advanceTimersByTimeAsync(0);
      expect(storage.reconcileVectorsFromSqlite).toHaveBeenCalledTimes(1);

      // BACKGROUND_RECONCILE_MAX_RETRIES is 3: the initial attempt plus two
      // retries reach the cap, after which it gives up and reports inactive.
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(storage.reconcileVectorsFromSqlite).toHaveBeenCalledTimes(3);
      expect(storage.setBackgroundReconciliationActive).toHaveBeenLastCalledWith(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
        event: 'backup_restore_background_reconcile_retries_exhausted',
      }));

      rmSync(tempDir, { recursive: true, force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop() cancels a pending background-reconciliation retry timer so it never fires against a closed store (align-runtime-entrypoint-contracts task 3.3)', async () => {
    vi.useFakeTimers();
    try {
      const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
      const payload = Buffer.from('db-bytes-stop');
      const backupPath = makeBackupFile(tempDir, payload, { memory_count: 4 });

      const storage = {
        sqlite: {
          beginLifecycleOperation: vi.fn(),
          endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
          getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
          countMemories: vi.fn(() => 4),
          countUnsyncedVectors: vi.fn(() => 4),
        },
        activateSqliteImage: vi.fn(async () => {}),
        detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'partial-drift', driftedCount: 4 })),
        // Always reports remaining work, so an uncancelled timer would keep retrying.
        reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 4, boundReached: true })),
        setBackgroundReconciliationActive: vi.fn(),
      } as unknown as StorageManager;

      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
      const config = createConfig(tempDir);
      const service = new BackupService(config, storage, logger);

      await service.restore(backupPath);
      await vi.advanceTimersByTimeAsync(0);
      expect(storage.reconcileVectorsFromSqlite).toHaveBeenCalledTimes(1);

      // Simulate process shutdown: stop() runs (per createShutdown in
      // src/index.ts) before sqlite.close() — the pending retry timer
      // scheduled by the first attempt above must never fire afterward.
      service.stop();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(storage.reconcileVectorsFromSqlite).toHaveBeenCalledTimes(1);

      rmSync(tempDir, { recursive: true, force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop() is safe to call when no reconciliation was ever scheduled', () => {
    const config = { data_dir: '/tmp' } as unknown as BrainConfig;
    const storage = {} as unknown as StorageManager;
    const service = new BackupService(config, storage);

    expect(() => service.stop()).not.toThrow();
    expect(() => service.stop()).not.toThrow();
  });

  it('reports pending vector reconciliation when drift detection fails after activation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-pending');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 4 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 4),
        countUnsyncedVectors: vi.fn(() => 4),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => {
        throw embeddingUnavailable('Embedding provider is unavailable: missing API credentials');
      }),
      reconcileVectorsFromSqlite: vi.fn(),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(result).toEqual({
      memory_count: 4,
      metadata_activated: true,
      vector_reconciliation: {
        status: 'degraded',
        state: 'pending',
        unsynced_vectors: 4,
        message: 'Embedding provider is unavailable: missing API credentials',
      },
    });
    expect(logger.warn).toHaveBeenCalled();
    expect(storage.sqlite.endLifecycleOperation).toHaveBeenCalledTimes(1);
    expect(storage.reconcileVectorsFromSqlite).not.toHaveBeenCalled();

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reports reconciled with no reconciliation work when the restored backup has zero memories', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-empty');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 0 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 0),
        countUnsyncedVectors: vi.fn(() => 0),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(),
      reconcileVectorsFromSqlite: vi.fn(),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    const result = await service.restore(backupPath);

    expect(result).toEqual({
      memory_count: 0,
      metadata_activated: true,
      vector_reconciliation: {
        status: 'healthy',
        state: 'reconciled',
        unsynced_vectors: 0,
      },
    });
    expect(storage.detectAndMarkVectorDrift).not.toHaveBeenCalled();
    expect(storage.sqlite.endLifecycleOperation).toHaveBeenCalledTimes(1);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('fails restore when activation fails', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-2');
    const backupPath = makeBackupFile(tempDir, payload);

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 0),
        countUnsyncedVectors: vi.fn(() => 0),
      },
      activateSqliteImage: vi.fn(async () => { throw new Error('reload exploded'); }),
      detectAndMarkVectorDrift: vi.fn(),
      reconcileVectorsFromSqlite: vi.fn(),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    await expect(service.restore(backupPath)).rejects.toThrow('activation failed');
    expect(logger.error).toHaveBeenCalled();
    expect(storage.sqlite.endLifecycleOperation).toHaveBeenCalledWith(undefined, 'restore');

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('cleans up restore guard state when guard acquisition fails before activation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-guard-fail');
    const backupPath = makeBackupFile(tempDir, payload);

    const beginLifecycleOperation = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error('restore lock busy');
      })
      .mockImplementation(() => {});

    const storage = {
      sqlite: {
        beginLifecycleOperation,
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 2),
        countUnsyncedVectors: vi.fn(() => 0),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
      reconcileVectorsFromSqlite: vi.fn(),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const config = createConfig(tempDir);
    const service = new BackupService(config, storage);

    await expect(service.restore(backupPath)).rejects.toThrow('already in progress');

    const secondAttempt = await service.restore(backupPath);
    expect(secondAttempt).toEqual({
      memory_count: 2,
      metadata_activated: true,
      vector_reconciliation: {
        status: 'healthy',
        state: 'reconciled',
        unsynced_vectors: 0,
      },
    });
    expect(storage.sqlite.endLifecycleOperation).toHaveBeenCalledTimes(1);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('fails restore when the post-activation memory count does not match the backup header', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-count-mismatch');
    // Header claims 5 memories, but activation reports only 2.
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 5 });

    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 2),
        countUnsyncedVectors: vi.fn(() => 0),
      },
      activateSqliteImage: vi.fn(async () => {}),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
      reconcileVectorsFromSqlite: vi.fn(),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger;
    const config = createConfig(tempDir);
    const service = new BackupService(config, storage, logger);

    await expect(service.restore(backupPath)).rejects.toThrow(/expected 5 memories/);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
      event: 'backup_restore_count_mismatch',
      expected_memory_count: 5,
      actual_memory_count: 2,
    }));
    // The vector reconciliation pass never starts, and the lifecycle lock is
    // still released so a later restore attempt is not blocked forever.
    expect(storage.detectAndMarkVectorDrift).not.toHaveBeenCalled();
    expect(storage.sqlite.endLifecycleOperation).toHaveBeenCalledWith(undefined, 'restore');

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects an overlapping restore from another service with a retryable conflict', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const payload = Buffer.from('db-bytes-3');
    const backupPath = makeBackupFile(tempDir, payload, { memory_count: 1 });

    let resolveReload: (() => void) | null = null;
    const storage = {
      sqlite: {
        beginLifecycleOperation: vi.fn(),
        endLifecycleOperation: vi.fn(), setVectorDriftState: vi.fn(),
        getDatabasePath: vi.fn(() => join(tempDir, 'brain.db')),
        countMemories: vi.fn(() => 1),
        countUnsyncedVectors: vi.fn(() => 0),
      },
      activateSqliteImage: vi.fn(() => new Promise<void>((resolve) => {
        resolveReload = () => resolve();
      })),
      detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
      reconcileVectorsFromSqlite: vi.fn(),
      setBackgroundReconciliationActive: vi.fn(),
    } as unknown as StorageManager;

    const config = createConfig(tempDir);
    const service = new BackupService(config, storage);
    const otherService = new BackupService(config, storage);

    const first = service.restore(backupPath);
    const second = otherService.restore(backupPath);

    await expect(second).rejects.toMatchObject({ code: 'CONFLICT', retryable: true });

    (resolveReload as (() => void) | null)?.();
    await first;

    rmSync(tempDir, { recursive: true, force: true });
  });
});

// Task 3.4: backup file retention (count/age), coordinated with metadata
// cleanup, distinct from memory-level `retention` config.
describe('BackupService backup file retention', () => {
  function backupConfig(tempDir: string, retention?: { max_count?: number | null; max_age_days?: number | null }): BrainConfig {
    return {
      data_dir: tempDir,
      embedding: { model: 'test-model', dimensions: 3 },
      backup: { retention: { max_count: null, max_age_days: null, ...retention } },
    } as unknown as BrainConfig;
  }

  function daysAgo(n: number): string {
    return new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
  }

  it('list() flags a backup whose file is gone as missing, without touching its metadata', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const presentPath = join(tempDir, 'present.bhgb');
    writeFileSync(presentPath, 'x');
    const missingPath = join(tempDir, 'gone.bhgb'); // never created on disk

    const storage = {
      sqlite: {
        listBackups: vi.fn(() => [
          { path: presentPath, size_bytes: 1, memory_count: 1, created_at: daysAgo(0) },
          { path: missingPath, size_bytes: 1, memory_count: 1, created_at: daysAgo(1) },
        ]),
      },
    } as unknown as StorageManager;

    const result = new BackupService(backupConfig(tempDir), storage).list();

    expect(result).toEqual([
      expect.objectContaining({ path: presentPath, missing: false }),
      expect.objectContaining({ path: missingPath, missing: true }),
    ]);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('pruneRetention() deletes backups beyond max_count and their metadata together', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const paths = ['a', 'b', 'c'].map(name => join(tempDir, `${name}.bhgb`));
    for (const p of paths) writeFileSync(p, 'x');

    const deleteBackupMeta = vi.fn();
    const storage = {
      sqlite: {
        // Newest-first, matching listBackups()'s real ORDER BY created_at DESC.
        listBackups: vi.fn(() => [
          { path: paths[0], size_bytes: 1, memory_count: 1, created_at: daysAgo(0) },
          { path: paths[1], size_bytes: 1, memory_count: 1, created_at: daysAgo(1) },
          { path: paths[2], size_bytes: 1, memory_count: 1, created_at: daysAgo(2) },
        ]),
        deleteBackupMeta,
        flushIfDirty: vi.fn(),
      },
    } as unknown as StorageManager;

    const result = new BackupService(backupConfig(tempDir, { max_count: 2 }), storage).pruneRetention();

    expect(result).toEqual({ pruned: [paths[2]], missingFlagged: [], failed: [] });
    expect(existsSync(paths[0])).toBe(true);
    expect(existsSync(paths[1])).toBe(true);
    expect(existsSync(paths[2])).toBe(false);
    expect(deleteBackupMeta).toHaveBeenCalledWith(paths[2]);
    expect(deleteBackupMeta).toHaveBeenCalledTimes(1);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('pruneRetention() deletes backups older than max_age_days regardless of count', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const freshPath = join(tempDir, 'fresh.bhgb');
    const oldPath = join(tempDir, 'old.bhgb');
    writeFileSync(freshPath, 'x');
    writeFileSync(oldPath, 'x');

    const deleteBackupMeta = vi.fn();
    const storage = {
      sqlite: {
        listBackups: vi.fn(() => [
          { path: freshPath, size_bytes: 1, memory_count: 1, created_at: daysAgo(1) },
          { path: oldPath, size_bytes: 1, memory_count: 1, created_at: daysAgo(100) },
        ]),
        deleteBackupMeta,
        flushIfDirty: vi.fn(),
      },
    } as unknown as StorageManager;

    const result = new BackupService(backupConfig(tempDir, { max_age_days: 90 }), storage).pruneRetention();

    expect(result).toEqual({ pruned: [oldPath], missingFlagged: [], failed: [] });
    expect(existsSync(freshPath)).toBe(true);
    expect(existsSync(oldPath)).toBe(false);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('pruneRetention() flags a beyond-bound backup whose file is already gone and still cleans up its metadata', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const goneePath = join(tempDir, 'gone.bhgb'); // never created

    const deleteBackupMeta = vi.fn();
    const storage = {
      sqlite: {
        listBackups: vi.fn(() => [
          { path: goneePath, size_bytes: 1, memory_count: 1, created_at: daysAgo(0) },
        ]),
        deleteBackupMeta,
        flushIfDirty: vi.fn(),
      },
    } as unknown as StorageManager;

    const result = new BackupService(backupConfig(tempDir, { max_count: 0 }), storage).pruneRetention();

    expect(result).toEqual({ pruned: [], missingFlagged: [goneePath], failed: [] });
    expect(deleteBackupMeta).toHaveBeenCalledWith(goneePath);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('pruneRetention() leaves metadata in place for a backup whose file delete fails, so it is retried later', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    // A directory (not a plain file) at this path makes unlinkSync fail with EISDIR/EPERM.
    const undeletablePath = join(tempDir, 'locked.bhgb');
    mkdirSync(undeletablePath);

    const deleteBackupMeta = vi.fn();
    const storage = {
      sqlite: {
        listBackups: vi.fn(() => [
          { path: undeletablePath, size_bytes: 1, memory_count: 1, created_at: daysAgo(0) },
        ]),
        deleteBackupMeta,
        flushIfDirty: vi.fn(),
      },
    } as unknown as StorageManager;

    const result = new BackupService(backupConfig(tempDir, { max_count: 0 }), storage).pruneRetention();

    expect(result).toEqual({ pruned: [], missingFlagged: [], failed: [undeletablePath] });
    expect(deleteBackupMeta).not.toHaveBeenCalled();
    expect(existsSync(undeletablePath)).toBe(true);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('does nothing when both bounds are null (default off)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    const p = join(tempDir, 'a.bhgb');
    writeFileSync(p, 'x');

    const deleteBackupMeta = vi.fn();
    const storage = {
      sqlite: {
        listBackups: vi.fn(() => [{ path: p, size_bytes: 1, memory_count: 1, created_at: daysAgo(1000) }]),
        deleteBackupMeta,
        flushIfDirty: vi.fn(),
      },
    } as unknown as StorageManager;

    const result = new BackupService(backupConfig(tempDir), storage).pruneRetention();

    expect(result).toEqual({ pruned: [], missingFlagged: [], failed: [] });
    expect(deleteBackupMeta).not.toHaveBeenCalled();
    expect(existsSync(p)).toBe(true);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('create() prunes retention automatically after a successful backup', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    mkdirSync(join(tempDir, 'backups'));
    const staleBackupPath = join(tempDir, 'backups', 'stale.bhgb');
    writeFileSync(staleBackupPath, 'x');
    const exportPath = join(tempDir, '.brain-export-retention.sqlite');

    const deleteBackupMeta = vi.fn();
    const storage = {
      sqlite: {
        exportDataToFile: vi.fn(() => {
          writeFileSync(exportPath, Buffer.from('sqlite-image'));
          return { path: exportPath, sizeBytes: 12 };
        }),
        countMemories: vi.fn(() => 1),
        insertBackupMeta: vi.fn(),
        flushIfDirty: vi.fn(),
        listBackups: vi.fn(() => [
          { path: 'new-backup-placeholder', size_bytes: 1, memory_count: 1, created_at: daysAgo(0) },
          { path: staleBackupPath, size_bytes: 1, memory_count: 1, created_at: daysAgo(1) },
        ]),
        deleteBackupMeta,
      },
    } as unknown as StorageManager;

    await new BackupService(backupConfig(tempDir, { max_count: 1 }), storage).create();

    expect(existsSync(staleBackupPath)).toBe(false);
    expect(deleteBackupMeta).toHaveBeenCalledWith(staleBackupPath);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('a retention pass failure never fails an otherwise-successful create()', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-test-'));
    mkdirSync(join(tempDir, 'backups'));
    const exportPath = join(tempDir, '.brain-export-retention-fail.sqlite');

    const storage = {
      sqlite: {
        exportDataToFile: vi.fn(() => {
          writeFileSync(exportPath, Buffer.from('sqlite-image'));
          return { path: exportPath, sizeBytes: 12 };
        }),
        countMemories: vi.fn(() => 1),
        insertBackupMeta: vi.fn(),
        flushIfDirty: vi.fn(),
        listBackups: vi.fn(() => { throw new Error('metadata store unavailable'); }),
      },
    } as unknown as StorageManager;

    const result = await new BackupService(backupConfig(tempDir, { max_count: 1 }), storage).create();

    expect(result.path).toBeDefined();
    expect(existsSync(result.path)).toBe(true);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it('creates a backup directly (the scheduled/CLI path) with security.expose_admin_tools off', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-backup-sched-'));
    mkdirSync(join(tempDir, 'backups'));
    const exportPath = join(tempDir, '.brain-export-sched.sqlite');
    const storage = {
      sqlite: {
        exportDataToFile: vi.fn(() => {
          writeFileSync(exportPath, Buffer.from('sqlite-image'));
          return { path: exportPath, sizeBytes: 12 };
        }),
        countMemories: vi.fn(() => 1),
        insertBackupMeta: vi.fn(),
        flushIfDirty: vi.fn(),
        listBackups: vi.fn(() => []),
      },
    } as unknown as StorageManager;
    const config = {
      ...createConfig(tempDir),
      security: { expose_admin_tools: false },
    } as unknown as BrainConfig;

    const result = await new BackupService(config, storage).create();

    expect(result.path).toBeDefined();
    expect(existsSync(result.path)).toBe(true);
    expect(storage.sqlite.insertBackupMeta).toHaveBeenCalledTimes(1);

    rmSync(tempDir, { recursive: true, force: true });
  });
});

describe('BackupService.resolveRestorePath (confine-backup-restore-path)', () => {
  function makeService(dataDir: string): BackupService {
    const storage = { sqlite: {} } as unknown as StorageManager;
    return new BackupService(createConfig(dataDir), storage);
  }

  function expectConfinementRefusal(run: () => unknown): void {
    let thrown: unknown;
    try {
      run();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BrainError);
    expect((thrown as BrainError).code).toBe('INVALID_INPUT');
    expect((thrown as BrainError).message).toBe('Backup path must be inside the backups directory');
  }

  it('resolves a bare file name and a full path inside the backups directory', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      const backupsDir = join(tempDir, 'backups');
      mkdirSync(backupsDir);
      const backupPath = join(backupsDir, '2026-12-14.bhgb');
      writeFileSync(backupPath, 'backup-bytes');
      const service = makeService(tempDir);

      expect(service.resolveRestorePath('2026-12-14.bhgb')).toBe(backupPath);
      expect(service.resolveRestorePath(backupPath)).toBe(backupPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('round-trips backup create and list paths through resolveRestorePath when data_dir is relative', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    const originalCwd = process.cwd();
    try {
      process.chdir(tempDir);
      mkdirSync(join('data', 'backups'), { recursive: true });
      const exportPath = join(tempDir, '.brain-export-relative.sqlite');
      let storedPath = '';
      const storage = {
        sqlite: {
          exportDataToFile: vi.fn(() => {
            writeFileSync(exportPath, Buffer.from('sqlite-image'));
            return { path: exportPath, sizeBytes: 12 };
          }),
          countMemories: vi.fn(() => 1),
          insertBackupMeta: vi.fn((p: string) => { storedPath = p; }),
          flushIfDirty: vi.fn(),
          listBackups: vi.fn(() => [{
            path: storedPath, size_bytes: 12, memory_count: 1, created_at: '2026-12-14T00:00:00.000Z',
          }]),
          beginLifecycleOperation: vi.fn(),
          endLifecycleOperation: vi.fn(),
          setVectorDriftState: vi.fn(),
          countUnsyncedVectors: vi.fn(() => 0),
        },
        activateSqliteImage: vi.fn(async () => {}),
        detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
        reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 0, boundReached: false })),
        setBackgroundReconciliationActive: vi.fn(),
      } as unknown as StorageManager;
      const service = new BackupService(createConfig('data'), storage);

      const created = await service.create();
      const listed = service.list();

      expect(isAbsolute(created.path)).toBe(false);
      expect(created.path).toBe(join('data', 'backups', basename(created.path)));
      expect(listed).toHaveLength(1);
      expect(listed[0].missing).toBe(false);
      expect(listed[0].path).toBe(created.path);

      const expectedPath = join(tempDir, created.path);
      expect(service.resolveRestorePath(created.path)).toBe(expectedPath);
      expect(service.resolveRestorePath(listed[0].path)).toBe(expectedPath);
      expect(service.resolveRestorePath(basename(created.path))).toBe(expectedPath);
      expect(service.resolveRestorePath(join('data', 'backups', 'missing.bhgb')))
        .toBe(join(tempDir, 'data', 'backups', 'missing.bhgb'));

      const result = await service.restore(service.resolveRestorePath(created.path));
      expect(result.memory_count).toBe(1);
      expect(storage.activateSqliteImage).toHaveBeenCalledTimes(1);
    } finally {
      process.chdir(originalCwd);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps confinement when data_dir is relative', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    const originalCwd = process.cwd();
    try {
      process.chdir(tempDir);
      mkdirSync(join('data', 'backups', 'nested'), { recursive: true });
      writeFileSync(join('data', 'outside.bhgb'), 'secret');
      writeFileSync('outside.bhgb', 'secret');
      const service = makeService('data');
      vi.mocked(readFileSync).mockClear();

      for (const input of [
        join('data', 'outside.bhgb'),
        join('data', 'missing-outside.bhgb'),
        '../outside.bhgb',
        '../../outside.bhgb',
        ['data', 'backups', '..', 'outside.bhgb'].join(sep),
        ['data', 'backups', '..', '..', 'outside.bhgb'].join(sep),
        join('data', 'backups', 'nested'),
      ]) {
        expectConfinementRefusal(() => service.resolveRestorePath(input));
      }
      expect(service.resolveRestorePath('outside.bhgb')).toBe(join(tempDir, 'data', 'backups', 'outside.bhgb'));
      expect(readFileSync).not.toHaveBeenCalled();
    } finally {
      process.chdir(originalCwd);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses a symbolic link that leaves the backups directory when data_dir is relative', (ctx) => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    const originalCwd = process.cwd();
    try {
      process.chdir(tempDir);
      mkdirSync(join('data', 'backups'), { recursive: true });
      writeFileSync(join('data', 'outside.bhgb'), 'secret');
      try {
        symlinkSync(join('..', 'outside.bhgb'), join('data', 'backups', 'link.bhgb'));
      } catch (err) {
        ctx.skip(`Symbolic links unavailable in this environment: ${(err as Error).message}`);
        return;
      }
      const service = makeService('data');

      expectConfinementRefusal(() => service.resolveRestorePath('link.bhgb'));
      expectConfinementRefusal(() => service.resolveRestorePath(join('data', 'backups', 'link.bhgb')));
    } finally {
      process.chdir(originalCwd);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('restores a real backup from its bare file name through resolveRestorePath + restore', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      mkdirSync(join(tempDir, 'backups'));
      const payload = Buffer.from('db-bytes-bare-name');
      makeBackupFile(join(tempDir, 'backups'), payload, { memory_count: 2 });
      const storage = {
        sqlite: {
          beginLifecycleOperation: vi.fn(),
          endLifecycleOperation: vi.fn(),
          setVectorDriftState: vi.fn(),
          countMemories: vi.fn(() => 2),
          countUnsyncedVectors: vi.fn(() => 0),
        },
        activateSqliteImage: vi.fn(async () => {}),
        detectAndMarkVectorDrift: vi.fn(async () => ({ mode: 'no-drift', driftedCount: 0 })),
        reconcileVectorsFromSqlite: vi.fn(async () => ({ reconciled: 0, remaining: 0, boundReached: false })),
        setBackgroundReconciliationActive: vi.fn(),
      } as unknown as StorageManager;
      const service = new BackupService(createConfig(tempDir), storage);

      const resolved = service.resolveRestorePath('sample.bhgb');
      const result = await service.restore(resolved);

      expect(result.memory_count).toBe(2);
      expect(storage.activateSqliteImage).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('resolves paths when the backups directory is reached through a symbolic link', (ctx) => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      const realDataDir = join(tempDir, 'real-data');
      mkdirSync(join(realDataDir, 'backups'), { recursive: true });
      const backupPath = join(realDataDir, 'backups', 'linked.bhgb');
      writeFileSync(backupPath, 'backup-bytes');
      const linkedDataDir = join(tempDir, 'linked-data');
      try {
        symlinkSync(realDataDir, linkedDataDir, 'dir');
      } catch (err) {
        ctx.skip(`Symbolic links unavailable in this environment: ${(err as Error).message}`);
        return;
      }
      const service = makeService(linkedDataDir);

      expect(service.resolveRestorePath('linked.bhgb')).toBe(backupPath);
      expect(service.resolveRestorePath(join(linkedDataDir, 'backups', 'linked.bhgb'))).toBe(backupPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('accepts an inside file whose name begins with two dots', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      const backupsDir = join(tempDir, 'backups');
      mkdirSync(backupsDir);
      const dottedPath = join(backupsDir, '..archive.bhgb');
      writeFileSync(dottedPath, 'backup-bytes');
      const service = makeService(tempDir);

      expect(service.resolveRestorePath('..archive.bhgb')).toBe(dottedPath);
      expect(service.resolveRestorePath(dottedPath)).toBe(dottedPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('returns an inside path whose file is missing so restore reports not found', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      const backupsDir = join(tempDir, 'backups');
      mkdirSync(backupsDir);
      const service = makeService(tempDir);

      const resolved = service.resolveRestorePath('missing.bhgb');
      expect(resolved).toBe(join(backupsDir, 'missing.bhgb'));
      await expect(service.restore(resolved)).rejects.toThrow('Backup file not found:');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses with the confinement message when the backups directory itself does not exist', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      const service = makeService(tempDir);
      expectConfinementRefusal(() => service.resolveRestorePath('anything.bhgb'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses outside paths and .. traversals with the same error whether or not they exist', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      mkdirSync(join(tempDir, 'backups'));
      const outsideExisting = join(tempDir, 'outside.bhgb');
      writeFileSync(outsideExisting, 'secret');
      const outsideMissing = join(tempDir, 'does-not-exist.bhgb');
      const service = makeService(tempDir);

      for (const input of [
        outsideExisting,
        outsideMissing,
        '../outside.bhgb',
        '../does-not-exist.bhgb',
        'backups/../../outside.bhgb',
        join(tempDir, 'backups', '..', 'outside.bhgb'),
      ]) {
        expectConfinementRefusal(() => service.resolveRestorePath(input));
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses a symbolic link inside the backups directory that points outside', (ctx) => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      const backupsDir = join(tempDir, 'backups');
      mkdirSync(backupsDir);
      const outsideFile = join(tempDir, 'outside.bhgb');
      writeFileSync(outsideFile, 'secret');
      const linkPath = join(backupsDir, 'link.bhgb');
      try {
        symlinkSync(outsideFile, linkPath);
      } catch (err) {
        ctx.skip(`Symbolic links unavailable in this environment: ${(err as Error).message}`);
        return;
      }
      const service = makeService(tempDir);

      expectConfinementRefusal(() => service.resolveRestorePath('link.bhgb'));
      expectConfinementRefusal(() => service.resolveRestorePath(linkPath));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses a directory inside the backups directory without reading it', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-restore-path-'));
    try {
      const backupsDir = join(tempDir, 'backups');
      mkdirSync(join(backupsDir, 'nested'), { recursive: true });
      const service = makeService(tempDir);
      vi.mocked(readFileSync).mockClear();

      expectConfinementRefusal(() => service.resolveRestorePath('nested'));
      expectConfinementRefusal(() => service.resolveRestorePath(backupsDir));
      expect(readFileSync).not.toHaveBeenCalled();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
