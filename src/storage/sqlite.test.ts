import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SqliteStore } from './sqlite.js';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('SqliteStore', () => {
  let store: SqliteStore;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-'));
    store = new SqliteStore(tempDir);
    await store.init();
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const sampleMemory = () => ({
    id: '550e8400-e29b-41d4-a716-446655440000',
    namespace: 'global',
    collection: 'general',
    type: 'semantic' as const,
    category: null,
    content: 'TypeScript generics use extends for constraints',
    summary: 'TypeScript generics use extends for constraints',
    tags: ['typescript', 'generics'],
    source: 'cli' as const,
    checksum: 'abc123',
    importance: 0.7,
    retention_tier: 'T2' as const,
    expires_at: null,
    decay_eligible: true,
    review_due: null,
    access_count: 0,
    last_operation: 'ADD' as const,
    merged_from: null,
    archived: false,
    vector_synced: true,
    pinned: false,
    origin: null as { session_id?: string; tool?: string; repo?: string; branch?: string } | null,
    confidence: 1.0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    last_accessed: new Date().toISOString(),
  });

  it('inserts and retrieves a memory', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    const retrieved = store.getMemoryById(mem.id);
    expect(retrieved).not.toBeNull();
    expect(retrieved!.content).toBe(mem.content);
    expect(retrieved!.tags).toEqual(mem.tags);
  });

  it('sets the configured bounded SQLite busy timeout at open', async () => {
    const configured = new SqliteStore(tempDir, { busyTimeoutMs: 321 });
    await configured.init();
    const db = (configured as unknown as { db: DatabaseSync }).db;
    const row = db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
    expect(row.timeout).toBe(321);
    configured.close();
  });

  // harden-dual-store-mutations task 1.1: proves the configured busy_timeout
  // actually makes a second connection WAIT for a held write lock and then
  // succeed, rather than failing immediately with SQLITE_BUSY. A second
  // `DatabaseSync` handle on the same file (this test's own `store` plus one
  // opened directly here) can't contend from the same JS thread — SQLite's
  // busy-handler blocks synchronously in native code, which would starve the
  // event loop needed to release the lock on a timer — so the lock is held
  // from a `worker_threads` Worker instead, genuinely concurrent with this
  // thread's insert.
  it('a second connection waits out a held write lock (via busy_timeout) and succeeds, instead of failing immediately', async () => {
    const { Worker } = await import('node:worker_threads');
    const dbPath = store.getDatabasePath();
    const HOLD_MS = 400;

    // A one-word shared flag: the worker sets it (and wakes this thread via
    // Atomics.notify) the instant its write transaction has actually
    // acquired the lock, so this thread starts contending for it exactly
    // once contention is real — never guessing at a fixed head-start delay,
    // which would be flaky under the variable worker-thread startup latency
    // a full, parallel test-suite run introduces.
    const syncBuffer = new SharedArrayBuffer(4);
    const syncFlag = new Int32Array(syncBuffer);

    // Worker holds the exclusive write lock for HOLD_MS (blocking via
    // Atomics.wait, which needs no event loop) before committing.
    const workerCode = `
      const { workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const syncFlag = new Int32Array(workerData.syncBuffer);
      const db = new DatabaseSync(workerData.dbPath);
      db.exec('PRAGMA busy_timeout = 2000');
      db.exec('BEGIN IMMEDIATE');
      db.prepare("INSERT INTO categories (name, slot, content, revision, updated_at) VALUES ('lock-holder', 'custom', 'x', 1, '2026-01-01T00:00:00Z')").run();
      Atomics.store(syncFlag, 0, 1);
      Atomics.notify(syncFlag, 0);
      const holdBuffer = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(holdBuffer, 0, 0, ${HOLD_MS});
      db.exec('COMMIT');
      db.close();
    `;
    const worker = new Worker(workerCode, { eval: true, workerData: { dbPath, syncBuffer } });
    const workerExited = new Promise<void>((resolve, reject) => {
      worker.on('exit', () => resolve());
      worker.on('error', reject);
    });

    // Block (synchronously, without the event loop) until the worker signals
    // its transaction is actually open and holding the lock.
    Atomics.wait(syncFlag, 0, 0, 5_000);
    expect(Atomics.load(syncFlag, 0)).toBe(1);

    const startedAt = Date.now();
    const mem = sampleMemory();
    expect(() => store.insertMemory(mem)).not.toThrow();
    const elapsedMs = Date.now() - startedAt;

    await workerExited;

    // Succeeded only by waiting out most of the worker's HOLD_MS hold (not by
    // getting the lock instantly, and not by throwing SQLITE_BUSY).
    expect(elapsedMs).toBeGreaterThan(HOLD_MS / 2);
    expect(store.getMemoryById(mem.id)).not.toBeNull();
  }, 10_000);

  // harden-dual-store-mutations task 1.2: `withSavepoint`'s own compensation
  // (ROLLBACK TO/RELEASE, run in its `catch`) can itself fail — e.g. a
  // connection-level error surfacing while unwinding. That must never
  // replace the caller-visible error with the (usually less informative)
  // cleanup failure; the primary error's message is what propagates, with
  // the cleanup failure attached (non-enumerable `rollbackError`) for
  // structured callers/tests, not swallowed.
  it('preserves the primary error (not the rollback failure) when the savepoint rollback itself fails', async () => {
    // A dedicated store/connection (not the shared per-test fixture): once
    // ROLLBACK TO itself is made to fail below, the savepoint it was meant
    // to close is left open on this connection for the rest of the test —
    // exactly the scenario under verification — so this must not be the
    // connection the outer `afterEach` unconditionally closes.
    const localDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-rollback-'));
    const localStore = new SqliteStore(localDir);
    await localStore.init();

    try {
      const dbInternal = (localStore as unknown as { db: DatabaseSync }).db;
      const realPrepare = dbInternal.prepare.bind(dbInternal);
      const prepareSpy = vi.spyOn(dbInternal, 'prepare').mockImplementation((sql: string) => {
        if (sql.startsWith('ROLLBACK TO')) {
          throw new Error('rollback connection error');
        }
        return realPrepare(sql);
      });

      const mem = sampleMemory();
      localStore.insertMemory(mem);
      // Re-inserting the same id violates the PRIMARY KEY constraint inside
      // `withSavepoint`'s work(), triggering its rollback-on-failure path —
      // whose own ROLLBACK TO is made to fail by the spy above.
      let caught: unknown;
      try {
        localStore.insertMemory(mem);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      // The primary (constraint violation) error propagates, not the
      // "rollback connection error".
      expect((caught as Error).message).toMatch(/UNIQUE constraint failed|constraint/i);
      expect((caught as Error & { rollbackError?: unknown }).rollbackError).toBeInstanceOf(Error);
      expect(((caught as Error & { rollbackError?: Error }).rollbackError as Error).message).toBe('rollback connection error');

      prepareSpy.mockRestore();
      // The original row survives untouched — the failed cleanup did not
      // corrupt or lose it.
      expect(localStore.getMemoryById(mem.id)).not.toBeNull();
    } finally {
      try { localStore.close(); } catch { /* the connection may legitimately be left mid-transaction by the injected failure above; best-effort cleanup only. */ }
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  // add-memory-distillation, task 7.2: derived_from round-trips through
  // insert/rowToMemory (null for an ordinary write, populated array for a
  // distillation write) and through updateMemory's special-cased column.
  it('round-trips derived_from through insert, read, and update', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    expect(store.getMemoryById(mem.id)!.derived_from).toBeNull();

    const distilled = { ...sampleMemory(), id: '650e8400-e29b-41d4-a716-446655440001', checksum: 'def456', derived_from: ['a', 'b', 'c'] };
    store.insertMemory(distilled);
    expect(store.getMemoryById(distilled.id)!.derived_from).toEqual(['a', 'b', 'c']);

    store.updateMemory(mem.id, { derived_from: ['x', 'y'] });
    expect(store.getMemoryById(mem.id)!.derived_from).toEqual(['x', 'y']);

    store.updateMemory(mem.id, { derived_from: null });
    expect(store.getMemoryById(mem.id)!.derived_from).toBeNull();
  });

  it('finds memory by checksum', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    const found = store.getMemoryByChecksum('global', 'abc123');
    expect(found).not.toBeNull();
    expect(found!.id).toBe(mem.id);
  });

  it('returns null for missing memory', () => {
    expect(store.getMemoryById('nonexistent')).toBeNull();
  });

  it('deletes a memory', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    expect(store.deleteMemory(mem.id)).toBe(true);
    expect(store.getMemoryById(mem.id)).toBeNull();
  });

  it('stages deletion intents as hidden, recoverable vector drift', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);

    store.stageDeletionIntent([mem.id]);
    expect(store.getMemoryById(mem.id)).toBeNull();

    store.clearDeletionIntent([mem.id], { vectorSynced: false });
    expect(store.getMemoryById(mem.id)).toEqual(expect.objectContaining({ id: mem.id, vector_synced: false }));
  });

  // openspec/changes/upgrade-fulltext-to-fts5, task 1.1, flipped by
  // migrate-sqlite-to-native-engine task 4.1: the startup FTS5 capability
  // probe. This is a canary, not just a smoke test — `node:sqlite`'s bundled
  // SQLite build compiles in the `fts5` virtual table module (verified:
  // `CREATE VIRTUAL TABLE ... USING fts5` succeeds), unlike the previous
  // sql.js engine, so it now pins `true`. If this ever starts failing because
  // the probe returns `false` again, that means the engine build lost fts5 —
  // investigate before assuming the engine-level FTS5/BM25 fulltext path
  // (upgrade-fulltext-to-fts5, not implemented yet) can proceed.
  it('reports FTS5 available on the native SQLite build', () => {
    expect(store.isFts5Available()).toBe(true);
  });

  it('counts memories', () => {
    expect(store.countMemories()).toBe(0);
    store.insertMemory(sampleMemory());
    expect(store.countMemories()).toBe(1);
    expect(store.countMemories('global')).toBe(1);
    expect(store.countMemories('other')).toBe(0);
  });

  it('lists memories newest first', () => {
    const mem1 = { ...sampleMemory(), id: '00000000-0000-0000-0000-000000000001', created_at: '2026-01-01T00:00:00Z' };
    const mem2 = { ...sampleMemory(), id: '00000000-0000-0000-0000-000000000002', created_at: '2026-01-02T00:00:00Z', checksum: 'def456' };
    store.insertMemory(mem1);
    store.insertMemory(mem2);
    const list = store.listMemories('global', 10);
    expect(list[0]!.id).toBe(mem2.id);
    expect(list[1]!.id).toBe(mem1.id);
  });

  it('uses one expiry boundary before list, collection, count, and full-text limits', () => {
    const now = '2026-09-06T12:00:00.000Z';
    const expired = {
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000011', checksum: 'expired',
      content: 'eligibility needle', summary: 'expired', collection: 'work',
      expires_at: '2026-09-06T11:59:59.999Z', created_at: '2026-09-06T11:00:00.000Z',
    };
    const atBoundary = {
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000012', checksum: 'boundary',
      content: 'eligibility needle', summary: 'boundary', collection: 'work',
      expires_at: now, created_at: '2026-09-06T10:00:00.000Z',
    };
    store.insertMemory(expired);
    store.insertMemory(atBoundary);

    expect(store.listMemories('global', 10, undefined, now).map(mem => mem.id)).toEqual([atBoundary.id]);
    expect(store.listMemoriesInCollection('global', 'work', 10, undefined, now).map(mem => mem.id)).toEqual([atBoundary.id]);
    expect(store.countMemories('global', now)).toBe(1);
    expect(store.countMemoriesInCollection('global', 'work', now)).toBe(1);
    expect(store.fullTextSearch('global', 'eligibility', 10, undefined, undefined, now).map(result => result.id))
      .toEqual([atBoundary.id]);
  });

  it('selects equal-ranked full-text candidates in stable memory-id order', () => {
    const first = {
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000021', checksum: 'tie-a',
      content: 'stable ranking phrase', summary: 'same',
    };
    const second = {
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000022', checksum: 'tie-b',
      content: 'stable ranking phrase', summary: 'same',
    };
    store.insertMemory(second);
    store.insertMemory(first);

    const once = store.fullTextSearch('global', 'stable ranking phrase', 1);
    const again = store.fullTextSearch('global', 'stable ranking phrase', 1);
    expect(once.map(result => result.id)).toEqual([first.id]);
    expect(again).toEqual(once);
  });

  it('updates memory fields', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    store.updateMemory(mem.id, { importance: 0.9, tags: ['ts', 'generics', 'new'] });
    const updated = store.getMemoryById(mem.id)!;
    expect(updated.importance).toBe(0.9);
    expect(updated.tags).toEqual(['ts', 'generics', 'new']);
  });

  it('touches memory access count', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    store.touchMemory(mem.id);
    const updated = store.getMemoryById(mem.id)!;
    expect(updated.access_count).toBe(1);
  });

  it('recordAccessBatch applies per-row updates via a reused prepared statement', () => {
    const mem1 = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440020' };
    const mem2 = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440021', checksum: 'def456' };
    store.insertMemory(mem1);
    store.insertMemory(mem2);

    store.recordAccessBatch([
      {
        id: mem1.id,
        access_count: 5,
        last_accessed: '2026-02-01T00:00:00Z',
        expires_at: '2026-03-01T00:00:00Z',
        retention_tier: 'T1',
        review_due: '2026-02-15T00:00:00Z',
      },
      // mem2: only the always-present fields are supplied — the tri-state
      // optional fields (expires_at/retention_tier/review_due) are omitted and
      // must be left untouched by the shared prepared statement.
      { id: mem2.id, access_count: 3, last_accessed: '2026-02-02T00:00:00Z' },
    ]);

    const r1 = store.getMemoryById(mem1.id)!;
    expect(r1.access_count).toBe(5);
    expect(r1.last_accessed).toBe('2026-02-01T00:00:00Z');
    expect(r1.expires_at).toBe('2026-03-01T00:00:00Z');
    expect(r1.retention_tier).toBe('T1');
    expect(r1.review_due).toBe('2026-02-15T00:00:00Z');

    const r2 = store.getMemoryById(mem2.id)!;
    expect(r2.access_count).toBe(3);
    expect(r2.last_accessed).toBe('2026-02-02T00:00:00Z');
    expect(r2.expires_at).toBeNull();
    expect(r2.retention_tier).toBe('T2');
    expect(r2.review_due).toBeNull();
  });

  it('recordAccessBatch commits one logical batch transaction, not one per row (harden-dual-store-mutations task 1.4)', () => {
    const mem1 = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440023' };
    const mem2 = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440024', checksum: 'def789' };
    store.insertMemory(mem1);
    store.insertMemory(mem2);

    const dbInternal = (store as unknown as { db: DatabaseSync }).db;
    const prepareSpy = vi.spyOn(dbInternal, 'prepare');

    store.recordAccessBatch([
      { id: mem1.id, access_count: 1, last_accessed: '2026-02-01T00:00:00Z' },
      { id: mem2.id, access_count: 2, last_accessed: '2026-02-02T00:00:00Z' },
    ]);

    // Exactly one SAVEPOINT/RELEASE pair (withSavepoint) wraps the whole
    // batch, not one per row.
    const savepointCalls = prepareSpy.mock.calls.filter(call => typeof call[0] === 'string' && call[0].startsWith('SAVEPOINT'));
    const releaseCalls = prepareSpy.mock.calls.filter(call => typeof call[0] === 'string' && call[0].startsWith('RELEASE'));
    expect(savepointCalls).toHaveLength(1);
    expect(releaseCalls).toHaveLength(1);
    // The per-row UPDATE statement is compiled exactly once and reused for
    // both rows, not recompiled per row.
    const updateSql = `UPDATE memories SET
          access_count = ?,
          last_accessed = ?,
          expires_at = CASE WHEN ? THEN ? ELSE expires_at END,
          retention_tier = CASE WHEN ? THEN ? ELSE retention_tier END,
          review_due = CASE WHEN ? THEN ? ELSE review_due END
        WHERE id = ?`;
    expect(prepareSpy.mock.calls.filter(call => call[0] === updateSql)).toHaveLength(1);

    prepareSpy.mockRestore();
  });

  it('a read marks the payload stale, not the vector unsynced (refresh-vector-payload-after-reads)', () => {
    const mem = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440025' };
    store.insertMemory(mem);
    expect(store.listStalePayloads(10)).toEqual([]);

    store.recordAccessBatch([{ id: mem.id, access_count: 1, last_accessed: '2026-02-01T00:00:00Z' }]);
    expect(store.listStalePayloads(10).map(m => m.id)).toEqual([mem.id]);
    expect(store.countUnsyncedVectors()).toBe(0);

    store.markPayloadsRefreshed([mem.id]);
    expect(store.listStalePayloads(10)).toEqual([]);

    store.recordAccess(mem.id, 2, '2026-02-02T00:00:00Z');
    expect(store.listStalePayloads(10)).toHaveLength(1);
    store.markPayloadsDrifted([mem.id]);
    expect(store.listStalePayloads(10)).toEqual([]);
    expect(store.countUnsyncedVectors()).toBe(1);
  });

  it('recordAccessBatch clears expires_at when explicitly passed null', () => {
    const mem = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440022' };
    store.insertMemory(mem);
    store.updateMemory(mem.id, { expires_at: '2026-05-01T00:00:00Z' });

    store.recordAccessBatch([
      { id: mem.id, access_count: 1, last_accessed: '2026-02-01T00:00:00Z', expires_at: null },
    ]);

    const updated = store.getMemoryById(mem.id)!;
    expect(updated.expires_at).toBeNull();
  });

  it('lists stale candidate ids before cutoff and excludes categorized memories', () => {
    const stale = {
      ...sampleMemory(),
      id: '550e8400-e29b-41d4-a716-446655440010',
      checksum: 'stale',
      last_accessed: '2025-01-01T00:00:00.000Z',
    };
    const fresh = {
      ...sampleMemory(),
      id: '550e8400-e29b-41d4-a716-446655440011',
      checksum: 'fresh',
      last_accessed: '2027-01-01T00:00:00.000Z',
    };
    const categorized = {
      ...sampleMemory(),
      id: '550e8400-e29b-41d4-a716-446655440012',
      checksum: 'cat',
      category: 'policy',
      last_accessed: '2025-01-01T00:00:00.000Z',
    };
    store.insertMemory(stale);
    store.insertMemory(fresh);
    store.insertMemory(categorized);

    const ids = store.listStaleCandidateIds('2026-01-01T00:00:00.000Z');
    expect(ids).toEqual([stale.id]);
  });

  // -- Categories --

  it('creates and retrieves category', () => {
    const cat = store.setCategory('Coding Standards', 'coding-requirements', 'Use TypeScript strict mode');
    expect(cat.name).toBe('Coding Standards');
    expect(cat.revision).toBe(1);
    const retrieved = store.getCategory('Coding Standards');
    expect(retrieved!.content).toBe('Use TypeScript strict mode');
  });

  it('updates category bumps revision', () => {
    store.setCategory('Test', 'custom', 'v1');
    store.setCategory('Test', 'custom', 'v2');
    const cat = store.getCategory('Test')!;
    expect(cat.revision).toBe(2);
    expect(cat.content).toBe('v2');
  });

  it('lists categories', () => {
    store.setCategory('A', 'custom', 'a');
    store.setCategory('B', 'architecture', 'b');
    const list = store.listCategories();
    expect(list).toHaveLength(2);
  });

  it('deletes category', () => {
    store.setCategory('ToDelete', 'custom', 'temp');
    expect(store.deleteCategory('ToDelete')).toBe(true);
    expect(store.getCategory('ToDelete')).toBeNull();
  });

  // -- Audit --

  it('inserts and lists audit entries', () => {
    store.insertAudit({
      id: 'audit-1',
      timestamp: new Date().toISOString(),
      namespace: 'global',
      operation: 'ADD',
      memory_id: 'mem-1',
      client_id: 'test',
    });
    const entries = store.listAudit(10);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.operation).toBe('ADD');
  });

  // -- Recall feedback (add-recall-feedback-signal) --

  describe('recall_feedback', () => {
    // recall_feedback has no read/list surface by design (design.md
    // Non-Goals: "no read surface"), so tests reach into the underlying
    // native SQLite database directly to verify persistence instead of
    // adding production read paths just for test introspection.
    const rawRows = (): Array<{
      memory_id: string; namespace: string; query: string | null; score: number | null;
      useful: number; client_id: string; created_at: string;
    }> => {
      const db = (store as unknown as { db: DatabaseSync }).db;
      return db.prepare(
        'SELECT memory_id, namespace, query, score, useful, client_id, created_at FROM recall_feedback ORDER BY id ASC',
      ).all() as ReturnType<typeof rawRows>;
    };

    it('persists a feedback row with correct memory_id/namespace/useful/created_at', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      const createdAt = new Date().toISOString();

      store.recordFeedback({
        memory_id: mem.id, namespace: 'global', query: 'q', score: 0.5, useful: true,
        client_id: 'c1', created_at: createdAt,
      });

      const rows = rawRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.memory_id).toBe(mem.id);
      expect(rows[0]!.namespace).toBe('global');
      expect(rows[0]!.useful).toBe(1);
      expect(rows[0]!.created_at).toBe(createdAt);
    });

    it('persists multiple feedback rows for the same memory_id as an event stream', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);

      store.recordFeedback({
        memory_id: mem.id, namespace: 'global', query: null, score: null, useful: true,
        client_id: 'c1', created_at: new Date().toISOString(),
      });
      store.recordFeedback({
        memory_id: mem.id, namespace: 'global', query: null, score: null, useful: false,
        client_id: 'c1', created_at: new Date().toISOString(),
      });

      const rows = rawRows();
      expect(rows).toHaveLength(2);
      expect(rows.map(r => r.useful)).toEqual([1, 0]);
    });

    it('applies assertMutableAllowed the same as other mutation methods', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      store.flush();
      const lifecycleToken = store.beginLifecycleOperation('restore');

      expect(() => store.recordFeedback({
        memory_id: mem.id, namespace: 'global', query: null, score: null, useful: true,
        client_id: 'c1', created_at: new Date().toISOString(),
      })).toThrow(/lifecycle operation/);

      store.endLifecycleOperation(lifecycleToken, 'restore');
    });
  });

  // -- Collections --

  it('creates and lists collections', () => {
    store.createCollection('global', 'test-col', 'text-embedding-3-small', 1536);
    const cols = store.listCollections('global');
    expect(cols).toHaveLength(1);
    expect(cols[0]!.name).toBe('test-col');
  });

  it('counts memories by collection', () => {
    const a = sampleMemory();
    const b = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440001', checksum: 'def456', collection: 'other' };
    store.insertMemory(a);
    store.insertMemory(b);
    expect(store.countMemoriesInCollection('global', 'general')).toBe(1);
    expect(store.countMemoriesInCollection('global', 'other')).toBe(1);
  });

  it('deletes all memories in a collection and returns deleted ids', () => {
    const a = sampleMemory();
    const b = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440001', checksum: 'def456', collection: 'general' };
    const c = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440002', checksum: 'ghi789', collection: 'other' };
    store.insertMemory(a);
    store.insertMemory(b);
    store.insertMemory(c);

    const removed = store.deleteMemoriesInCollection('global', 'general');
    expect(removed.deleted).toBe(2);
    expect(removed.ids.sort()).toEqual([a.id, b.id].sort());
    expect(store.countMemoriesInCollection('global', 'general')).toBe(0);
    expect(store.countMemoriesInCollection('global', 'other')).toBe(1);
  });

  // -- Memory links (add-memory-links) --

  describe('memory_links', () => {
    const memA = () => ({ ...sampleMemory(), id: '10000000-0000-0000-0000-000000000001', checksum: 'link-a' });
    const memB = () => ({ ...sampleMemory(), id: '10000000-0000-0000-0000-000000000002', checksum: 'link-b' });
    const memC = () => ({ ...sampleMemory(), id: '10000000-0000-0000-0000-000000000003', checksum: 'link-c' });

    it('adds an edge and returns created: true', () => {
      store.insertMemory(memA());
      store.insertMemory(memB());
      const { record, created } = store.addMemoryLink('global', memA().id, memB().id, 'refines', 'tester');
      expect(created).toBe(true);
      expect(record.from_id).toBe(memA().id);
      expect(record.to_id).toBe(memB().id);
      expect(record.relation).toBe('refines');
      expect(record.namespace).toBe('global');
      expect(record.created_by).toBe('tester');
      expect(record.created_at).toBeTruthy();
    });

    it('re-adding an identical edge is idempotent, returning the existing row with created: false', () => {
      store.insertMemory(memA());
      store.insertMemory(memB());
      const first = store.addMemoryLink('global', memA().id, memB().id, 'refines', 'tester');
      const second = store.addMemoryLink('global', memA().id, memB().id, 'refines', 'someone-else');
      expect(second.created).toBe(false);
      expect(second.record).toEqual(first.record);
    });

    it('listMemoryLinks returns correct direction for both ends of an edge', () => {
      store.insertMemory(memA());
      store.insertMemory(memB());
      store.addMemoryLink('global', memA().id, memB().id, 'refines', null);

      const fromA = store.listMemoryLinks(memA().id);
      expect(fromA).toHaveLength(1);
      expect(fromA[0]!.direction).toBe('outgoing');

      const fromB = store.listMemoryLinks(memB().id);
      expect(fromB).toHaveLength(1);
      expect(fromB[0]!.direction).toBe('incoming');
    });

    it('listMemoryLinks respects a relation filter', () => {
      store.insertMemory(memA());
      store.insertMemory(memB());
      store.insertMemory(memC());
      store.addMemoryLink('global', memA().id, memB().id, 'refines', null);
      store.addMemoryLink('global', memA().id, memC().id, 'contradicts', null);

      const refinesOnly = store.listMemoryLinks(memA().id, { relation: 'refines' });
      expect(refinesOnly).toHaveLength(1);
      expect(refinesOnly[0]!.to_id).toBe(memB().id);
    });

    it('removeMemoryLink deletes an existing edge and returns true', () => {
      store.insertMemory(memA());
      store.insertMemory(memB());
      store.addMemoryLink('global', memA().id, memB().id, 'refines', null);
      expect(store.removeMemoryLink(memA().id, memB().id, 'refines')).toBe(true);
      expect(store.listMemoryLinks(memA().id)).toHaveLength(0);
    });

    it('removeMemoryLink returns false for a non-existent edge', () => {
      store.insertMemory(memA());
      store.insertMemory(memB());
      expect(store.removeMemoryLink(memA().id, memB().id, 'refines')).toBe(false);
    });

    it('regression: review\'s archive action (archiveMemory then deleteMemory) leaves no orphaned links, same as direct deleteMemory', () => {
      const a = memA();
      const b = memB();
      store.insertMemory(a);
      store.insertMemory(b);
      store.addMemoryLink('global', a.id, b.id, 'refines', null);

      // Exactly the sequence `review`'s `archive` action runs
      // (src/tools/index.ts handleReview): fetch, archiveMemory, then
      // deleteMemory — fetched via getMemoryById so defaulted columns
      // (e.g. retention_tier) are populated, same as the real handler.
      const fetched = store.getMemoryById(a.id)!;
      store.archiveMemory(fetched, new Date().toISOString());
      store.deleteMemory(a.id);

      expect(store.listMemoryLinks(b.id)).toHaveLength(0);
    });

    it('deleteMemory cascades: deleting either endpoint removes the memory_links row', () => {
      store.insertMemory(memA());
      store.insertMemory(memB());
      store.insertMemory(memC());
      store.addMemoryLink('global', memA().id, memB().id, 'refines', null);
      store.addMemoryLink('global', memC().id, memA().id, 'derived_from', null);

      store.deleteMemory(memA().id);

      // memA no longer exists, so links naming it as either endpoint are gone.
      expect(store.listMemoryLinks(memB().id)).toHaveLength(0);
      expect(store.listMemoryLinks(memC().id)).toHaveLength(0);
    });
  });

  // -- Deferred flush --

  it('touchMemory does not synchronously flush', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    store.flush(); // flush the insert
    // Now touch and verify no immediate flush occurs
    store.touchMemory(mem.id);
    // The store is dirty but scheduleDeferredFlush should be used by callers
    // Verify data is in-memory even without flush
    const updated = store.getMemoryById(mem.id)!;
    expect(updated.access_count).toBe(1);
  });

  it('scheduleDeferredFlush batches multiple touches', async () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    store.flush();
    store.touchMemory(mem.id);
    store.touchMemory(mem.id);
    store.scheduleDeferredFlush();
    // In-memory state should reflect both touches
    const updated = store.getMemoryById(mem.id)!;
    expect(updated.access_count).toBe(2);
    // Cancel to avoid timer leak in tests
    store.cancelDeferredFlush();
  });

  it('blocks mutating writes during lifecycle operations and skips access updates', () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    store.flush();

    const lifecycleToken = store.beginLifecycleOperation('restore');
    expect(() => store.setCategory('Blocked', 'custom', 'nope')).toThrow('lifecycle operation');

    const before = store.getMemoryById(mem.id)!;
    store.touchMemory(mem.id);
    const after = store.getMemoryById(mem.id)!;
    expect(after.access_count).toBe(before.access_count);
    store.endLifecycleOperation(lifecycleToken, 'restore');
  });

  // -- Restore/flush race coverage (real SqliteStore, not mocked) --
  //
  // src/backup/index.test.ts stubs SqliteStore entirely (beginLifecycleOperation /
  // endLifecycleOperation / reloadSqliteFromDisk are all vi.fn()), so the real
  // cancelDeferredFlush() call inside beginLifecycleOperation/reloadFromDisk is
  // never exercised there. These tests drive the real timer and real reload path
  // directly against SqliteStore to close that gap.

  it('cancels a pending deferred flush before restore bytes land, so the stale write never overwrites them', async () => {
    vi.useFakeTimers();
    try {
      const mem = sampleMemory();
      store.insertMemory(mem);
      store.flush(); // baseline bytes on disk contain `mem`

      // Dirty the in-memory DB without flushing, then arm the real deferred
      // flush timer -- this is the "pending deferred flush" race scenario.
      store.touchMemory(mem.id);
      store.scheduleDeferredFlush();

      // Mirrors BackupService.beginRestoreOperation(): acquiring the restore
      // lifecycle lock must cancel the pending timer synchronously, before any
      // restored bytes are written to disk.
      const lifecycleToken = store.beginLifecycleOperation('restore');

      // Simulate the restore write: different bytes land on disk directly
      // (bypassing this store's flush()), exactly as atomicWriteFileSync does
      // in BackupService.restore before reloadFromDisk() is called.
      const restoredDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-restored-'));
      const restoredStore = new SqliteStore(restoredDir);
      await restoredStore.init();
      const restoredMem = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440099', checksum: 'restored-chk' };
      restoredStore.insertMemory(restoredMem);
      restoredStore.flush();
      const restoredBytes = readFileSync(restoredStore.getDatabasePath());
      restoredStore.close();
      rmSync(restoredDir, { recursive: true, force: true });

      writeFileSync(store.getDatabasePath(), restoredBytes);

      // Advance well past the deferred-flush delay. If the timer had survived
      // (i.e. cancelDeferredFlush() were not actually called), its callback
      // would flush the stale pre-restore in-memory state over the just-written
      // restored bytes.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(readFileSync(store.getDatabasePath()).equals(restoredBytes)).toBe(true);

      // The real reload path: reads afterward observe the restored dataset.
      await store.reloadFromDisk();
      store.endLifecycleOperation(lifecycleToken, 'restore');

      expect(store.getMemoryById(mem.id)).toBeNull();
      expect(store.getMemoryById(restoredMem.id)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects markStale, archiveMemory, and ordinary mutations while a restore reload is in flight', async () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    store.flush();

    const lifecycleToken = store.beginLifecycleOperation('restore');
    const reloadPromise = store.reloadFromDisk();

    // While the reload is in flight -- mirroring the window between
    // BackupService's beginRestoreOperation() and endRestoreLifecycleLock() --
    // every state-mutating path is rejected, including the retention-driven
    // paths (markStale/archiveMemory) that used to bypass the guard.
    expect(() => store.markStale(mem.id)).toThrow(/lifecycle operation/);
    expect(() => store.archiveMemory(mem, new Date().toISOString())).toThrow(/lifecycle operation/);
    expect(() => store.insertMemory({ ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440098', checksum: 'racer' })).toThrow(/lifecycle operation/);

    await reloadPromise;
    store.endLifecycleOperation(lifecycleToken, 'restore');

    // Guard lifted once the lifecycle operation ends.
    expect(() => store.markStale(mem.id)).not.toThrow();
  });

  // -- upsertMemoryFromPayload (bootstrap) --

  it('upsertMemoryFromPayload inserts a record from Qdrant payload', () => {
    const payload = {
      content: 'bootstrapped content',
      summary: 'bootstrapped summary',
      namespace: 'global',
      collection: 'general',
      type: 'semantic',
      tags: ['imported'],
      importance: 0.8,
      retention_tier: 'T1',
      device_id: 'device-1',
      created_at: '2026-01-01T00:00:00.000Z',
      source: 'api',
      category: null,
      decay_eligible: false,
      checksum: 'qdrant-chk',
    };
    const inserted = store.upsertMemoryFromPayload('bootstrap-id-1', payload);
    expect(inserted).toBe(true);

    const mem = store.getMemoryById('bootstrap-id-1');
    expect(mem).not.toBeNull();
    expect(mem!.content).toBe('bootstrapped content');
    expect(mem!.summary).toBe('bootstrapped summary');
    expect(mem!.importance).toBe(0.8);
    expect(mem!.retention_tier).toBe('T1');
    expect(mem!.device_id).toBe('device-1');
    expect(mem!.source).toBe('api');
    expect(mem!.decay_eligible).toBe(false);
    expect(mem!.vector_synced).toBe(true);
  });

  it('upsertMemoryFromPayload is idempotent — skips existing rows', () => {
    const payload = { content: 'first', summary: 'first', checksum: 'chk1' };
    expect(store.upsertMemoryFromPayload('dup-id', payload)).toBe(true);
    expect(store.upsertMemoryFromPayload('dup-id', { content: 'second', summary: 'second', checksum: 'chk2' })).toBe(false);
    expect(store.getMemoryById('dup-id')!.content).toBe('first');
  });

  it('upsertMemoryFromPayload applies defaults for missing fields', () => {
    const inserted = store.upsertMemoryFromPayload('defaults-id', {});
    expect(inserted).toBe(true);

    const mem = store.getMemoryById('defaults-id')!;
    expect(mem.content).toBe('');
    expect(mem.namespace).toBe('global');
    expect(mem.collection).toBe('general');
    expect(mem.type).toBe('semantic');
    expect(mem.importance).toBe(0.5);
    expect(mem.retention_tier).toBe('T2');
    expect(mem.source).toBe('import');
    expect(mem.decay_eligible).toBe(true);
  });

  it('upsertMemoryFromPayload converts epoch seconds expires_at', () => {
    const epochSec = 1735689600; // 2025-01-01T00:00:00Z
    store.upsertMemoryFromPayload('epoch-id', { expires_at: epochSec, checksum: 'e' });
    const mem = store.getMemoryById('epoch-id')!;
    expect(mem.expires_at).toBe(new Date(epochSec * 1000).toISOString());
  });

  it('upsertMemoryFromPayload populates FTS index for search', () => {
    store.upsertMemoryFromPayload('fts-id', {
      content: 'quantum computing breakthrough',
      summary: 'quantum summary',
      tags: ['physics', 'cs'],
      checksum: 'fts-chk',
    });
    const results = store.fullTextSearch('global', 'quantum', 10);
    expect(results.some(r => r.id === 'fts-id')).toBe(true);
  });

  // -- upsertMemoryFromPayload atomicity regression (audit follow-up 7.x) --

  it('upsertMemoryFromPayload normalizes an out-of-enum type instead of silently dropping the row', () => {
    // A payload whose `type` violates the `memories.type` CHECK constraint must be
    // normalized to the documented default ('semantic'), not silently dropped by
    // INSERT OR IGNORE while an orphan memories_fts row survives.
    const inserted = store.upsertMemoryFromPayload('bad-type-id', {
      content: 'payload with an invalid type field',
      summary: 'invalid type summary',
      type: 'not-a-real-type',
      checksum: 'bad-type-chk',
    });

    expect(inserted).toBe(true);

    const mem = store.getMemoryById('bad-type-id');
    expect(mem).not.toBeNull();
    expect(mem!.type).toBe('semantic');

    // No orphan FTS row: the memory is discoverable via full-text search exactly
    // because the backing `memories` row exists.
    const results = store.fullTextSearch('global', 'invalid type summary', 10);
    expect(results.some(r => r.id === 'bad-type-id')).toBe(true);
  });

  it('upsertMemoryFromPayload rolls back the memories insert if the FTS insert fails, leaving no orphan row and no over-reported success', () => {
    const dbInternal = (store as unknown as { db: DatabaseSync }).db;
    const originalPrepare = dbInternal.prepare.bind(dbInternal);
    dbInternal.prepare = ((sql: string) => {
      if (sql.includes('INSERT OR IGNORE INTO memories_fts')) {
        return {
          run: () => { throw new Error('simulated fts insert failure'); },
        } as unknown as StatementSync;
      }
      return originalPrepare(sql);
    }) as typeof dbInternal.prepare;

    try {
      expect(() => store.upsertMemoryFromPayload('atomic-fail-id', {
        content: 'should not persist',
        summary: 'should not persist',
        checksum: 'atomic-fail-chk',
      })).toThrow('simulated fts insert failure');
    } finally {
      dbInternal.prepare = originalPrepare;
    }

    // The transaction must have rolled back: no orphan `memories` row either.
    expect(store.getMemoryById('atomic-fail-id')).toBeNull();
    const results = store.fullTextSearch('global', 'should not persist', 10);
    expect(results.some(r => r.id === 'atomic-fail-id')).toBe(false);
  });

  it('fullTextSearch ranks by term-frequency relevance instead of a constant', () => {
    // Low relevance: one body mention.
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000a1', checksum: 'rk-low',
      content: 'a passing mention of vector search here', summary: 'misc note', tags: [],
    });
    // High relevance: repeated mentions plus a tag/summary hit.
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000a2', checksum: 'rk-high',
      content: 'vector vector vector indexing for vector search', summary: 'vector ranking', tags: ['vector'],
    });
    const results = store.fullTextSearch('global', 'vector', 10);
    expect(results.map(r => r.id)).toEqual([
      '00000000-0000-0000-0000-0000000000a2',
      '00000000-0000-0000-0000-0000000000a1',
    ]);
    // Ranks are real relevance scores (distinct, descending), not a constant.
    expect(results[0]!.rank).toBeGreaterThan(results[1]!.rank);
  });

  // openspec/changes/upgrade-fulltext-to-fts5, task 4.1: porter stemming means
  // a query term matches a differently-inflected form of the same word. Both
  // "runs" and "running" stem to "run" under SQLite's porter tokenizer
  // (verified directly against an fts5vocab table), but neither is a
  // substring of the other, so this only passes via real stemming — never by
  // accident of substring matching (unlike e.g. "deploy"/"deployed", which
  // would pass under plain LIKE too).
  it('fullTextSearch stemming: "runs" matches a memory containing only "running" (task 4.1)', () => {
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000401', checksum: 'stem-running',
      content: 'The background job keeps running until the queue is drained.',
      summary: 'background job note', tags: [],
    });
    const results = store.fullTextSearch('global', 'runs', 10);
    expect(results.some(r => r.id === '00000000-0000-0000-0000-000000000401')).toBe(true);
  });

  // openspec/changes/upgrade-fulltext-to-fts5, task 4.2: BM25 column weights
  // (1.0 content / 2.0 summary / 2.0 tags) mean a single match in the
  // (higher-weighted) summary outranks a single match in the (1x-weighted)
  // content, holding field length equal so length normalization doesn't
  // confound the comparison.
  it('fullTextSearch BM25 ranks a summary match above a content-only match, honoring column weights (task 4.2)', () => {
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000402', checksum: 'bm25-summary-hit',
      content: 'filler filler filler filler', summary: 'onboarding', tags: [],
    });
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000403', checksum: 'bm25-content-hit',
      content: 'onboarding filler filler filler', summary: 'unrelated summary text', tags: [],
    });
    const results = store.fullTextSearch('global', 'onboarding', 10);
    expect(results.map(r => r.id)).toEqual([
      '00000000-0000-0000-0000-000000000402',
      '00000000-0000-0000-0000-000000000403',
    ]);
  });

  // openspec/changes/upgrade-fulltext-to-fts5, task 4.4: queries containing
  // FTS5 query-syntax tokens must not error and must be treated as literal
  // search text (buildFts5MatchExpression double-quotes every term).
  it('fullTextSearch treats FTS5 operator syntax in the query as literal text without erroring (task 4.4)', () => {
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000404', checksum: 'match-safety',
      content: 'a message about near neighbors and a wildcard star test with parens',
      summary: 'operator safety fixture', tags: [],
    });
    const dangerousQueries = ['NEAR', '"quoted"', 'foo*', '(parens)', 'foo AND bar', 'a"b', 'col:content'];
    for (const query of dangerousQueries) {
      expect(() => store.fullTextSearch('global', query, 10)).not.toThrow();
    }
  });

  // openspec/changes/upgrade-fulltext-to-fts5, task 3.3: with the FTS5
  // capability probe forced false (and the schema rebuilt to match, exactly
  // as `ensureFtsSchema` would after a real probe failure), fulltext search
  // still works correctly via the legacy LIKE-based path — the routing
  // branch, not just the health/log visibility half, is exercised for real.
  it('fullTextSearch routes to the legacy LIKE-based path when FTS5 is unavailable (task 3.3)', () => {
    const internal = store as unknown as { ftsAvailable: boolean; ensureFtsSchema: () => void };
    internal.ftsAvailable = false;
    internal.ensureFtsSchema();

    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000405', checksum: 'legacy-path',
      content: 'a passing mention of vector search here', summary: 'misc note', tags: [],
    });
    expect(store.isFts5Available()).toBe(false);
    const results = store.fullTextSearch('global', 'vector', 10);
    expect(results.some(r => r.id === '00000000-0000-0000-0000-000000000405')).toBe(true);
  });

  // openspec/changes/upgrade-fulltext-to-fts5, task 4.3: a store whose
  // on-disk `memories_fts` is still the legacy plain table (simulating an
  // upgrade from a pre-FTS5 build) migrates to the FTS5 table on the next
  // open, backfilling from `memories` — the source of truth, not the stale
  // legacy FTS rows — and the migration is idempotent across repeated opens.
  it('migrates a legacy plain-table memories_fts to FTS5 on reopen, backfilling from memories (task 4.3)', async () => {
    const mem = {
      ...sampleMemory(), id: '00000000-0000-0000-0000-000000000406', checksum: 'migrate-me',
      content: 'notes about deployment automation and pipelines', summary: 'automation summary', tags: ['ops'],
    };
    store.insertMemory(mem);

    // Downgrade the on-disk memories_fts to the pre-migration legacy shape,
    // deliberately with stale/wrong data, so a correct migration must ignore
    // it and rebuild from `memories` instead.
    const internal = store as unknown as { db: DatabaseSync };
    internal.db.exec('DROP TABLE IF EXISTS memories_fts');
    internal.db.exec(`
      CREATE TABLE memories_fts (
        id TEXT PRIMARY KEY, namespace TEXT NOT NULL,
        content TEXT NOT NULL, summary TEXT NOT NULL, tags TEXT NOT NULL
      )
    `);
    internal.db.prepare(
      `INSERT INTO memories_fts (id, namespace, content, summary, tags) VALUES (?, ?, ?, ?, ?)`,
    ).run(mem.id, mem.namespace, 'stale wrong content', 'stale wrong summary', 'stale');

    await store.reloadFromDisk();

    const table = internal.db.prepare(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'`,
    ).get() as { sql: string } | undefined;
    expect(table?.sql).toMatch(/CREATE VIRTUAL TABLE/i);

    // Backfilled from `memories` (real content), not the stale legacy row,
    // and stemmed ("automate" -> "automation").
    const results = store.fullTextSearch('global', 'automate', 10);
    expect(results.some(r => r.id === mem.id)).toBe(true);

    // Idempotent: a second reopen is a no-op, not an error, and results hold.
    await store.reloadFromDisk();
    const resultsAgain = store.fullTextSearch('global', 'automate', 10);
    expect(resultsAgain.some(r => r.id === mem.id)).toBe(true);
  });

  it('fullTextSearch type filter returns up to limit matching rows instead of starving on higher-ranked non-matches', () => {
    // push-down-recall-filters regression: three higher-relevance 'episodic'
    // rows outrank three lower-relevance 'procedural' rows. A limit of 3 with
    // no filter would return only the episodic rows; pushing the type
    // predicate into the query must return the 3 procedural rows instead of
    // zero (the pre-push-down post-filter would have discarded all 3
    // episodic winners and returned nothing).
    for (let i = 0; i < 3; i++) {
      store.insertMemory({
        ...sampleMemory(), id: `00000000-0000-0000-0000-0000000000c${i}`, checksum: `starve-hi-${i}`,
        type: 'episodic', content: 'widget widget widget widget configuration', summary: 'widget', tags: [],
      });
    }
    for (let i = 0; i < 3; i++) {
      store.insertMemory({
        ...sampleMemory(), id: `00000000-0000-0000-0000-0000000000d${i}`, checksum: `starve-lo-${i}`,
        type: 'procedural', content: 'a single mention of widget configuration', summary: 'widget setup', tags: [],
      });
    }

    const unfiltered = store.fullTextSearch('global', 'widget', 3);
    expect(unfiltered.every(r => r.id.includes('-0000000000c'))).toBe(true);

    const filtered = store.fullTextSearch('global', 'widget', 3, undefined, { type: 'procedural' });
    expect(filtered).toHaveLength(3);
    expect(filtered.every(r => r.id.includes('-0000000000d'))).toBe(true);
  });

  it('fullTextSearch tags filter matches delimiter-aware, not by substring', () => {
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000e1', checksum: 'tag-exact',
      content: 'quarterly budget review notes', summary: 'budget notes', tags: ['finance'],
    });
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000e2', checksum: 'tag-substr',
      content: 'quarterly budget review notes', summary: 'budget notes', tags: ['finance-legacy'],
    });

    const filtered = store.fullTextSearch('global', 'budget', 10, undefined, { tags: ['finance'] });
    expect(filtered.map(r => r.id)).toEqual(['00000000-0000-0000-0000-0000000000e1']);
  });

  it('fullTextSearch tags filter matches an auto-derived tag with no code changes (add-auto-tagging 4.1)', async () => {
    // Auto-derived tags are stored as ordinary `tags` array entries — this
    // exercises the same tags-filter push-down as any caller-supplied tag,
    // confirming no change is needed downstream (design.md, Context).
    const { extractAutoTags } = await import('../domain/auto-tag.js');
    const content = 'See src/pipeline/index.ts for the extractionEnabled flag.';
    const autoTags = extractAutoTags(content, 6);
    expect(autoTags).toContain('src-pipeline-index-ts');

    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000e3', checksum: 'auto-tag-match',
      content, summary: 'pipeline note', tags: autoTags,
    });
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000e4', checksum: 'auto-tag-no-match',
      content: 'an unrelated memory about pipeline scheduling', summary: 'unrelated', tags: [],
    });

    const filtered = store.fullTextSearch('global', 'pipeline', 10, undefined, { tags: ['src-pipeline-index-ts'] });
    expect(filtered.map(r => r.id)).toEqual(['00000000-0000-0000-0000-0000000000e3']);
  });

  it('fullTextSearch after/before filter excludes memories outside the window and includes ones inside it', () => {
    // add-time-scoped-recall: created_at >= after / created_at <= before pushed
    // down into the query, including boundary (exactly-equal) cases.
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000f1', checksum: 'time-before-window',
      content: 'archive summary of decisions', summary: 'archive summary', tags: [],
      created_at: '2026-01-01T00:00:00.000Z',
    });
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000f2', checksum: 'time-lower-bound',
      content: 'archive summary of decisions', summary: 'archive summary', tags: [],
      created_at: '2026-02-01T00:00:00.000Z',
    });
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000f3', checksum: 'time-in-window',
      content: 'archive summary of decisions', summary: 'archive summary', tags: [],
      created_at: '2026-03-01T00:00:00.000Z',
    });
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000f4', checksum: 'time-upper-bound',
      content: 'archive summary of decisions', summary: 'archive summary', tags: [],
      created_at: '2026-04-01T00:00:00.000Z',
    });
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000f5', checksum: 'time-after-window',
      content: 'archive summary of decisions', summary: 'archive summary', tags: [],
      created_at: '2026-05-01T00:00:00.000Z',
    });

    const filtered = store.fullTextSearch('global', 'archive summary', 10, undefined, {
      after: '2026-02-01T00:00:00.000Z', before: '2026-04-01T00:00:00.000Z',
    });
    expect(new Set(filtered.map(r => r.id))).toEqual(new Set([
      '00000000-0000-0000-0000-0000000000f2',
      '00000000-0000-0000-0000-0000000000f3',
      '00000000-0000-0000-0000-0000000000f4',
    ]));
  });

  it('getMemoryByChecksum scopes to collection when provided', () => {
    const inGeneral = { ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000b1', collection: 'general', checksum: 'dup-chk' };
    const inWork = { ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000b2', collection: 'work', checksum: 'dup-chk' };
    store.insertMemory(inGeneral);
    store.insertMemory(inWork);
    // Collection-scoped: identical content in a different collection is not a match.
    expect(store.getMemoryByChecksum('global', 'dup-chk', 'work')!.id).toBe(inWork.id);
    expect(store.getMemoryByChecksum('global', 'dup-chk', 'general')!.id).toBe(inGeneral.id);
    expect(store.getMemoryByChecksum('global', 'dup-chk', 'archive')).toBeNull();
    // Unscoped lookup still finds one (back-compat).
    expect(store.getMemoryByChecksum('global', 'dup-chk')).not.toBeNull();
  });

  it('listMemoriesInCollection scopes by namespace and collection', () => {
    store.insertMemory({ ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000c1', collection: 'work', checksum: 'c1' });
    store.insertMemory({ ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000c2', collection: 'general', checksum: 'c2' });
    store.insertMemory({ ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000c3', namespace: 'other', collection: 'work', checksum: 'c3' });
    const work = store.listMemoriesInCollection('global', 'work', 10);
    expect(work.map(m => m.id)).toEqual(['00000000-0000-0000-0000-0000000000c1']);
  });

  // -- Review queue (add-review-and-archive-recall) --

  it('listReviewDue returns only due, non-archived T1 memories in the namespace, oldest first, paginated', () => {
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000d1', checksum: 'd1',
      retention_tier: 'T1', review_due: '2026-01-01T00:00:00.000Z',
    });
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000d2', checksum: 'd2',
      retention_tier: 'T1', review_due: '2026-02-01T00:00:00.000Z',
    });
    // Not due yet (review_due after the bound) -- excluded.
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000d3', checksum: 'd3',
      retention_tier: 'T1', review_due: '2027-01-01T00:00:00.000Z',
    });
    // Wrong tier -- review_due is set but T1-only listing excludes it.
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000d4', checksum: 'd4',
      retention_tier: 'T2', review_due: '2026-01-15T00:00:00.000Z',
    });
    // Different namespace -- excluded.
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000d5', checksum: 'd5', namespace: 'other',
      retention_tier: 'T1', review_due: '2026-01-01T00:00:00.000Z',
    });

    const before = '2026-06-01T00:00:00.000Z';
    const page1 = store.listReviewDue('global', before, 1);
    expect(page1.map(m => m.id)).toEqual(['00000000-0000-0000-0000-0000000000d1']);

    const cursor = `${page1[0]!.review_due}|${page1[0]!.id}`;
    const page2 = store.listReviewDue('global', before, 1, cursor);
    expect(page2.map(m => m.id)).toEqual(['00000000-0000-0000-0000-0000000000d2']);

    const page3 = store.listReviewDue('global', before, 10);
    expect(page3.map(m => m.id)).toEqual([
      '00000000-0000-0000-0000-0000000000d1',
      '00000000-0000-0000-0000-0000000000d2',
    ]);
  });

  it('keyset-pages expired T2/T3 memories in deterministic expiry and id order', () => {
    const expiresAt = '2026-01-01T00:00:00.000Z';
    for (const id of ['00000000-0000-0000-0000-0000000000e3', '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000e2']) {
      store.insertMemory({
        ...sampleMemory(), id, checksum: id, retention_tier: 'T2', expires_at: expiresAt, decay_eligible: true,
      });
    }
    store.insertMemory({
      ...sampleMemory(), id: '00000000-0000-0000-0000-0000000000e4', checksum: 't1',
      retention_tier: 'T1', expires_at: expiresAt, decay_eligible: true,
    });

    const page1 = store.listExpiredMemoriesPage('2026-02-01T00:00:00.000Z', 2);
    const cursor = `${page1[1]!.expires_at}|${page1[1]!.id}`;
    const page2 = store.listExpiredMemoriesPage('2026-02-01T00:00:00.000Z', 2, cursor);

    expect(page1.map(memory => memory.id)).toEqual([
      '00000000-0000-0000-0000-0000000000e1',
      '00000000-0000-0000-0000-0000000000e2',
    ]);
    expect(page2.map(memory => memory.id)).toEqual(['00000000-0000-0000-0000-0000000000e3']);
    expect(store.countExpiredDeletableMemories('2026-02-01T00:00:00.000Z')).toBe(3);
  });

  it('searchArchived matches retained summary/tags and scopes to the given namespace', () => {
    const mem = { ...sampleMemory(), namespace: 'global', retention_tier: 'T2' as const };
    store.archiveMemory({ ...mem, summary: 'a note about kubernetes', tags: ['ops'] }, '2026-01-01T00:00:00.000Z');
    store.archiveMemory(
      { ...mem, id: '00000000-0000-0000-0000-0000000000a2', summary: 'unrelated content', tags: ['kubernetes-tag'] },
      '2026-01-02T00:00:00.000Z',
    );
    store.archiveMemory(
      { ...mem, id: '00000000-0000-0000-0000-0000000000a3', namespace: 'other', summary: 'kubernetes in another namespace', tags: [] },
      '2026-01-03T00:00:00.000Z',
    );

    const bySummary = store.searchArchived('global', 'kubernetes', 10);
    expect(bySummary.map(r => r.memory_id).sort()).toEqual([mem.id, '00000000-0000-0000-0000-0000000000a2'].sort());

    const noMatch = store.searchArchived('global', 'nonexistent-term', 10);
    expect(noMatch).toEqual([]);
  });

  it('converges repeated archive attempts to one current archive record', () => {
    const mem = { ...sampleMemory(), retention_tier: 'T2' as const };
    store.archiveMemory({ ...mem, summary: 'first summary', tags: ['first'] }, '2026-01-01T00:00:00.000Z');
    store.archiveMemory({ ...mem, summary: 'replacement summary', tags: ['replacement'] }, '2026-02-01T00:00:00.000Z');

    expect(store.countArchivedMemories()).toBe(1);
    expect(store.getArchiveByMemoryId(mem.id)).toMatchObject({
      memory_id: mem.id,
      summary: 'replacement summary',
      expired_at: '2026-02-01T00:00:00.000Z',
      tags: ['replacement'],
    });
  });

  it('deduplicates legacy archive rows before installing the archive identity index', async () => {
    const internal = store as unknown as { db: DatabaseSync };
    internal.db.exec('DROP INDEX idx_memory_archive_memory_id_unique');
    const insert = internal.db.prepare(
      `INSERT INTO memory_archive (memory_id, summary, tier, namespace, created_at, expired_at, access_count, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run('legacy-archive', 'older', 'T2', 'global', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 1, '[]');
    insert.run('legacy-archive', 'newer', 'T2', 'global', '2026-01-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z', 2, '[]');
    store.close();

    store = new SqliteStore(tempDir);
    await store.init();

    expect(store.countArchivedMemories()).toBe(1);
    expect(store.getArchiveByMemoryId('legacy-archive')).toMatchObject({
      summary: 'newer', expired_at: '2026-02-02T00:00:00.000Z', access_count: 2,
    });
  });

  it('searchArchived matches multi-word queries whose terms are non-contiguous in the summary', () => {
    const mem = { ...sampleMemory(), namespace: 'global', retention_tier: 'T2' as const };
    store.archiveMemory(
      { ...mem, summary: 'deployment note for the functional test', tags: [] },
      '2026-01-01T00:00:00.000Z',
    );

    // "for the" breaks contiguity — the whole-substring implementation missed this.
    const hits = store.searchArchived('global', 'deployment functional test', 10);
    expect(hits.map(r => r.memory_id)).toEqual([mem.id]);
  });

  it('searchArchived lets different terms be satisfied by summary and tags independently', () => {
    const mem = { ...sampleMemory(), namespace: 'global', retention_tier: 'T2' as const };
    store.archiveMemory(
      { ...mem, summary: 'a note about kubernetes', tags: ['ops'] },
      '2026-01-01T00:00:00.000Z',
    );

    const hits = store.searchArchived('global', 'kubernetes ops', 10);
    expect(hits.map(r => r.memory_id)).toEqual([mem.id]);
  });

  it('searchArchived requires every term to match (AND semantics)', () => {
    const mem = { ...sampleMemory(), namespace: 'global', retention_tier: 'T2' as const };
    store.archiveMemory(
      { ...mem, summary: 'a note about kubernetes', tags: ['ops'] },
      '2026-01-01T00:00:00.000Z',
    );

    expect(store.searchArchived('global', 'kubernetes zeppelin', 10)).toEqual([]);
  });

  it('searchArchived returns nothing for empty or whitespace-only queries', () => {
    const mem = { ...sampleMemory(), namespace: 'global', retention_tier: 'T2' as const };
    store.archiveMemory(
      { ...mem, summary: 'a note about kubernetes', tags: ['ops'] },
      '2026-01-01T00:00:00.000Z',
    );

    // Regression: the old `LIKE '%%'` shape matched every archived row.
    expect(store.searchArchived('global', '', 10)).toEqual([]);
    expect(store.searchArchived('global', '   ', 10)).toEqual([]);
  });

  it('does not let archive LIKE wildcards enumerate unrelated rows', () => {
    const mem = { ...sampleMemory(), namespace: 'global', retention_tier: 'T2' as const };
    store.archiveMemory({ ...mem, summary: 'alpha only', tags: [] }, '2026-01-01T00:00:00.000Z');
    store.archiveMemory(
      { ...mem, id: '00000000-0000-0000-0000-0000000000ac', summary: 'bravo only', tags: [] },
      '2026-01-02T00:00:00.000Z',
    );

    expect(store.searchArchived('global', '%', 10)).toEqual([]);
    expect(store.searchArchived('global', '_', 10)).toEqual([]);
    expect(store.searchArchived('global', '😀', 10)).toEqual([]);
    expect(store.searchArchived('global', 'alpha!!!', 10).map(row => row.memory_id)).toEqual([mem.id]);
  });

  it('searchArchive (CLI, namespace-agnostic) tokenizes the same way', () => {
    const mem = { ...sampleMemory(), namespace: 'global', retention_tier: 'T2' as const };
    store.archiveMemory(
      { ...mem, summary: 'deployment note for the functional test', tags: [] },
      '2026-01-01T00:00:00.000Z',
    );
    store.archiveMemory(
      { ...mem, id: '00000000-0000-0000-0000-0000000000b2', namespace: 'other', summary: 'functional deployment elsewhere', tags: [] },
      '2026-01-02T00:00:00.000Z',
    );

    // Multi-word, non-contiguous terms match, across all namespaces.
    const hits = store.searchArchive('deployment functional', 10);
    expect(hits.map(r => r.memory_id).sort()).toEqual([mem.id, '00000000-0000-0000-0000-0000000000b2'].sort());

    // Empty query matches nothing rather than everything.
    expect(store.searchArchive('', 10)).toEqual([]);
  });

  it('searchArchived still matches contiguous-substring and single-term queries as before', () => {
    const mem = { ...sampleMemory(), namespace: 'global', retention_tier: 'T2' as const };
    store.archiveMemory(
      { ...mem, summary: 'deployment note for the functional test', tags: [] },
      '2026-01-01T00:00:00.000Z',
    );

    expect(store.searchArchived('global', 'functional test', 10).map(r => r.memory_id)).toEqual([mem.id]);
    expect(store.searchArchived('global', 'Deployment', 10).map(r => r.memory_id)).toEqual([mem.id]);
  });

  // -- Health --

  it('passes health check', () => {
    expect(store.healthCheck()).toBe(true);
  });

  // -- Retention state (GC degraded signal + cleanup lag) --

  it('reports no degraded retention state and null last_success_at before any GC run', () => {
    expect(store.getRetentionDegraded()).toEqual({ degraded: false, message: null, last_success_at: null });
  });

  it('records last_success_at on a clean run and clears it back to healthy', () => {
    store.setRetentionDegraded(false, null, '2026-03-10T02:00:00.000Z');
    expect(store.getRetentionDegraded()).toEqual({
      degraded: false,
      message: null,
      last_success_at: '2026-03-10T02:00:00.000Z',
    });
  });

  it('preserves last_success_at across a subsequent degraded run (cleanup lag keeps growing)', () => {
    store.setRetentionDegraded(false, null, '2026-03-10T02:00:00.000Z');
    store.setRetentionDegraded(true, 'archive failed', '2026-03-11T02:00:00.000Z');
    expect(store.getRetentionDegraded()).toEqual({
      degraded: true,
      message: 'archive failed',
      last_success_at: '2026-03-10T02:00:00.000Z', // unchanged: the failed run didn't complete cleanly
    });
  });

  it('advances last_success_at again once a later run completes cleanly', () => {
    store.setRetentionDegraded(false, null, '2026-03-10T02:00:00.000Z');
    store.setRetentionDegraded(true, 'archive failed', '2026-03-11T02:00:00.000Z');
    store.setRetentionDegraded(false, null, '2026-03-12T02:00:00.000Z');
    expect(store.getRetentionDegraded()).toEqual({
      degraded: false,
      message: null,
      last_success_at: '2026-03-12T02:00:00.000Z',
    });
  });
});

// openspec/changes/stamp-embedding-provenance
describe('SqliteStore embedding provenance', () => {
  let store: SqliteStore;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-'));
    store = new SqliteStore(tempDir);
    await store.init();
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function baseMemory() {
    return {
      id: '550e8400-e29b-41d4-a716-446655440000',
      namespace: 'global',
      collection: 'general',
      type: 'semantic' as const,
      category: null,
      content: 'test content',
      summary: 'test content',
      tags: [] as string[],
      source: 'cli' as const,
      checksum: 'abc123',
      importance: 0.5,
      access_count: 0,
      last_operation: 'ADD' as const,
      merged_from: null,
      embedding_model: null as string | null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_accessed: new Date().toISOString(),
    };
  }
  const sampleMemory = (overrides: Partial<ReturnType<typeof baseMemory>> = {}) => ({ ...baseMemory(), ...overrides });

  it('a fresh store has no expected embedding identity', () => {
    expect(store.getExpectedEmbeddingIdentity()).toBeNull();
  });

  it('adoptEmbeddingIdentityIfAbsent sets the expectation only the first time', () => {
    store.adoptEmbeddingIdentityIfAbsent('openai/text-embedding-3-small@1536');
    expect(store.getExpectedEmbeddingIdentity()).toBe('openai/text-embedding-3-small@1536');

    // A second adopt call with a different identity is a no-op: adoption only
    // ever happens once, absent an explicit setExpectedEmbeddingIdentity.
    store.adoptEmbeddingIdentityIfAbsent('azure-foundry/other@1536');
    expect(store.getExpectedEmbeddingIdentity()).toBe('openai/text-embedding-3-small@1536');
  });

  it('setExpectedEmbeddingIdentity unconditionally overwrites the expectation', () => {
    store.adoptEmbeddingIdentityIfAbsent('openai/text-embedding-3-small@1536');
    store.setExpectedEmbeddingIdentity('azure-foundry/other@1536');
    expect(store.getExpectedEmbeddingIdentity()).toBe('azure-foundry/other@1536');
  });

  it('a fresh store has no vector-drift cause on record (task 3.3)', () => {
    expect(store.getVectorDriftState()).toEqual({ cause: null, message: null, updated_at: null });
  });

  it('setVectorDriftState persists and round-trips a drift cause with its message', () => {
    store.setVectorDriftState('full-rebuild', 'embedding model changed since backup');
    const state = store.getVectorDriftState();
    expect(state.cause).toBe('full-rebuild');
    expect(state.message).toBe('embedding model changed since backup');
    expect(state.updated_at).toEqual(expect.any(String));
  });

  it('setVectorDriftState(null) clears a previously recorded cause', () => {
    store.setVectorDriftState('inspection-failed', 'Qdrant unreachable during restore');
    expect(store.getVectorDriftState().cause).toBe('inspection-failed');

    store.setVectorDriftState(null);
    expect(store.getVectorDriftState()).toMatchObject({ cause: null, message: null });
  });

  it('setVectorDriftState overwrites a prior cause rather than accumulating rows', () => {
    store.setVectorDriftState('partial-drift', 'first pass');
    store.setVectorDriftState('full-rebuild', 'second pass');
    expect(store.getVectorDriftState()).toMatchObject({ cause: 'full-rebuild', message: 'second pass' });
  });

  it('stores and round-trips a null embedding_model for a row that never specifies one', () => {
    store.insertMemory(sampleMemory());
    const mem = store.getMemoryById('550e8400-e29b-41d4-a716-446655440000');
    expect(mem?.embedding_model).toBeNull();
  });

  it('stores and round-trips a non-null embedding_model', () => {
    store.insertMemory(sampleMemory({ embedding_model: 'openai/text-embedding-3-small@1536' }));
    const mem = store.getMemoryById('550e8400-e29b-41d4-a716-446655440000');
    expect(mem?.embedding_model).toBe('openai/text-embedding-3-small@1536');
  });

  it('updateMemory can change the embedding_model stamp', () => {
    store.insertMemory(sampleMemory({ embedding_model: 'openai/old@1536' }));
    store.updateMemory('550e8400-e29b-41d4-a716-446655440000', { embedding_model: 'openai/new@1536' });
    const mem = store.getMemoryById('550e8400-e29b-41d4-a716-446655440000');
    expect(mem?.embedding_model).toBe('openai/new@1536');
  });

  describe('stale embedding stamp selection', () => {
    const activeIdentity = 'openai/text-embedding-3-small@1536';

    beforeEach(() => {
      store.insertMemory(sampleMemory({
        id: '00000000-0000-0000-0000-000000000001', embedding_model: activeIdentity,
      }));
      store.insertMemory(sampleMemory({
        id: '00000000-0000-0000-0000-000000000002', embedding_model: 'azure-foundry/old@1536',
      }));
      store.insertMemory(sampleMemory({
        id: '00000000-0000-0000-0000-000000000003', embedding_model: null,
      }));
    });

    it('excludes rows already matching the active identity and legacy (NULL) rows by default', () => {
      expect(store.countMemoriesWithStaleEmbeddingStamp(activeIdentity, false)).toBe(1);
      const rows = store.listMemoriesWithStaleEmbeddingStamp(activeIdentity, false, 10);
      expect(rows.map(r => r.id)).toEqual(['00000000-0000-0000-0000-000000000002']);
    });

    it('includes legacy (NULL) rows when includeLegacy is true', () => {
      expect(store.countMemoriesWithStaleEmbeddingStamp(activeIdentity, true)).toBe(2);
      const rows = store.listMemoriesWithStaleEmbeddingStamp(activeIdentity, true, 10);
      expect(rows.map(r => r.id).sort()).toEqual([
        '00000000-0000-0000-0000-000000000002',
        '00000000-0000-0000-0000-000000000003',
      ]);
    });

    it('a row re-stamped with the active identity stops matching the selection (convergence)', () => {
      store.updateMemory('00000000-0000-0000-0000-000000000002', { embedding_model: activeIdentity });
      expect(store.countMemoriesWithStaleEmbeddingStamp(activeIdentity, false)).toBe(0);
    });
  });
});

// align-runtime-entrypoint-contracts task 3.1
describe('SqliteStore bootstrap hydration state', () => {
  let store: SqliteStore;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-'));
    store = new SqliteStore(tempDir);
    await store.init();
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('a fresh store has no recorded hydration state', () => {
    expect(store.getBootstrapHydrationState()).toEqual([]);
  });

  it('setBootstrapCollectionComplete records a complete row with the hydrated count', () => {
    store.setBootstrapCollectionComplete('bhgbrain_global_general', 4);
    const state = store.getBootstrapHydrationState();
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({
      collection_name: 'bhgbrain_global_general',
      status: 'complete',
      hydrated_count: 4,
      last_error: null,
    });
  });

  it('setBootstrapCollectionFailed records a failed row with the error message', () => {
    store.setBootstrapCollectionFailed('bhgbrain_global_general', 'Qdrant connection reset');
    const state = store.getBootstrapHydrationState();
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({
      collection_name: 'bhgbrain_global_general',
      status: 'failed',
      hydrated_count: 0,
      last_error: 'Qdrant connection reset',
    });
  });

  it('a later call for the same collection overwrites its prior status (upsert, not append)', () => {
    store.setBootstrapCollectionFailed('bhgbrain_global_general', 'transient error');
    store.setBootstrapCollectionComplete('bhgbrain_global_general', 3);

    const state = store.getBootstrapHydrationState();
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({ status: 'complete', hydrated_count: 3, last_error: null });
  });

  it('tracks multiple collections independently', () => {
    store.setBootstrapCollectionComplete('bhgbrain_global_general', 2);
    store.setBootstrapCollectionFailed('bhgbrain_global_notes', 'timeout');

    const state = store.getBootstrapHydrationState();
    expect(state).toHaveLength(2);
    expect(state).toContainEqual(expect.objectContaining({ collection_name: 'bhgbrain_global_general', status: 'complete' }));
    expect(state).toContainEqual(expect.objectContaining({ collection_name: 'bhgbrain_global_notes', status: 'failed' }));
  });
});

// add-memory-provenance-metadata, task 8.4
describe('SqliteStore origin/confidence (add-memory-provenance-metadata)', () => {
  let store: SqliteStore;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-'));
    store = new SqliteStore(tempDir);
    await store.init();
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function baseMemory() {
    return {
      id: '550e8400-e29b-41d4-a716-446655440000',
      namespace: 'global',
      collection: 'general',
      type: 'semantic' as const,
      category: null,
      content: 'test content',
      summary: 'test content',
      tags: [] as string[],
      source: 'cli' as const,
      checksum: 'abc123',
      importance: 0.5,
      access_count: 0,
      last_operation: 'ADD' as const,
      merged_from: null,
      origin: null as { session_id?: string; tool?: string; repo?: string; branch?: string } | null,
      confidence: 1.0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_accessed: new Date().toISOString(),
    };
  }
  const sampleMemory = (overrides: Partial<ReturnType<typeof baseMemory>> = {}) => ({ ...baseMemory(), ...overrides });

  it('round-trips a null origin and default confidence', () => {
    store.insertMemory(sampleMemory());
    const mem = store.getMemoryById('550e8400-e29b-41d4-a716-446655440000');
    expect(mem?.origin).toBeNull();
    expect(mem?.confidence).toBe(1.0);
  });

  it('round-trips a populated origin and explicit confidence', () => {
    store.insertMemory(sampleMemory({
      origin: { session_id: 'sess-1', tool: 'claude-code', repo: 'BHGBrain', branch: 'main' },
      confidence: 0.42,
    }));
    const mem = store.getMemoryById('550e8400-e29b-41d4-a716-446655440000');
    expect(mem?.origin).toEqual({ session_id: 'sess-1', tool: 'claude-code', repo: 'BHGBrain', branch: 'main' });
    expect(mem?.confidence).toBe(0.42);
  });

  it('a pre-migration row (insert omitting origin/confidence entirely) hydrates as origin: null, confidence: 1.0', () => {
    // Simulates a row written by a pre-migration INSERT that never named the
    // origin/confidence columns at all — relying purely on the column
    // defaults the additive migration establishes (`origin` nullable,
    // `confidence REAL NOT NULL DEFAULT 1.0`), not on any application code
    // path that explicitly sets them.
    const dbInternal = (store as unknown as { db: DatabaseSync }).db;
    const now = new Date().toISOString();
    dbInternal.prepare(
      `INSERT INTO memories (
        id, namespace, collection, type, category, content, summary, tags, source, checksum,
        importance, retention_tier, decay_eligible, access_count, last_operation, stale, archived,
        vector_synced, pinned, created_at, updated_at, last_accessed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'pre-migration-id', 'global', 'general', 'semantic', null, 'legacy content', 'legacy content',
      '[]', 'cli', 'legacy-checksum', 0.5, 'T2', 1, 0, 'ADD', 0, 0, 1, 0, now, now, now,
    );
    const mem = store.getMemoryById('pre-migration-id');
    expect(mem?.origin).toBeNull();
    expect(mem?.confidence).toBe(1.0);
  });

  it('updateMemory replaces origin and confidence', () => {
    store.insertMemory(sampleMemory({ origin: { tool: 'old-tool' }, confidence: 0.5 }));
    store.updateMemory('550e8400-e29b-41d4-a716-446655440000', {
      origin: { tool: 'new-tool' }, confidence: 0.9,
    });
    const mem = store.getMemoryById('550e8400-e29b-41d4-a716-446655440000');
    expect(mem?.origin).toEqual({ tool: 'new-tool' });
    expect(mem?.confidence).toBe(0.9);
  });

  it('updateMemory can clear origin back to null', () => {
    store.insertMemory(sampleMemory({ origin: { tool: 'old-tool' }, confidence: 0.5 }));
    store.updateMemory('550e8400-e29b-41d4-a716-446655440000', { origin: null });
    const mem = store.getMemoryById('550e8400-e29b-41d4-a716-446655440000');
    expect(mem?.origin).toBeNull();
  });

  it('upsertMemoryFromPayload narrows a malformed payload.origin/payload.confidence without throwing', () => {
    const inserted = store.upsertMemoryFromPayload('660e8400-e29b-41d4-a716-446655440001', {
      content: 'recovered content',
      summary: 'recovered',
      namespace: 'global',
      collection: 'general',
      origin: 'not-an-object',
      confidence: 'not-a-number',
    });
    expect(inserted).toBe(true);
    const mem = store.getMemoryById('660e8400-e29b-41d4-a716-446655440001');
    expect(mem?.origin).toBeNull();
    expect(mem?.confidence).toBe(1.0);
  });

  it('upsertMemoryFromPayload narrows a null payload.origin without throwing', () => {
    const inserted = store.upsertMemoryFromPayload('770e8400-e29b-41d4-a716-446655440002', {
      content: 'recovered content 2',
      summary: 'recovered',
      namespace: 'global',
      collection: 'general',
      origin: null,
    });
    expect(inserted).toBe(true);
    const mem = store.getMemoryById('770e8400-e29b-41d4-a716-446655440002');
    expect(mem?.origin).toBeNull();
    expect(mem?.confidence).toBe(1.0);
  });

  it('upsertMemoryFromPayload carries forward a well-formed payload.origin/payload.confidence', () => {
    const inserted = store.upsertMemoryFromPayload('880e8400-e29b-41d4-a716-446655440003', {
      content: 'recovered content 3',
      summary: 'recovered',
      namespace: 'global',
      collection: 'general',
      origin: { tool: 'recovered-tool' },
      confidence: 0.77,
    });
    expect(inserted).toBe(true);
    const mem = store.getMemoryById('880e8400-e29b-41d4-a716-446655440003');
    expect(mem?.origin).toEqual({ tool: 'recovered-tool' });
    expect(mem?.confidence).toBe(0.77);
  });

  // migrate-sqlite-to-native-engine task 4.3: durability. WAL + synchronous=NORMAL
  // makes a committed write durable at commit time, with no deferred-flush window
  // to lose it to — the property sql.js's memory-only engine could never provide.
  // A second SqliteStore is opened on the same dataDir *after* the first is closed
  // (rather than mid-process) so this only proves persistence-to-disk, not merely
  // in-memory state surviving within one connection.
  it('a committed write survives close and reopen without ever calling flush() (durability)', async () => {
    const mem = sampleMemory();
    store.insertMemory(mem);
    // No flush() call. If this were still the old deferred-flush world, an
    // unflushed write would be lost here.
    store.close();

    const reopened = new SqliteStore(tempDir);
    await reopened.init();
    const found = reopened.getMemoryById(mem.id);
    expect(found).not.toBeNull();
    expect(found!.content).toBe(mem.content);
    expect(found!.summary).toBe(mem.summary);

    // Hand the reopened connection to the outer afterEach so it (and tempDir)
    // still get cleaned up exactly once.
    store = reopened;
  });

  // harden-http-server-lifecycle task 6.1: the shutdown sequence calls
  // scheduleDeferredFlush() (from access-tracking writes) and then close() —
  // this proves that ordering persists state on its own, with no extra
  // flushIfDirty() call after close() required for the data to survive a
  // fresh load from disk. Under the current WAL engine flushIfDirty/
  // scheduleDeferredFlush/cancelDeferredFlush are documented no-ops
  // (src/storage/sqlite.ts) — every commit is already durable at commit
  // time — so this is really re-confirming the durability test above under
  // the exact call sequence createShutdown() (src/index.ts) uses, including
  // a "timer" that (under this engine) never does anything to unwind.
  it('close() persists a write made while a deferred flush is (nominally) pending, without a flushIfDirty() call after close()', async () => {
    const mem = sampleMemory({ id: '660e8400-e29b-41d4-a716-446655440099' });
    store.insertMemory(mem);
    store.scheduleDeferredFlush();
    store.close();
    // Deliberately no flushIfDirty() call here: close() alone must be
    // sufficient for the data to be present on reopen.

    const reopened = new SqliteStore(tempDir);
    await reopened.init();
    const found = reopened.getMemoryById(mem.id);
    expect(found).not.toBeNull();
    expect(found!.content).toBe(mem.content);

    store = reopened;
  });

  // migrate-sqlite-to-native-engine task 4.4: backup/restore round trip.
  describe('exportData / activateDatabaseImage (backup/restore round trip)', () => {
    it('exportData() produces a standalone image openable with no sidecar files', async () => {
      const mem = sampleMemory();
      store.insertMemory(mem);

      const exported = store.exportData();

      const standaloneDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-standalone-'));
      try {
        writeFileSync(join(standaloneDir, 'brain.db'), exported);
        const standaloneStore = new SqliteStore(standaloneDir);
        await standaloneStore.init();
        try {
          const found = standaloneStore.getMemoryById(mem.id);
          expect(found).not.toBeNull();
          expect(found!.content).toBe(mem.content);
        } finally {
          standaloneStore.close();
        }
      } finally {
        rmSync(standaloneDir, { recursive: true, force: true });
      }
    });

    // Task 1.4 (make-backup-restore-transactional): `exportDataToFile`
    // returns a path instead of a whole-database `Buffer`, so a caller
    // (backup creation) can stream it rather than buffering it in memory.
    it('exportDataToFile() writes a standalone export and reports its real size, leaving cleanup to the caller', async () => {
      const mem = {
        ...sampleMemory(),
        retention_tier: 'T2' as const, expires_at: null, decay_eligible: true, review_due: null,
        archived: false, vector_synced: true, pinned: false, origin: null, confidence: 1,
      };
      store.insertMemory(mem);
      store.flush();

      const { path: exportPath, sizeBytes } = store.exportDataToFile();
      try {
        expect(existsSync(exportPath)).toBe(true);
        expect(readFileSync(exportPath).length).toBe(sizeBytes);

        const standaloneDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-standalone-'));
        try {
          const standaloneStore = new SqliteStore(standaloneDir);
          writeFileSync(join(standaloneDir, 'brain.db'), readFileSync(exportPath));
          await standaloneStore.init();
          try {
            expect(standaloneStore.getMemoryById(mem.id)?.content).toBe(mem.content);
          } finally {
            standaloneStore.close();
          }
        } finally {
          rmSync(standaloneDir, { recursive: true, force: true });
        }
      } finally {
        // exportDataToFile() leaves cleanup to the caller (unlike exportData()).
        rmSync(exportPath, { force: true });
      }
    });

    it('activateDatabaseImage() swaps in a replacement image while the store is open (Windows close-before-overwrite)', async () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      expect(store.countMemories()).toBe(1);

      // Build a second, independent image with different content.
      const otherDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-other-'));
      let otherImage: Buffer;
      try {
        const otherStore = new SqliteStore(otherDir);
        await otherStore.init();
        try {
          otherStore.insertMemory({
            ...sampleMemory(), id: '10000000-0000-0000-0000-000000000099', checksum: 'other-image-chk',
          });
          otherImage = otherStore.exportData();
        } finally {
          otherStore.close();
        }
      } finally {
        rmSync(otherDir, { recursive: true, force: true });
      }

      // Activate the second image over the live, still-open `store` connection.
      await store.activateDatabaseImage(otherImage);

      expect(store.getMemoryById(mem.id)).toBeNull();
      expect(store.getMemoryById('10000000-0000-0000-0000-000000000099')).not.toBeNull();
      expect(store.countMemories()).toBe(1);
    });
  });
});

