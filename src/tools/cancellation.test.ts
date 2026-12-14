import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Transport } from '@modelcontextprotocol/server';
import { handleTool, type ToolContext } from './index.js';
import { buildMcpServer } from '../transport/mcp-server.js';
import { ResourceHandler } from '../resources/index.js';
import { StorageManager } from '../storage/index.js';
import { SqliteStore } from '../storage/sqlite.js';
import type { QdrantStore, ScrollPageOptions, ScrollPageResult } from '../storage/qdrant.js';
import type { EmbeddingProvider } from '../embedding/index.js';
import { WritePipeline } from '../pipeline/index.js';
import type { ExtractionProvider } from '../pipeline/extraction.js';
import { SearchService } from '../search/index.js';
import { cosineSimilarity } from '../search/similarity.js';
import { BackupService } from '../backup/index.js';
import type { HealthService } from '../health/index.js';
import type { MetricsCollector } from '../health/metrics.js';
import { loadFileConfig, deriveRuntimeConfig, type BrainConfig } from '../config/index.js';
import type { ErrorEnvelope, RestoreResult, SearchResult } from '../domain/types.js';
import type pino from 'pino';

interface StubPoint {
  namespace: string;
  collection: string;
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

function stubCollectionName(namespace: string, collection: string): string {
  return `bhgbrain_${namespace.replace(/\//g, '_')}__${collection}`;
}

/** In-memory Qdrant double with deterministic page sizing for `repair from-qdrant`. */
class PagedQdrantStub {
  readonly points = new Map<string, StubPoint>();
  pageSize = 100;
  onUpsert?: () => void;

  async upsert(namespace: string, collection: string, id: string, vector: number[], payload: Record<string, unknown>): Promise<void> {
    this.points.set(`${namespace}/${collection}/${id}`, {
      namespace, collection, id, vector, payload: { ...payload, namespace, collection },
    });
    this.onUpsert?.();
  }

  async delete(namespace: string, collection: string, id: string): Promise<void> {
    this.points.delete(`${namespace}/${collection}/${id}`);
  }

  async deleteMany(namespace: string, collection: string, ids: string[]): Promise<void> {
    for (const id of ids) this.points.delete(`${namespace}/${collection}/${id}`);
  }

  async deleteCollection(namespace: string, collection: string): Promise<void> {
    for (const [key, point] of this.points) {
      if (point.namespace === namespace && point.collection === collection) this.points.delete(key);
    }
  }

  async clearManagedCollections(): Promise<number> {
    const count = this.points.size;
    this.points.clear();
    return count;
  }

  async listAllCollections(): Promise<string[]> {
    return [...new Set([...this.points.values()].map(p => stubCollectionName(p.namespace, p.collection)))];
  }

  async *scrollAllPages(collectionName: string, options: ScrollPageOptions = {}): AsyncGenerator<ScrollPageResult> {
    const all = [...this.points.values()]
      .filter(p => stubCollectionName(p.namespace, p.collection) === collectionName)
      .map(p => ({ id: p.id, payload: p.payload }));
    for (let i = 0; i < all.length; i += this.pageSize) {
      const slice = all.slice(i, i + this.pageSize);
      const done = i + this.pageSize >= all.length;
      yield { points: slice, cursor: done ? null : String(i + this.pageSize), done, cancelled: false };
    }
  }

