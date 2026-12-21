import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../config/index.js';
import { SqliteStore } from './sqlite.js';
import { QdrantStore } from './qdrant.js';
import { StorageManager } from './index.js';
import { SearchService } from '../search/index.js';
import { MemoryLifecycleService } from '../domain/lifecycle.js';
import type { EmbeddingProvider } from '../embedding/index.js';
import type { MetricsCollector } from '../health/metrics.js';
import type { MemoryRecord } from '../domain/types.js';

// refresh-vector-payload-after-reads: a real SqliteStore, QdrantStore,
// StorageManager and SearchService over an in-memory stand-in for the Qdrant
// server that applies the one filter this is about, the payload's own
// `expires_at`. Mocking any of the four would hide the defect, which was that
// each of them was right on its own terms.

type Point = { id: string; vector: number[]; payload: Record<string, unknown> };
type Range = { gte?: number };
type Condition = {
  key?: string; range?: Range; match?: { value?: unknown };
  is_empty?: { key: string }; should?: Condition[];
};

class FakeQdrant {
  readonly collections = new Map<string, Map<string, Point>>();
  /** Runs after a payload write arrived, before the caller hears of it. */
  afterPayloadWrite: (() => void) | null = null;
  down = false;
  payloadWrites = 0;

  point(id: string): Point | undefined {
    return [...this.collections.values()].map(c => c.get(id)).find(Boolean);
  }

  private open(name: string): Map<string, Point> {
    if (this.down) throw new Error('connection refused');
    const found = this.collections.get(name);
    if (!found) throw Object.assign(new Error('Not found'), { status: 404 });
    return found;
  }

  private matches(payload: Record<string, unknown>, condition: Condition): boolean {
    if (condition.should) return condition.should.some(c => this.matches(payload, c));
    if (condition.is_empty) return payload[condition.is_empty.key] == null;
    const value = payload[condition.key!];
    if (condition.range) return typeof value === 'number' && value >= (condition.range.gte ?? -Infinity);
    return value === condition.match?.value;
  }

  getCollections = async () => ({ collections: [...this.collections.keys()].map(name => ({ name })) });
  getCollection = async (name: string) => {
    this.open(name);
    return { points_count: 0, payload_schema: {}, config: { params: { vectors: { size: 3, distance: 'Cosine' } } } };
  };
  createCollection = async (name: string) => { this.collections.set(name, new Map()); return true; };
  createPayloadIndex = async () => ({});
  upsert = async (name: string, { points }: { points: Point[] }) => {
    for (const p of points) this.open(name).set(p.id, structuredClone(p));
  };
  query = async (name: string, { filter }: { filter?: { must: Condition[] } }) => ({
    points: [...this.open(name).values()]
      .filter(p => (filter?.must ?? []).every(c => this.matches(p.payload, c)))
      .map(p => ({ id: p.id, score: 0.9, payload: structuredClone(p.payload) })),
  });
  retrieve = async (name: string, { ids, with_payload }: { ids: string[]; with_payload: string[] }) =>
    ids.flatMap(id => {
      const p = this.open(name).get(id);
      return p ? [{ id, payload: Object.fromEntries(with_payload.flatMap(k => (k in p.payload ? [[k, p.payload[k]]] : []))) }] : [];
    });
  batchUpdate = async (
    name: string,
    { operations }: { operations: Array<{ set_payload: { payload: Record<string, unknown>; points: string[] } }> },
  ) => {
    const points = this.open(name);
    for (const { set_payload } of operations) {
      for (const id of set_payload.points) Object.assign(points.get(id)?.payload ?? {}, set_payload.payload);
    }
    ++this.payloadWrites;
    this.afterPayloadWrite?.();
  };
}

const DAY = 86_400_000;
const START = Date.parse('2026-01-01T00:00:00.000Z');