describe('SqliteStore pinned memories (add-inject-pinning)', () => {
  let store: SqliteStore;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-'));
    store = new SqliteStore(tempDir);
    await store.init();
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function baseMemory() {
    return {
      id: '550e8400-e29b-41d4-a716-446655440000',
      namespace: 'global',
      collection: 'general',
      type: 'semantic' as const,
      category: null,
      content: 'test content',
      summary: 'test content',
      tags: [] as string[],
      source: 'cli' as const,
      checksum: 'abc123',
      importance: 0.5,
      access_count: 0,
      last_operation: 'ADD' as const,
      merged_from: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_accessed: new Date().toISOString(),
    };
  }
  const sampleMemory = (overrides: Partial<ReturnType<typeof baseMemory>> = {}) => ({ ...baseMemory(), ...overrides });

  it('defaults pinned to false when omitted on insert', () => {
    store.insertMemory(sampleMemory());
    expect(store.getMemoryById('550e8400-e29b-41d4-a716-446655440000')!.pinned).toBe(false);
  });

  it('persists an explicit pinned: true on insert', () => {
    store.insertMemory({ ...sampleMemory(), pinned: true });
    expect(store.getMemoryById('550e8400-e29b-41d4-a716-446655440000')!.pinned).toBe(true);
  });

  it('updateMemory sets and clears pinned via the boolean-coercion branch', () => {
    store.insertMemory(sampleMemory());
    store.updateMemory('550e8400-e29b-41d4-a716-446655440000', { pinned: true });
    expect(store.getMemoryById('550e8400-e29b-41d4-a716-446655440000')!.pinned).toBe(true);
    store.updateMemory('550e8400-e29b-41d4-a716-446655440000', { pinned: false });
    expect(store.getMemoryById('550e8400-e29b-41d4-a716-446655440000')!.pinned).toBe(false);
  });

  it('listPinnedMemories returns only pinned, non-archived memories for the namespace, newest-updated first', () => {
    store.insertMemory(sampleMemory({ id: '00000000-0000-0000-0000-000000000001', checksum: 'a' }));
    store.insertMemory(sampleMemory({ id: '00000000-0000-0000-0000-000000000002', checksum: 'b' }));
    store.insertMemory(sampleMemory({
      id: '00000000-0000-0000-0000-000000000003', checksum: 'c', namespace: 'other',
    }));
    store.updateMemory('00000000-0000-0000-0000-000000000001', { pinned: true, updated_at: '2026-01-01T00:00:00Z' });
    store.updateMemory('00000000-0000-0000-0000-000000000002', { pinned: true, updated_at: '2026-01-02T00:00:00Z' });
    store.updateMemory('00000000-0000-0000-0000-000000000003', { pinned: true });

    const pinned = store.listPinnedMemories('global');
    expect(pinned.map(m => m.id)).toEqual([
      '00000000-0000-0000-0000-000000000002',
      '00000000-0000-0000-0000-000000000001',
    ]);
  });

  it('listPinnedMemories excludes archived memories', () => {
    store.insertMemory(sampleMemory());
    store.updateMemory('550e8400-e29b-41d4-a716-446655440000', { pinned: true, archived: true });
    expect(store.listPinnedMemories('global')).toEqual([]);
  });

  it('countPinnedMemories is scoped per namespace', () => {
    store.insertMemory(sampleMemory({ id: '00000000-0000-0000-0000-000000000001', checksum: 'a' }));
    store.insertMemory(sampleMemory({
      id: '00000000-0000-0000-0000-000000000002', checksum: 'b', namespace: 'other',
    }));
    store.updateMemory('00000000-0000-0000-0000-000000000001', { pinned: true });
    store.updateMemory('00000000-0000-0000-0000-000000000002', { pinned: true });

    expect(store.countPinnedMemories('global')).toBe(1);
    expect(store.countPinnedMemories('other')).toBe(1);
    expect(store.countPinnedMemories('nonexistent')).toBe(0);
  });

  it('upsertMemoryFromPayload restores pinned: true from the payload (repair --mode from-qdrant durability)', () => {
    store.upsertMemoryFromPayload('550e8400-e29b-41d4-a716-446655440099', {
      content: 'restored content',
      summary: 'restored',
      namespace: 'global',
      collection: 'general',
      type: 'semantic',
      pinned: true,
    });
    expect(store.getMemoryById('550e8400-e29b-41d4-a716-446655440099')!.pinned).toBe(true);
  });

  it('upsertMemoryFromPayload defaults pinned to false when absent from the payload', () => {
    store.upsertMemoryFromPayload('550e8400-e29b-41d4-a716-446655440098', {
      content: 'restored content',
      summary: 'restored',
      namespace: 'global',
      collection: 'general',
      type: 'semantic',
    });
    expect(store.getMemoryById('550e8400-e29b-41d4-a716-446655440098')!.pinned).toBe(false);
  });

  // -- trim-sqlite-query-and-health-overhead task 1.2: covering-index plans --

  describe('composite index EXPLAIN QUERY PLAN', () => {
    function plan(sql: string, params: Array<string | number> = []): string {
      const dbInternal = (store as unknown as { db: DatabaseSync }).db;
      const rows = dbInternal.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as unknown as Array<{ detail: string }>;
      return rows.map(row => row.detail).join(' | ');
    }

    it('listMemories uses idx_memories_ns_created with no temp B-tree sort', () => {
      // Exact deployed SQL, INDEXED BY hint included (task 2.4 below adds a
      // sibling idx_memories_archived_created index that the planner would
      // otherwise prefer here — see the "misselection" test further down).
      const detail = plan(
        `SELECT * FROM memories INDEXED BY idx_memories_ns_created WHERE namespace = ? AND archived = 0 ORDER BY created_at DESC, id DESC LIMIT ?`,
        ['global', 10],
      );
      expect(detail).toContain('USING INDEX idx_memories_ns_created');
      expect(detail).not.toContain('USE TEMP B-TREE');
    });

    it('listMemoriesInCollection uses idx_memories_ns_coll_created with no temp B-tree sort', () => {
      const detail = plan(
        `SELECT * FROM memories INDEXED BY idx_memories_ns_coll_created WHERE namespace = ? AND collection = ? AND archived = 0 ORDER BY created_at DESC, id DESC LIMIT ?`,
        ['global', 'general', 10],
      );
      expect(detail).toContain('USING INDEX idx_memories_ns_coll_created');
      expect(detail).not.toContain('USE TEMP B-TREE');
    });

    it('listStaleCandidateIds uses idx_memories_stale_accessed', () => {
      const detail = plan(
        `SELECT id FROM memories WHERE last_accessed < ? AND stale = 0 AND category IS NULL AND archived = 0`,
        ['2026-01-01T00:00:00Z'],
      );
      expect(detail).toContain('USING INDEX idx_memories_stale_accessed');
    });

    it('listMemoriesNeedingVectorSync uses idx_memories_unsynced_created with no temp B-tree sort', () => {
      const detail = plan(
        `SELECT * FROM memories INDEXED BY idx_memories_unsynced_created WHERE archived = 0 AND vector_synced = 0 ORDER BY created_at ASC, id ASC LIMIT ?`,
        [10],
      );
      expect(detail).toContain('USING INDEX idx_memories_unsynced_created');
      expect(detail).not.toContain('USE TEMP B-TREE');
    });

    // -- bound-corpus-scale-workflows task 2.4 --

    it('listExpiringMemories uses idx_memories_archived_expiry with no temp B-tree sort', () => {
      const detail = plan(
        `SELECT * FROM memories WHERE archived = 0 AND expires_at IS NOT NULL AND expires_at >= ? AND expires_at <= ? ORDER BY expires_at ASC LIMIT ?`,
        ['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 10],
      );
      expect(detail).toContain('USING INDEX idx_memories_archived_expiry');
      expect(detail).not.toContain('USE TEMP B-TREE');
    });

    it('listReviewDue uses idx_memories_tier_review_due with no temp B-tree sort', () => {
      const detail = plan(
        `SELECT * FROM memories WHERE archived = 0 AND namespace = ? AND retention_tier = 'T1'
         AND review_due IS NOT NULL AND review_due <= ? AND (review_due > ? OR (review_due = ? AND id > ?))
         ORDER BY review_due ASC, id ASC LIMIT ?`,
        ['global', '2026-06-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'cursor-id', 10],
      );
      expect(detail).toContain('USING INDEX idx_memories_tier_review_due');
      expect(detail).not.toContain('USE TEMP B-TREE');
    });

    it('listPinnedMemories uses idx_memories_pinned_updated with no temp B-tree sort', () => {
      const detail = plan(
        `SELECT * FROM memories WHERE namespace = ? AND archived = 0 AND deletion_pending = 0 AND pinned = 1 ORDER BY updated_at DESC`,
        ['global'],
      );
      expect(detail).toContain('USING INDEX idx_memories_pinned_updated');
      expect(detail).not.toContain('USE TEMP B-TREE');
    });

    it('listMemoriesWithStaleEmbeddingStamp uses idx_memories_archived_created with no temp B-tree sort', () => {
      // `embedding_model != ?` is never seekable by any index, but the
      // archived = 0 equality and the ORDER BY created_at ASC, id ASC both
      // are — idx_memories_archived_created covers both, so embedding_model
      // is filtered post-hoc per row with no separate sort step.
      const detail = plan(
        `SELECT * FROM memories INDEXED BY idx_memories_archived_created
         WHERE archived = 0 AND (embedding_model != ?1 OR (embedding_model IS NULL AND ?2))
         ORDER BY created_at ASC, id ASC LIMIT ?3`,
        ['openai/text-embedding-3-small@1536', 0, 10],
      );
      expect(detail).toContain('USING INDEX idx_memories_archived_created');
      expect(detail).not.toContain('USE TEMP B-TREE');
    });

    // Proof that the INDEXED BY hints on listMemories/listMemoriesInCollection/
    // listMemoriesNeedingVectorSync above are load-bearing, not decorative:
    // with idx_memories_archived_created present but the hint removed, the
    // planner (no ANALYZE stats — this codebase never runs it) prefers the
    // new single-column archived=0 index over each query's own narrower,
    // hotter-path index, turning a namespace/vector_synced seek into a
    // corpus-wide archived=0 scan filtered post-hoc. Reproduces even against
    // an empty table (this is a structural cost-model tie the planner breaks
    // in the new index's favor, not something that only appears at row-count
    // scale) — verified separately against a throwaway 20k-row/5-namespace
    // script before writing this assertion, per this suite's existing
    // convention for EXPLAIN QUERY PLAN coverage.
    it('without the INDEXED BY hint, idx_memories_archived_created would wrongly win over idx_memories_ns_created and idx_memories_unsynced_created', () => {
      const listMemoriesDetail = plan(
        `SELECT * FROM memories WHERE namespace = ? AND archived = 0 ORDER BY created_at DESC, id DESC LIMIT ?`,
        ['global', 10],
      );
      expect(listMemoriesDetail).toContain('USING INDEX idx_memories_archived_created');
      expect(listMemoriesDetail).not.toContain('idx_memories_ns_created');

      const unsyncedDetail = plan(
        `SELECT * FROM memories WHERE archived = 0 AND vector_synced = 0 ORDER BY created_at ASC, id ASC LIMIT ?`,
        [10],
      );
      expect(unsyncedDetail).toContain('USING INDEX idx_memories_archived_created');
      expect(unsyncedDetail).not.toContain('idx_memories_unsynced_created');

      // listMemoriesInCollection is unaffected either way: its own index
      // matches two equality columns (namespace, collection) versus the new
      // index's one (archived), so it always wins on structural cost alone —
      // the INDEXED BY hint there guards against a future planner/index
      // change rather than a demonstrated regression today.
      const collectionDetail = plan(
        `SELECT * FROM memories WHERE namespace = ? AND collection = ? AND archived = 0 ORDER BY created_at DESC, id DESC LIMIT ?`,
        ['global', 'general', 10],
      );
      expect(collectionDetail).toContain('USING INDEX idx_memories_ns_coll_created');
    });
  });

  // -- bound-corpus-scale-workflows task 2.3: FTS5 maintenance seeks by rowid --

  describe('memories_fts rowid-seek maintenance', () => {
    it('a single-memory delete issues a rowid-keyed FTS delete (an O(1) seek, not an unindexed-column scan)', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);

      const dbInternal = (store as unknown as { db: DatabaseSync }).db;
      const originalPrepare = dbInternal.prepare.bind(dbInternal);
      const seen: string[] = [];
      dbInternal.prepare = ((sql: string) => {
        if (sql.includes('memories_fts')) seen.push(sql);
        return originalPrepare(sql);
      }) as typeof dbInternal.prepare;

      try {
        expect(store.deleteMemory(mem.id)).toBe(true);
      } finally {
        dbInternal.prepare = originalPrepare;
      }

      expect(seen.some(sql => /DELETE FROM memories_fts WHERE rowid = \?/.test(sql))).toBe(true);
      // Word-boundary match: "rowid = ?" itself contains the substring
      // "id =", so a plain .includes('id =') would false-positive here.
      expect(seen.some(sql => /\bid\s*=/.test(sql))).toBe(false);

      // The deleted memory is really gone from the FTS index, not just from `memories`.
      expect(store.fullTextSearch('global', mem.content.split(' ')[0]!, 10).some(r => r.id === mem.id)).toBe(false);
    });

    it('a content-changing update issues a rowid-keyed FTS delete+reinsert', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);

      const dbInternal = (store as unknown as { db: DatabaseSync }).db;
      const originalPrepare = dbInternal.prepare.bind(dbInternal);
      const seen: string[] = [];
      dbInternal.prepare = ((sql: string) => {
        if (sql.includes('memories_fts')) seen.push(sql);
        return originalPrepare(sql);
      }) as typeof dbInternal.prepare;

      try {
        store.updateMemory(mem.id, { content: 'updated searchable content about kayaking' });
      } finally {
        dbInternal.prepare = originalPrepare;
      }

      expect(seen.some(sql => /DELETE FROM memories_fts WHERE rowid = \?/.test(sql))).toBe(true);
      expect(seen.some(sql => /INSERT INTO memories_fts \(rowid,/.test(sql))).toBe(true);
      expect(store.fullTextSearch('global', 'kayaking', 10).some(r => r.id === mem.id)).toBe(true);
    });

    it('a rowid-keyed delete against memories_fts is a seek, not a full shadow-table scan (EXPLAIN QUERY PLAN)', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      const dbInternal = (store as unknown as { db: DatabaseSync }).db;
      const rows = dbInternal.prepare(`EXPLAIN QUERY PLAN DELETE FROM memories_fts WHERE rowid = ?`)
        .all(1) as unknown as Array<{ detail: string }>;
      const detail = rows.map(r => r.detail).join(' | ');
      // FTS5's own EXPLAIN QUERY PLAN detail marks a satisfied equality
      // constraint with a trailing "=" ("INDEX 0:="); an unconstrained scan
      // (what the removed `id UNINDEXED` column forced) reports "INDEX 0:"
      // with no trailing "=" — verified directly against a scratch FTS5
      // table before writing this assertion.
      expect(detail).toContain('VIRTUAL TABLE INDEX 0:=');
    });
  });

  // -- task 1.3: migration from the old single-column-prefix indexes --

  it('migrates an existing database from idx_memories_namespace/collection to the new composite indexes on init()', async () => {
    const migDir = mkdtempSync(join(tmpdir(), 'bhgbrain-migration-test-'));
    try {
      const legacyDb = new DatabaseSync(join(migDir, 'brain.db'));
      legacyDb.exec(`
        CREATE TABLE memories (
          id TEXT PRIMARY KEY,
          namespace TEXT NOT NULL DEFAULT 'global',
          collection TEXT NOT NULL DEFAULT 'general',
          type TEXT NOT NULL CHECK(type IN ('episodic','semantic','procedural')),
          category TEXT,
          content TEXT NOT NULL,
          summary TEXT NOT NULL,
          tags TEXT NOT NULL DEFAULT '[]',
          source TEXT NOT NULL DEFAULT 'cli',
          checksum TEXT NOT NULL,
          importance REAL NOT NULL DEFAULT 0.5,
          access_count INTEGER NOT NULL DEFAULT 0,
          last_operation TEXT NOT NULL DEFAULT 'ADD',
          merged_from TEXT,
          stale INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_accessed TEXT NOT NULL
        );
        CREATE INDEX idx_memories_namespace ON memories(namespace);
        CREATE INDEX idx_memories_collection ON memories(namespace, collection);
      `);
      legacyDb.close();

      const migStore = new SqliteStore(migDir);
      await migStore.init();
      try {
        const dbInternal = (migStore as unknown as { db: DatabaseSync }).db;
        const indexNames = (dbInternal.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as unknown as Array<{ name: string }>)
          .map(row => row.name);
        expect(indexNames).not.toContain('idx_memories_namespace');
        expect(indexNames).not.toContain('idx_memories_collection');
        expect(indexNames).toContain('idx_memories_ns_created');
        expect(indexNames).toContain('idx_memories_ns_coll_created');
        expect(indexNames).toContain('idx_memories_stale_accessed');
        expect(indexNames).toContain('idx_memories_unsynced_created');
        // bound-corpus-scale-workflows task 2.4
        expect(indexNames).toContain('idx_memories_tier_review_due');
        expect(indexNames).toContain('idx_memories_pinned_updated');
        expect(indexNames).toContain('idx_memories_archived_expiry');
        expect(indexNames).toContain('idx_memories_archived_created');
      } finally {
        migStore.close();
      }
    } finally {
      rmSync(migDir, { recursive: true, force: true });
    }
  });

  // bound-corpus-scale-workflows task 2.4: an existing database carrying the
  // superseded two-column idx_memories_review_due/idx_memories_pinned
  // indexes must have them dropped and replaced by the new
  // ORDER-BY-covering ones on the next init(), not left alongside them.
  it('drops the superseded idx_memories_review_due/idx_memories_pinned indexes and replaces them on init()', async () => {
    const migDir = mkdtempSync(join(tmpdir(), 'bhgbrain-index-migration-test-'));
    try {
      const legacyDb = new DatabaseSync(join(migDir, 'brain.db'));
      legacyDb.exec(`
        CREATE TABLE memories (
          id TEXT PRIMARY KEY,
          namespace TEXT NOT NULL DEFAULT 'global',
          collection TEXT NOT NULL DEFAULT 'general',
          type TEXT NOT NULL CHECK(type IN ('episodic','semantic','procedural')),
          category TEXT,
          content TEXT NOT NULL,
          summary TEXT NOT NULL,
          tags TEXT NOT NULL DEFAULT '[]',
          source TEXT NOT NULL DEFAULT 'cli',
          checksum TEXT NOT NULL,
          importance REAL NOT NULL DEFAULT 0.5,
          retention_tier TEXT NOT NULL DEFAULT 'T2',
          review_due TEXT,
          pinned INTEGER NOT NULL DEFAULT 0,
          access_count INTEGER NOT NULL DEFAULT 0,
          last_operation TEXT NOT NULL DEFAULT 'ADD',
          merged_from TEXT,
          stale INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_accessed TEXT NOT NULL
        );
        CREATE INDEX idx_memories_review_due ON memories(retention_tier, review_due);
        CREATE INDEX idx_memories_pinned ON memories(namespace, pinned);
      `);
      legacyDb.close();

      const migStore = new SqliteStore(migDir);
      await migStore.init();
      try {
        const dbInternal = (migStore as unknown as { db: DatabaseSync }).db;
        const indexNames = (dbInternal.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as unknown as Array<{ name: string }>)
          .map(row => row.name);
        expect(indexNames).not.toContain('idx_memories_review_due');
        expect(indexNames).not.toContain('idx_memories_pinned');
        expect(indexNames).toContain('idx_memories_tier_review_due');
        expect(indexNames).toContain('idx_memories_pinned_updated');
      } finally {
        migStore.close();
      }
    } finally {
      rmSync(migDir, { recursive: true, force: true });
    }
  });

  // -- task 2: batched deletes and hydration transactions --

  describe('deleteMemoriesByIds', () => {
    it('removes rows from memories and memories_fts and returns the exact count', () => {
      const mem1 = sampleMemory();
      const mem2 = { ...sampleMemory(), id: '00000000-0000-0000-0000-000000000002', checksum: 'b' };
      store.insertMemory(mem1);
      store.insertMemory(mem2);

      const deleted = store.deleteMemoriesByIds([mem1.id, mem2.id]);

      expect(deleted).toBe(2);
      expect(store.getMemoryById(mem1.id)).toBeNull();
      expect(store.getMemoryById(mem2.id)).toBeNull();
      expect(store.fullTextSearch('global', mem1.content.split(' ')[0]!, 10)).toEqual([]);
    });

    it('counts missing ids as zero without throwing', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      const deleted = store.deleteMemoriesByIds([mem.id, 'does-not-exist']);
      expect(deleted).toBe(1);
    });

    it('returns 0 for an empty id list', () => {
      expect(store.deleteMemoriesByIds([])).toBe(0);
    });

    it('chunks corpus-sized ID state updates below SQLite parameter limits', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      const ids = Array.from({ length: 32_767 }, (_, index) => `bulk-${index}`);
      ids[32_766] = mem.id;

      expect(() => store.markVectorsSyncBatch(ids, false)).not.toThrow();
      expect(store.getMemoryById(mem.id)!.vector_synced).toBe(false);
      expect(store.getMemoriesByIds(ids)).toEqual([expect.objectContaining({ id: mem.id })]);
    });
  });

  describe('listMemoryIds', () => {
    it('returns every memory id, including archived rows', () => {
      const mem1 = sampleMemory();
      const mem2 = { ...sampleMemory(), id: '00000000-0000-0000-0000-000000000002', checksum: 'b' };
      store.insertMemory(mem1);
      store.insertMemory(mem2);
      store.updateMemory(mem2.id, { archived: true });

      const ids = store.listMemoryIds();
      expect(ids.has(mem1.id)).toBe(true);
      expect(ids.has(mem2.id)).toBe(true);
      expect(ids.size).toBe(2);
    });
  });

  describe('hydrateBatch', () => {
    it('inserts every non-existing point, mutating existingIds, and returns the hydrated count', () => {
      const existingIds = new Set<string>();
      const { hydrated, failures } = store.hydrateBatch(
        [
          { id: 'h1', payload: { content: 'c1', summary: 's1' } },
          { id: 'h2', payload: { content: 'c2', summary: 's2' } },
        ],
        existingIds,
      );

      expect(hydrated).toBe(2);
      expect(failures).toEqual([]);
      expect(existingIds.has('h1')).toBe(true);
      expect(existingIds.has('h2')).toBe(true);
      expect(store.getMemoryById('h1')).not.toBeNull();
      expect(store.getMemoryById('h2')).not.toBeNull();
    });

    it('skips ids already present in existingIds without touching the store', () => {
      const existingIds = new Set<string>(['already-there']);
      const { hydrated } = store.hydrateBatch(
        [{ id: 'already-there', payload: { content: 'should not be written' } }],
        existingIds,
      );
      expect(hydrated).toBe(0);
      expect(store.getMemoryById('already-there')).toBeNull();
    });

    it('a mid-batch constraint violation rolls back only that point, leaving every other point in the batch committed', () => {
      const existingIds = new Set<string>();
      // 'bad' is pre-seeded directly (bypassing existingIds) so hydrateBatch's own
      // INSERT hits a real PRIMARY KEY violation instead of a simulated one.
      store.insertMemory({ ...sampleMemory(), id: 'bad', checksum: 'seed' });

      const { hydrated, failures } = store.hydrateBatch(
        [
          { id: 'ok1', payload: { content: 'c1' } },
          { id: 'bad', payload: { content: 'conflicting' } },
          { id: 'ok2', payload: { content: 'c2' } },
        ],
        existingIds,
      );

      expect(hydrated).toBe(2);
      expect(failures).toHaveLength(1);
      expect(failures[0]!.id).toBe('bad');
      expect(store.getMemoryById('ok1')).not.toBeNull();
      expect(store.getMemoryById('ok2')).not.toBeNull();
      // The pre-seeded row survives untouched — the failed insert rolled back
      // to its savepoint rather than corrupting the row or aborting the batch.
      expect(store.getMemoryById('bad')!.checksum).toBe('seed');
    });

    it('leaves the outer transaction committable after a savepoint rollback (sql engine sanity)', () => {
      const existingIds = new Set<string>();
      store.insertMemory({ ...sampleMemory(), id: 'conflict-seed', checksum: 'seed' });
      store.hydrateBatch(
        [{ id: 'conflict-seed', payload: { content: 'x' } }],
        new Set<string>(), // deliberately NOT pre-populated, so this hits the real constraint
      );
      // A further, unrelated call after the failed batch must still work —
      // proof the failed SAVEPOINT didn't leave the connection/transaction wedged.
      const { hydrated } = store.hydrateBatch([{ id: 'after', payload: { content: 'y' } }], existingIds);
      expect(hydrated).toBe(1);
      expect(store.getMemoryById('after')).not.toBeNull();
    });

    it('returns immediately for an empty points array', () => {
      const result = store.hydrateBatch([], new Set());
      expect(result).toEqual({ hydrated: 0, failures: [] });
    });
  });

  // -- task 3: prepared-statement cache --

  describe('prepared-statement cache', () => {
    it('reuses one compiled statement across repeated getMemoryById calls', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);

      const dbInternal = (store as unknown as { db: DatabaseSync }).db;
      const prepareSpy = vi.spyOn(dbInternal, 'prepare');

      store.getMemoryById(mem.id);
      store.getMemoryById(mem.id);
      store.getMemoryById(mem.id);

      const getMemoryByIdSql = 'SELECT * FROM memories WHERE id = ? AND archived = 0 AND deletion_pending = 0';
      const prepareCallsForThisSql = prepareSpy.mock.calls.filter(call => call[0] === getMemoryByIdSql);
      expect(prepareCallsForThisSql).toHaveLength(1);
      prepareSpy.mockRestore();
    });

    it('reuses one compiled statement across repeated getCollection calls (harden-dual-store-mutations task 1.4)', () => {
      store.createCollection('global', 'general', 'test-model', 3);

      const dbInternal = (store as unknown as { db: DatabaseSync }).db;
      const prepareSpy = vi.spyOn(dbInternal, 'prepare');

      store.getCollection('global', 'general');
      store.getCollection('global', 'general');
      store.getCollection('global', 'general');

      const getCollectionSql = 'SELECT * FROM collections WHERE namespace = ? AND name = ?';
      const prepareCallsForThisSql = prepareSpy.mock.calls.filter(call => call[0] === getCollectionSql);
      expect(prepareCallsForThisSql).toHaveLength(1);
      prepareSpy.mockRestore();
    });

    it('cached and uncached paths return identical results', () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      const first = store.getMemoryById(mem.id);
      const second = store.getMemoryById(mem.id);
      expect(second).toEqual(first);
      expect(store.countMemories()).toBe(1);
      expect(store.countMemories('global')).toBe(1);
    });

    it('a reloadFromDisk() followed by a cached query neither crashes nor returns stale data', async () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      store.getMemoryById(mem.id); // populate the cache pre-reload
      store.flush();

      await store.reloadFromDisk();

      // Post-reload cached call must use a statement bound to the NEW handle,
      // not a stale one from the closed pre-reload handle.
      expect(store.getMemoryById(mem.id)).not.toBeNull();
      store.insertMemory({ ...sampleMemory(), id: '00000000-0000-0000-0000-000000000099', checksum: 'post-reload' });
      expect(store.countMemories()).toBe(2);
    });
  });

  // -- task 4: history-table pruning --

  describe('pruneAuditLog', () => {
    it('keeps the newest maxEntries rows and deletes the rest', () => {
      for (let i = 1; i <= 5; i++) {
        store.insertAudit({
          id: `audit-${i}`,
          timestamp: `2026-01-0${i}T00:00:00Z`,
          namespace: 'global',
          operation: 'ADD',
          memory_id: `mem-${i}`,
          client_id: 'test',
        });
      }
      const pruned = store.pruneAuditLog(3);
      expect(pruned).toBe(2);
      const remaining = store.listAudit(10);
      expect(remaining.map(e => e.id).sort()).toEqual(['audit-3', 'audit-4', 'audit-5'].sort());
    });

    it('is a no-op when under the cap', () => {
      store.insertAudit({
        id: 'audit-1', timestamp: new Date().toISOString(), namespace: 'global',
        operation: 'ADD', memory_id: 'mem-1', client_id: 'test',
      });
      expect(store.pruneAuditLog(50)).toBe(0);
      expect(store.listAudit(10)).toHaveLength(1);
    });
  });

  describe('pruneRevisions', () => {
    it('keeps the highest-numbered revisions per memory and deletes the rest', () => {
      for (let r = 1; r <= 5; r++) {
        store.insertRevision('mem-a', r, `content v${r}`, new Date().toISOString());
      }
      store.insertRevision('mem-b', 1, 'other content', new Date().toISOString());

      const pruned = store.pruneRevisions(2);

      expect(pruned).toBe(3);
      const remainingA = store.listRevisions('mem-a').map(r => r.revision).sort((a, b) => a - b);
      expect(remainingA).toEqual([4, 5]);
      expect(store.listRevisions('mem-b')).toHaveLength(1);
    });

    it('allocates the next revision from the persisted maximum after pruning', () => {
      for (let r = 1; r <= 5; r++) {
        store.insertRevision('mem-a', r, `content v${r}`, new Date().toISOString());
      }
      store.pruneRevisions(2);

      const next = store.insertNextRevision('mem-a', 'content v6', new Date().toISOString());

      expect(next).toBe(6);
      expect(store.listRevisions('mem-a').map(row => row.revision).sort((a, b) => a - b)).toEqual([4, 5, 6]);
    });
  });

});