  async search(
    namespace: string,
    collection: string | undefined,
    vector: number[],
    limit: number,
    filters?: { minScore?: number },
  ): Promise<Array<{ id: string; score: number; payload: Record<string, unknown> }>> {
    return [...this.points.values()]
      .filter(p => p.namespace === namespace && (collection === undefined || p.collection === collection))
      .map(p => ({ id: p.id, score: cosineSimilarity(vector, p.vector), payload: p.payload }))
      .filter(r => filters?.minScore === undefined || r.score >= filters.minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async searchSimilar(namespace: string, collection: string, vector: number[], topK: number): Promise<Array<{ id: string; score: number }>> {
    return [...this.points.values()]
      .filter(p => p.namespace === namespace && p.collection === collection)
      .map(p => ({ id: p.id, score: cosineSimilarity(vector, p.vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  async findNeighborsById(
    namespace: string,
    collection: string,
    pointId: string,
    topK: number,
    minScore: number,
  ): Promise<Array<{ id: string; score: number }>> {
    const source = [...this.points.values()].find(p => p.namespace === namespace && p.collection === collection && p.id === pointId);
    if (!source) return [];
    return [...this.points.values()]
      .filter(p => p.namespace === namespace && p.collection === collection && p.id !== pointId)
      .map(p => ({ id: p.id, score: cosineSimilarity(source.vector, p.vector) }))
      .filter(r => r.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

function fakeEmbeddingVector(text: string): number[] {
  const vector = new Array<number>(16).fill(0);
  for (const token of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    let hash = 0;
    for (let i = 0; i < token.length; i++) hash = (hash * 31 + token.charCodeAt(i)) >>> 0;
    vector[hash % 16] += 1;
  }
  return vector.some(v => v > 0) ? vector : [1, ...new Array<number>(15).fill(0)];
}

function createTestLogger(): pino.Logger {
  const logger: Record<string, unknown> = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  logger.child = vi.fn(() => logger);
  return logger as unknown as pino.Logger;
}

interface Harness {
  ctx: ToolContext;
  sqlite: SqliteStore;
  qdrant: PagedQdrantStub;
  logger: pino.Logger;
  dataDir: string;
  config: BrainConfig;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createHarness(overrides: (config: BrainConfig) => BrainConfig = c => c): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'bhgbrain-cancel-'));
  mkdirSync(join(dataDir, 'backups'), { recursive: true });
  const fileConfig = loadFileConfig(join(dataDir, 'config.json'));
  const config = overrides(deriveRuntimeConfig({
    ...fileConfig,
    data_dir: dataDir,
    security: { ...fileConfig.security, expose_admin_tools: true },
    pipeline: { ...fileConfig.pipeline, extraction_min_chars: 5 },
    import: { ...fileConfig.import, embedding_batch_size: 2 },
  }));
  const logger = createTestLogger();
  const metrics = { incCounter: vi.fn(), recordHistogram: vi.fn(), setGauge: vi.fn() } as unknown as MetricsCollector;
  const sqlite = new SqliteStore(dataDir);
  await sqlite.init();
  const qdrant = new PagedQdrantStub();
  const embedding: EmbeddingProvider = {
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 16,
    identity: 'openai/text-embedding-3-small@16',
    embed: vi.fn(async (text: string) => fakeEmbeddingVector(text)),
    embedBatch: vi.fn(async (texts: string[]) => texts.map(fakeEmbeddingVector)),
    healthCheck: vi.fn(async () => true),
  };
  const storage = new StorageManager(sqlite, qdrant as unknown as QdrantStore, embedding, metrics, config);
  const extraction: ExtractionProvider = { extractCandidates: vi.fn(async () => null) };
  const pipeline = new WritePipeline(config, storage, embedding, logger, extraction, metrics);
  const search = new SearchService(config, storage, embedding, metrics, logger);
  const backup = new BackupService(config, storage, logger);
  const ctx: ToolContext = {
    config, storage, embedding, pipeline, search, backup,
    health: {} as HealthService, metrics, logger,
  };
  cleanups.push(async () => {
    sqlite.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { ctx, sqlite, qdrant, logger, dataDir, config };
}

const FIVE_PARAGRAPHS = [
  'Alpha project uses PostgreSQL for relational storage',
  'Beta service uses Redis for ephemeral session caching',
  'Gamma team deploys containers on Azure Kubernetes',
  'Delta pipeline runs nightly vector reconciliation checks',
  'Epsilon client prefers dark mode in the editor',
].join('\n\n');

async function seedRemember(ctx: ToolContext, content: string): Promise<string> {
  const res = await handleTool(ctx, 'remember', { content }, 'seed') as { id: string };
  return res.id;
}

function markAllMemoriesStale(dataDir: string): void {
  const db = new DatabaseSync(join(dataDir, 'brain.db'));
  try {
    db.prepare(`UPDATE memories SET embedding_model = 'openai/old@16'`).run();
  } finally {
    db.close();
  }
}

function cancelledEvents(logger: pino.Logger): Array<Record<string, unknown>> {
  return (logger.info as ReturnType<typeof vi.fn>).mock.calls
    .map(call => call[0] as Record<string, unknown>)
    .filter(entry => entry?.event === 'tool_cancelled');
}

describe('long-running tool cancellation (adopt-mcp-sdk-v2)', () => {
  it('5.2 import stops between batches on abort, keeps committed chunks in both stores, and logs tool_cancelled', async () => {
    const h = await createHarness();
    const controller = new AbortController();
    const realProcess = h.ctx.pipeline.process.bind(h.ctx.pipeline);
    let chunksWritten = 0;
    vi.spyOn(h.ctx.pipeline, 'process').mockImplementation(async (input) => {
      const result = await realProcess(input);
      chunksWritten++;
      if (chunksWritten === 2) controller.abort();
      return result;
    });

    const result = await handleTool(
      h.ctx, 'import', { format: 'freeform', content: FIVE_PARAGRAPHS }, 'c1', undefined, { signal: controller.signal },
    ) as ErrorEnvelope;

    expect(result.error.code).toBe('CONFLICT');
    expect(h.sqlite.countMemories()).toBe(2);
    expect(h.qdrant.points.size).toBe(2);
    const found = await h.ctx.search.search('PostgreSQL', 'profile', undefined, 'semantic', 5);
    expect(found[0]?.content).toContain('PostgreSQL');
    expect(found.some(r => r.content.includes('Epsilon'))).toBe(false);
    expect(cancelledEvents(h.logger)).toEqual([
      expect.objectContaining({ event: 'tool_cancelled', tool: 'import', units_completed: 2 }),
    ]);
  });

  it('5.3 repair from-qdrant stops between pages on abort, keeping the first page\'s rows', async () => {
    const h = await createHarness();
    h.qdrant.pageSize = 2;
    for (let i = 0; i < 5; i++) {
      const id = `00000000-0000-4000-8000-00000000000${i}`;
      await h.qdrant.upsert('global', 'general', id, fakeEmbeddingVector(`point ${i}`), {
        content: `Recovered point number ${i}`,
        summary: `Recovered point ${i}`,
        type: 'semantic',
        tags: [],
        importance: 0.5,
        source: 'api',
        retention_tier: 'T2',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    }
    const controller = new AbortController();
    const realHydrate = h.sqlite.hydrateBatch.bind(h.sqlite);
    vi.spyOn(h.sqlite, 'hydrateBatch').mockImplementation((points, existingIds) => {
      const res = realHydrate(points, existingIds);
      controller.abort();
      return res;
    });

    const result = await handleTool(
      h.ctx, 'repair', { mode: 'from-qdrant' }, 'c1', undefined, { signal: controller.signal },
    ) as ErrorEnvelope;

    expect(result.error.code).toBe('CONFLICT');
    expect(h.sqlite.countMemories()).toBe(2);
    expect(cancelledEvents(h.logger)).toEqual([
      expect.objectContaining({ event: 'tool_cancelled', tool: 'repair', units_completed: 2 }),
    ]);
  });

  it('5.4 repair re-embed stops between batches on abort, and a later run completes the rest', async () => {
    const h = await createHarness();
    for (let i = 0; i < 5; i++) {
      await seedRemember(h.ctx, `Stale vector memory number ${i}`);
    }
    markAllMemoriesStale(h.dataDir);
    expect(h.sqlite.countMemoriesWithStaleEmbeddingStamp(h.ctx.embedding.identity, false)).toBe(5);

    const controller = new AbortController();
    let upserts = 0;
    h.qdrant.onUpsert = () => {
      upserts++;
      if (upserts === 2) controller.abort();
    };

    const stopped = await handleTool(
      h.ctx, 'repair', { mode: 're-embed', batch_size: 2 }, 'c1', undefined, { signal: controller.signal },
    ) as ErrorEnvelope;

    expect(stopped.error.code).toBe('CONFLICT');
    expect(upserts).toBe(2);
    expect(h.sqlite.countMemoriesWithStaleEmbeddingStamp(h.ctx.embedding.identity, false)).toBe(3);
    expect(cancelledEvents(h.logger)).toEqual([
      expect.objectContaining({ event: 'tool_cancelled', tool: 'repair', units_completed: 2 }),
    ]);

    const resumed = await handleTool(h.ctx, 'repair', { mode: 're-embed', batch_size: 2 }, 'c1') as {
      updated: number; remaining: number; converged: boolean;
    };
    expect(resumed.updated).toBe(3);
    expect(resumed.remaining).toBe(0);
    expect(resumed.converged).toBe(true);
    expect(h.sqlite.countMemoriesWithStaleEmbeddingStamp(h.ctx.embedding.identity, false)).toBe(0);
  });

  it('5.5 consolidate list stops between neighbor batches on abort without writing', async () => {
    const h = await createHarness(c => ({
      ...c,
      consolidation: { ...c.consolidation, neighbor_discovery_concurrency: 1 },
    }));
    for (const content of [
      'Alpha project uses PostgreSQL for relational storage',
      'Beta service uses Redis for ephemeral session caching',
      'Gamma team deploys containers on Azure Kubernetes',
      'Delta pipeline runs nightly vector reconciliation checks',
    ]) {
      await seedRemember(h.ctx, content);
    }
    const controller = new AbortController();
    const neighborsSpy = vi.spyOn(h.qdrant, 'findNeighborsById').mockImplementation(async () => {
      controller.abort();
      return [];
    });

    const result = await handleTool(
      h.ctx, 'consolidate', { action: 'list' }, 'c1', undefined, { signal: controller.signal },
    ) as ErrorEnvelope;

    expect(result.error.code).toBe('CONFLICT');
    expect(neighborsSpy).toHaveBeenCalledTimes(1);
    expect(h.sqlite.countMemories()).toBe(4);
    expect(cancelledEvents(h.logger)).toEqual([
      expect.objectContaining({ event: 'tool_cancelled', tool: 'consolidate', units_completed: 1 }),
    ]);
  });

  it('5.5 backup create aborts before the write phase, leaving no backup file or metadata row', async () => {
    const h = await createHarness();
    await seedRemember(h.ctx, 'Memory to back up');
    const controller = new AbortController();
    const realExport = h.sqlite.exportDataToFile.bind(h.sqlite);
    vi.spyOn(h.sqlite, 'exportDataToFile').mockImplementation(() => {
      const exported = realExport();
      controller.abort();
      return exported;
    });

    const result = await handleTool(
      h.ctx, 'backup', { action: 'create' }, 'c1', undefined, { signal: controller.signal },
    ) as ErrorEnvelope;

    expect(result.error.code).toBe('CONFLICT');
    expect(h.ctx.backup.list()).toEqual([]);
    expect(readdirSync(join(h.dataDir, 'backups'))).toEqual([]);
    expect(cancelledEvents(h.logger)).toEqual([
      expect.objectContaining({ event: 'tool_cancelled', tool: 'backup', units_completed: 0 }),
    ]);
  });

  it('5.6 backup restore runs to completion even when the caller aborts mid-restore', async () => {
    const h = await createHarness();
    const id = await seedRemember(h.ctx, 'Memory captured before backup');
    const info = await h.ctx.backup.create();
    await handleTool(h.ctx, 'forget', { id }, 'seed');

    const controller = new AbortController();
    h.qdrant.onUpsert = () => controller.abort();
    const result = await handleTool(
      h.ctx, 'backup', { action: 'restore', path: info.path }, 'c1', undefined, { signal: controller.signal },
    ) as RestoreResult;

    expect(result.metadata_activated).toBe(true);
    expect(result.memory_count).toBe(1);
    expect(h.sqlite.getMemoryById(id)).not.toBeNull();
    expect(cancelledEvents(h.logger)).toEqual([]);
  });

  it('5.1 CLI calls pass no signal and run to completion', async () => {
    const h = await createHarness();
    const result = await handleTool(
      h.ctx, 'import', { format: 'freeform', content: FIVE_PARAGRAPHS }, 'cli', undefined, { caller: 'cli' },
    ) as { memories_created: number };
    expect(result.memories_created).toBe(5);
    expect(cancelledEvents(h.logger)).toEqual([]);
  });
});

describe('long-running tool progress notifications (adopt-mcp-sdk-v2 task 5.8)', () => {
  function recordingTransport(): { transport: Transport; progress: Array<Record<string, unknown>> } {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const progress: Array<Record<string, unknown>> = [];
    const innerSend = serverTransport.send.bind(serverTransport);
    serverTransport.send = async (message, options) => {
      if ('method' in message && message.method === 'notifications/progress') {
        progress.push(message.params as Record<string, unknown>);
      }
      return innerSend(message, options);
    };
    return { transport: Object.assign(clientTransport, { serverTransport }), progress };
  }

  it('sends increasing progress with a total for import and re-embed, no total for from-qdrant, and none without a token', async () => {
    const h = await createHarness();
    const resources = new ResourceHandler(h.config, h.ctx.storage, h.ctx.search, h.ctx.health);
    const server = buildMcpServer(h.ctx, resources);
    const { transport: clientTransport, progress } = recordingTransport();
    const serverTransport = (clientTransport as Transport & { serverTransport: Transport }).serverTransport;
    const client = new Client({ name: 'progress-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const importProgress: Array<{ progress: number; total?: number }> = [];
      await client.callTool(
        { name: 'import', arguments: { format: 'freeform', content: FIVE_PARAGRAPHS } },
        { onprogress: p => importProgress.push(p) },
      );
      expect(importProgress.length).toBeGreaterThanOrEqual(2);
      expect(importProgress.map(p => p.progress)).toEqual([2, 4, 5]);
      expect(importProgress.every(p => p.total === 5)).toBe(true);

      // Seed Qdrant-only points for from-qdrant recovery.
      for (let i = 0; i < 4; i++) {
        await h.qdrant.upsert('global', 'general', `10000000-0000-4000-8000-00000000000${i}`, fakeEmbeddingVector(`p${i}`), {
          content: `Qdrant-only point ${i}`,
          summary: `Point ${i}`,
          type: 'semantic',
          tags: [],
          importance: 0.5,
          source: 'api',
          retention_tier: 'T2',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      }
      h.qdrant.pageSize = 2;
      const repairProgress: Array<{ progress: number; total?: number }> = [];
      await client.callTool(
        { name: 'repair', arguments: { mode: 'from-qdrant' } },
        { onprogress: p => repairProgress.push(p) },
      );
      expect(repairProgress.length).toBeGreaterThanOrEqual(2);
      const repairValues = repairProgress.map(p => p.progress);
      expect(repairValues).toEqual([...repairValues].sort((a, b) => a - b));
      expect(new Set(repairValues).size).toBe(repairValues.length);
      expect(repairProgress.every(p => p.total === undefined)).toBe(true);

      markAllMemoriesStale(h.dataDir);
      const reembedProgress: Array<{ progress: number; total?: number }> = [];
      await client.callTool(
        { name: 'repair', arguments: { mode: 're-embed', batch_size: 3 } },
        { onprogress: p => reembedProgress.push(p) },
      );
      expect(reembedProgress.length).toBeGreaterThanOrEqual(2);
      expect(reembedProgress.map(p => p.progress)).toEqual([3, 6, 9]);
      expect(reembedProgress.every(p => p.total === 9)).toBe(true);

      // Without a progress token, no notifications/progress may be sent.
      progress.length = 0;
      await client.callTool({ name: 'import', arguments: { format: 'freeform', content: 'Another standalone memory' } });
      expect(progress).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('recall after partial import', () => {
  it('returns SearchResult-shaped hits for committed chunks', async () => {
    const h = await createHarness();
    await handleTool(h.ctx, 'import', { format: 'freeform', content: 'PostgreSQL is the primary database' }, 'c1');
    const hits = await h.ctx.search.search('PostgreSQL', 'profile', undefined, 'semantic', 5) as SearchResult[];
    expect(hits[0]?.content).toContain('PostgreSQL');
    expect(existsSync(h.dataDir)).toBe(true);
  });
});