describe('vector payloads follow reads (refresh-vector-payload-after-reads)', () => {
  let dir: string;
  let sqlite: SqliteStore;
  let client: FakeQdrant;
  let storage: StorageManager;
  let search: SearchService;
  let lifecycle: MemoryLifecycleService;
  let ids: number;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    dir = mkdtempSync(join(tmpdir(), 'bhgbrain-payload-refresh-'));
    const config = loadConfig(join(dir, 'nonexistent-config.json'));
    config.data_dir = dir;
    config.embedding.dimensions = 3;
    const embedding = {
      provider: 'openai', model: 'test', dimensions: 3, identity: 'openai/test@3',
      embed: vi.fn(async () => [1, 0, 0]),
      embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [1, 0, 0])),
      healthCheck: vi.fn(async () => true),
    } as unknown as EmbeddingProvider;
    sqlite = new SqliteStore(dir);
    await sqlite.init();
    const qdrant = new QdrantStore(config);
    client = new FakeQdrant();
    Object.assign(qdrant as unknown as Record<string, unknown>, { client, healthClient: client });
    storage = new StorageManager(sqlite, qdrant, embedding, undefined, config);
    const metrics = { incCounter: vi.fn(), recordHistogram: vi.fn(), setGauge: vi.fn() } as unknown as MetricsCollector;
    search = new SearchService(config, storage, embedding, metrics, { warn: vi.fn() });
    lifecycle = new MemoryLifecycleService(config);
    ids = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const onDay = (day: number): void => { vi.setSystemTime(START + day * DAY); };

  async function remember(overrides: Partial<MemoryRecord> = {}): Promise<string> {
    const now = new Date();
    const id = `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
    const tier = overrides.retention_tier ?? 'T2';
    await storage.writeMemory({
      id, namespace: 'global', collection: 'general', type: 'semantic', category: null,
      content: `memory ${ids}`, summary: `memory ${ids}`, tags: ['before'], source: 'cli', checksum: `sum-${ids}`,
      importance: 0.5, retention_tier: tier, expires_at: lifecycle.computeExpiry(tier, now),
      decay_eligible: true, review_due: null, access_count: 0, last_operation: 'ADD', merged_from: null,
      derived_from: null, archived: false, vector_synced: true, pinned: false, device_id: null,
      embedding_model: null, origin: null, confidence: 1,
      created_at: now.toISOString(), updated_at: now.toISOString(), last_accessed: now.toISOString(),
      ...overrides,
    }, [1, 0, 0]);
    return id;
  }

  const recall = async (): Promise<string[]> =>
    (await search.search('memory', 'global', 'general', 'semantic', 10)).map(r => r.id);

  const indexExpiry = (id: string): number => client.point(id)!.payload['expires_at'] as number;

  it('keeps finding a memory by meaning after its first expiry, if it was read before', async () => {
    const read = await remember();
    onDay(60);
    expect(await recall()).toEqual([read]); // extends its 90 days to day 150
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1, drifted: 0, deferred: 0, failed: 0 });

    onDay(100);
    expect(await recall()).toEqual([read]);
  });

  it('still lets a memory nobody reads expire', async () => {
    await remember();
    await storage.refreshStalePayloads();
    onDay(100);
    expect(await recall()).toEqual([]);
  });

  it('carries a promotion to a longer tier over', async () => {
    const id = await remember({ access_count: 4 });
    await recall();
    expect(sqlite.getMemoryById(id)!.retention_tier).toBe('T1');
    await storage.refreshStalePayloads();
    expect(client.point(id)!.payload['retention_tier']).toBe('T1');
    onDay(300);
    expect(await recall()).toEqual([id]);
  });

  it('does not report vector drift because of a read, before or after the refresh', async () => {
    const id = await remember();
    await recall();
    expect(sqlite.countUnsyncedVectors()).toBe(0);
    expect(sqlite.listStalePayloads(10).map(m => m.id)).toEqual([id]);
    await storage.refreshStalePayloads();
    expect(sqlite.countUnsyncedVectors()).toBe(0);
    expect(sqlite.listStalePayloads(10)).toEqual([]);
  });

  it('makes no embedding, and leaves the vector and what it was made from alone', async () => {
    const id = await remember();
    await recall();
    const before = structuredClone(client.point(id)!);
    const { embed, embedBatch } = storage.embedding as unknown as Record<string, ReturnType<typeof vi.fn>>;
    embed!.mockClear();
    embedBatch!.mockClear();
    onDay(1);
    await recall();
    embed!.mockClear();
    await storage.refreshStalePayloads();

    expect(embed).not.toHaveBeenCalled();
    expect(embedBatch).not.toHaveBeenCalled();
    const after = client.point(id)!;
    expect(after.vector).toEqual(before.vector);
    for (const field of ['content', 'summary', 'checksum', 'embedding_model']) {
      expect(after.payload[field], field).toEqual(before.payload[field]);
    }
    expect(after.payload['expires_at']).toBe(indexExpiry(id));
    expect(indexExpiry(id)).toBe((START + 91 * DAY) / 1000);
  });

  it('keeps the marker of a memory read again while it was being refreshed', async () => {
    const id = await remember();
    await recall();
    client.afterPayloadWrite = () => {
      client.afterPayloadWrite = null;
      onDay(5);
      sqlite.recordAccessBatch([{ id, access_count: 2, last_accessed: new Date().toISOString(), expires_at: lifecycle.computeExpiry('T2', new Date()) }]);
    };
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 0, deferred: 1 });
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1, deferred: 0 });
    expect(indexExpiry(id)).toBe((START + 95 * DAY) / 1000);
  });

  it('cannot undo an edit that lands while it is running', async () => {
    const id = await remember();
    await recall();
    // The edit's vector and payload arrive first, the refresh's older payload after them.
    const retrieve = client.retrieve;
    client.retrieve = async (name, args) => {
      client.retrieve = retrieve;
      const stamps = await retrieve(name, args);
      await storage.updateMemory(id, { content: 'edited', checksum: 'sum-edited', tags: ['after'] }, [0, 1, 0]);
      return stamps;
    };
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 0, deferred: 1, drifted: 0 });
    expect(client.point(id)!.payload).toMatchObject({ content: 'edited', checksum: 'sum-edited' });

    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1, drifted: 0 });
    expect(client.point(id)!.payload).toMatchObject({ content: 'edited', checksum: 'sum-edited', tags: ['after'] });
    expect(client.point(id)!.vector).toEqual([0, 1, 0]);
    expect(sqlite.countUnsyncedVectors()).toBe(0);
  });

  it('hands a memory whose vector is gone, or is of other content, to reconciliation', async () => {
    const gone = await remember();
    const other = await remember();
    const fine = await remember();
    await recall();
    client.collections.values().next().value!.delete(gone);
    client.point(other)!.payload['checksum'] = 'something else';
    onDay(1);

    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1, drifted: 2 });
    expect(sqlite.listMemoriesNeedingVectorSync(10).map(m => m.id).sort()).toEqual([gone, other]);
    expect(sqlite.getMemoryById(fine)!.vector_synced).toBe(true);
    expect(client.point(other)!.payload['access_count']).toBe(0); // untouched
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 0, drifted: 0, deferred: 0 });
  });

  it('gives a new memory time to get its vector before calling that drift', async () => {
    const id = await remember();
    await recall();
    const points = client.collections.values().next().value!;
    const point = points.get(id)!;
    points.delete(id);
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 0, drifted: 0, deferred: 1 });
    points.set(id, point);
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1 });
  });

  it('takes the database\'s word for points from before payloads had a checksum', async () => {
    const id = await remember();
    delete client.point(id)!.payload['checksum'];
    onDay(1);
    await recall();
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1, drifted: 0 });
    expect(sqlite.countUnsyncedVectors()).toBe(0);
  });

  it('keeps every marker while the vector store is down, and catches up after', async () => {
    const id = await remember();
    await recall();
    client.down = true;
    const failed = await storage.refreshStalePayloads();
    expect(failed).toMatchObject({ refreshed: 0, failed: 1, error: expect.stringContaining('connection refused') });
    expect(sqlite.listStalePayloads(10).map(m => m.id)).toEqual([id]);
    expect(sqlite.countUnsyncedVectors()).toBe(0);
    client.down = false;
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1, failed: 0, error: null });
  });

  it('works through more than one page and collection, in one request for each', async () => {
    for (let i = 0; i < 7; i++) await remember({ collection: i % 2 ? 'work' : 'general' });
    await search.search('memory', 'global', undefined, 'semantic', 20);
    expect(await storage.refreshStalePayloads({ batchSize: 5 })).toMatchObject({ refreshed: 7 });
    expect(client.payloadWrites).toBe(4); // two pages of two collections
  });

  it('writes nothing once stopped, or while a restore owns the database', async () => {
    const id = await remember();
    await recall();
    const abort = new AbortController();
    client.afterPayloadWrite = () => abort.abort();
    const mark = vi.spyOn(sqlite, 'markPayloadsRefreshed');
    expect(await storage.refreshStalePayloads({ signal: abort.signal })).toMatchObject({ refreshed: 0 });
    expect(mark).not.toHaveBeenCalled();

    client.afterPayloadWrite = null;
    const token = sqlite.beginLifecycleOperation('restore');
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 0, failed: 0 });
    sqlite.endLifecycleOperation(token);
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1 });
    expect(sqlite.getMemoryById(id)!.vector_synced).toBe(true);
  });

  it('clears the backlog an earlier version left behind, but not real drift', async () => {
    const read = await remember();
    const drifted = await remember();
    await recall();
    client.point(drifted)!.payload['checksum'] = 'something else';
    // As an earlier version leaves it: no such column, and the read flagged as drift.
    sqlite.close();
    const db = new DatabaseSync(join(dir, 'brain.db'));
    db.exec('DROP INDEX idx_memories_payload_stale');
    db.exec('ALTER TABLE memories DROP COLUMN payload_synced');
    db.exec('UPDATE memories SET vector_synced = 0');
    db.close();
    onDay(60);

    await sqlite.init();
    expect(sqlite.countUnsyncedVectors()).toBe(2);
    expect(await storage.refreshStalePayloads()).toMatchObject({ refreshed: 1, drifted: 1 });
    expect(sqlite.listMemoriesNeedingVectorSync(10).map(m => m.id)).toEqual([drifted]);
    expect(sqlite.getMemoryById(read)!.vector_synced).toBe(true);

    // Only on the upgrade itself, not at every start.
    sqlite.close();
    await sqlite.init();
    expect(sqlite.listStalePayloads(10)).toEqual([]);
  });
});