// Task 2.1/2.2/2.3 (make-backup-restore-transactional): activateDatabaseImage
// validates a candidate image in a scratch copy before ever touching the
// live database and rolls back to a preserved pre-restore image on any later
// failure, and ordinary mutations are rejected while another process holds
// the cross-process restore lock.
describe('SqliteStore restore activation (make-backup-restore-transactional)', () => {
  let store: SqliteStore;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-'));
    store = new SqliteStore(tempDir);
    await store.init();
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const sampleMemory = () => ({
    id: '550e8400-e29b-41d4-a716-446655440000',
    namespace: 'global',
    collection: 'general',
    type: 'semantic' as const,
    category: null,
    content: 'test content',
    summary: 'test content',
    tags: [] as string[],
    source: 'cli' as const,
    checksum: 'abc123',
    importance: 0.5,
    access_count: 0,
    last_operation: 'ADD' as const,
    merged_from: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    last_accessed: new Date().toISOString(),
    retention_tier: 'T2' as const,
    expires_at: null,
    decay_eligible: true,
    review_due: null,
    archived: false,
    vector_synced: true,
    pinned: false,
    origin: null,
    confidence: 1,
  });

  describe('activateDatabaseImage', () => {
    async function buildCandidate(memories: ReturnType<typeof sampleMemory>[]): Promise<Buffer> {
      const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-test-candidate-'));
      const candidate = new SqliteStore(dir);
      await candidate.init();
      for (const mem of memories) candidate.insertMemory(mem);
      candidate.flush();
      const bytes = readFileSync(candidate.getDatabasePath());
      candidate.close();
      rmSync(dir, { recursive: true, force: true });
      return bytes;
    }

    it('activates a valid candidate image, replacing the live database', async () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      store.flush();

      const candidateMem = { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440077', checksum: 'candidate-chk' };
      const candidateBytes = await buildCandidate([candidateMem]);

      await store.activateDatabaseImage(candidateBytes, { expectedMemoryCount: 1 });

      expect(store.getMemoryById(mem.id)).toBeNull();
      expect(store.getMemoryById(candidateMem.id)).not.toBeNull();
    });

    it('rejects a candidate that is not a valid SQLite file, leaving the live store untouched', async () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      store.flush();

      await expect(store.activateDatabaseImage(Buffer.from('not a sqlite file at all')))
        .rejects.toThrow(/not a valid SQLite file|failed integrity check/);

      expect(store.getMemoryById(mem.id)).not.toBeNull();
      expect(store.countMemories()).toBe(1);
    });

    it('rejects a candidate whose record count does not match expectedMemoryCount, leaving the live store untouched', async () => {
      const mem = sampleMemory();
      store.insertMemory(mem);
      store.flush();

      const candidateBytes = await buildCandidate([
        { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440088', checksum: 'x' },
      ]);

      await expect(store.activateDatabaseImage(candidateBytes, { expectedMemoryCount: 5 }))
        .rejects.toThrow(/record count mismatch/);

      expect(store.getMemoryById(mem.id)).not.toBeNull();
      expect(store.countMemories()).toBe(1);
    });

    it('leaves no stray scratch or pre-restore files behind after a successful activation', async () => {
      store.insertMemory(sampleMemory());
      store.flush();
      const candidateBytes = await buildCandidate([
        { ...sampleMemory(), id: '550e8400-e29b-41d4-a716-446655440066', checksum: 'z' },
      ]);

      await store.activateDatabaseImage(candidateBytes, { expectedMemoryCount: 1 });

      const leftovers = readdirSync(tempDir).filter(
        name => name.includes('.restore-scratch-') || name.includes('.pre-restore-'),
      );
      expect(leftovers).toEqual([]);
    });

    it('leaves no stray scratch files behind after a rejected candidate', async () => {
      store.insertMemory(sampleMemory());
      store.flush();

      await expect(store.activateDatabaseImage(Buffer.from('garbage'))).rejects.toThrow();

      const leftovers = readdirSync(tempDir).filter(
        name => name.includes('.restore-scratch-') || name.includes('.pre-restore-'),
      );
      expect(leftovers).toEqual([]);
    });
  });

  // Task 2.2: another process's restore (recognized by the presence of the
  // cross-process restore lock file `BackupService` maintains — this store
  // has no lifecycle op of its own, so the in-process guard alone would miss
  // it) must block ordinary mutations rather than let them race the swap.
  describe('cross-process restore lock guard', () => {
    const restoreLockPath = () => join(tempDir, '.restore.lock');

    it('rejects an ordinary mutation while another process holds the restore lock, and allows it again once released', () => {
      writeFileSync(restoreLockPath(), '');
      try {
        expect(() => store.setCategory('Blocked', 'custom', 'nope')).toThrow(/restore/);
        expect(() => store.pruneAuditLog(100)).toThrow(/restore/);
      } finally {
        rmSync(restoreLockPath(), { force: true });
      }

      // Lock released: ordinary mutations succeed again.
      expect(() => store.setCategory('Allowed', 'custom', 'ok')).not.toThrow();
    });

    it('does not block a restore this same process is running, only writers unaware of it', () => {
      writeFileSync(restoreLockPath(), '');
      try {
        const lifecycleToken = store.beginLifecycleOperation('restore');
        // The restoring process's own token-authorized call is unaffected by
        // the lock file it created for itself.
        expect(() => store.pruneAuditLog(100, lifecycleToken)).not.toThrow();
        store.endLifecycleOperation(lifecycleToken, 'restore');
      } finally {
        rmSync(restoreLockPath(), { force: true });
      }
    });
  });
});
