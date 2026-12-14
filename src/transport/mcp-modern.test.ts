import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Writable } from 'node:stream';
import pino from 'pino';
import type { Server as HttpServer } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpServer, listenAsync } from './http.js';
import { ResourceHandler } from '../resources/index.js';
import { StorageManager } from '../storage/index.js';
import { SqliteStore } from '../storage/sqlite.js';
import type { QdrantStore } from '../storage/qdrant.js';
import type { EmbeddingProvider } from '../embedding/index.js';
import { WritePipeline } from '../pipeline/index.js';
import type { ExtractionProvider } from '../pipeline/extraction.js';
import { SearchService } from '../search/index.js';
import { BackupService } from '../backup/index.js';
import type { HealthService } from '../health/index.js';
import { MetricsCollector } from '../health/metrics.js';
import { loadFileConfig, deriveRuntimeConfig, type BrainConfig } from '../config/index.js';
import type { ToolContext } from '../tools/index.js';

const MODERN_VERSION = '2026-07-28';
const MCP_ACCEPT = 'application/json, text/event-stream';

function fakeEmbeddingVector(text: string): number[] {
  const vector = new Array<number>(16).fill(0);
  for (const token of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    let hash = 0;
    for (let i = 0; i < token.length; i++) hash = (hash * 31 + token.charCodeAt(i)) >>> 0;
    vector[hash % 16] += 1;
  }
  return vector.some(v => v > 0) ? vector : [1, ...new Array<number>(15).fill(0)];
}

function createTestLogger(records: Array<Record<string, unknown>>): pino.Logger {
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim().length > 0) records.push(JSON.parse(line) as Record<string, unknown>);
      }
      callback();
    },
  });
  return pino({ level: 'debug' }, sink);
}

class StubQdrant {
  readonly points = new Map<string, { namespace: string; collection: string; id: string; vector: number[]; payload: Record<string, unknown> }>();

  async upsert(namespace: string, collection: string, id: string, vector: number[], payload: Record<string, unknown>): Promise<void> {
    this.points.set(`${namespace}/${collection}/${id}`, { namespace, collection, id, vector, payload: { ...payload, namespace, collection } });
  }

  async delete(namespace: string, collection: string, id: string): Promise<void> {
    this.points.delete(`${namespace}/${collection}/${id}`);
  }

  async deleteMany(namespace: string, collection: string, ids: string[]): Promise<void> {
    for (const id of ids) this.points.delete(`${namespace}/${collection}/${id}`);
  }

  async listAllCollections(): Promise<string[]> {
    return [];
  }

  async search(namespace: string, collection: string | undefined, vector: number[], limit: number) {
    return [...this.points.values()]
      .filter(p => p.namespace === namespace && (collection === undefined || p.collection === collection))
      .slice(0, limit)
      .map(p => ({ id: p.id, score: 1, payload: p.payload }));
  }

  async searchSimilar(): Promise<Array<{ id: string; score: number }>> {
    return [];
  }
}

interface TestServer {
  app: ReturnType<typeof createHttpServer>['app'];
  mcp: ReturnType<typeof createHttpServer>['mcp'];
  ctx: ToolContext;
  logger: pino.Logger;
  logRecords: Array<Record<string, unknown>>;
  metrics: MetricsCollector;
  sqlite: SqliteStore;
  qdrant: StubQdrant;
  dataDir: string;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  delete process.env.BHGBRAIN_TOKEN;
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function buildTestServer(options: { token?: string; rateLimitRpm?: number; importDelayMs?: number } = {}): Promise<TestServer> {
  if (options.token) process.env.BHGBRAIN_TOKEN = options.token;
  const dataDir = mkdtempSync(join(tmpdir(), 'bhgbrain-modern-'));
  mkdirSync(join(dataDir, 'backups'), { recursive: true });
  const fileConfig = loadFileConfig(join(dataDir, 'config.json'));
  const config: BrainConfig = deriveRuntimeConfig({
    ...fileConfig,
    data_dir: dataDir,
    security: {
      ...fileConfig.security,
      expose_admin_tools: true,
      rate_limit_rpm: options.rateLimitRpm ?? 1000,
    },
    import: { ...fileConfig.import, embedding_batch_size: 1 },
    observability: { ...fileConfig.observability, metrics_enabled: true },
  });
  const logRecords: Array<Record<string, unknown>> = [];
  const logger = createTestLogger(logRecords);
  const metrics = new MetricsCollector(config);
  const sqlite = new SqliteStore(dataDir);
  await sqlite.init();
  const qdrant = new StubQdrant();
  const embedding: EmbeddingProvider = {
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 16,
    identity: 'openai/text-embedding-3-small@16',
    embed: vi.fn(async (text: string) => fakeEmbeddingVector(text)),
    embedBatch: vi.fn(async (texts: string[]) => {
      if (options.importDelayMs) {
        await new Promise(resolve => setTimeout(resolve, options.importDelayMs));
      }
      return texts.map(fakeEmbeddingVector);
    }),
    healthCheck: vi.fn(async () => true),
  };
  const storage = new StorageManager(sqlite, qdrant as unknown as QdrantStore, embedding, metrics, config);
  const extraction: ExtractionProvider = { extractCandidates: vi.fn(async () => null) };
  const pipeline = new WritePipeline(config, storage, embedding, logger, extraction, metrics);
  const search = new SearchService(config, storage, embedding, metrics, logger);
  const backup = new BackupService(config, storage, logger);
  const ctx: ToolContext = {
    config, storage, embedding, pipeline, search, backup,
    health: { checkLiveness: vi.fn(() => ({ status: 'ok' })), checkReadiness: vi.fn(async () => ({ ready: true })) } as unknown as HealthService,
    metrics, logger,
  };
  const resources = new ResourceHandler(config, storage, search, ctx.health);
  const { app, mcp } = createHttpServer(config, ctx, resources, logger);

  cleanups.push(async () => {
    await mcp.closeAll();
    sqlite.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  return { app, mcp, ctx, logger, logRecords, metrics, sqlite, qdrant, dataDir };
}

function modernHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: MCP_ACCEPT,
    'mcp-protocol-version': MODERN_VERSION,
    ...extra,
  };
}

function modernBody(method: string, params: Record<string, unknown> = {}, id = 1): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'raw-modern', version: '1.0.0' },
      },
    },
  };
}

async function listen(server: TestServer): Promise<{ httpServer: HttpServer; url: string }> {
  const httpServer = await listenAsync(server.app, 0, '127.0.0.1');
  cleanups.push(async () => {
    httpServer.closeAllConnections();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
  });
  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { httpServer, url: `http://127.0.0.1:${port}/mcp` };
}

describe('MCP 2026-07-28 over HTTP (adopt-mcp-sdk-v2)', () => {
  it('3.2 serves tools/list and tools/call from a v2 client with no handshake', async () => {
    const server = await buildTestServer();
    const { url } = await listen(server);
    const client = new Client({ name: 'v2-modern', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    const transport = new StreamableHTTPClientTransport(new URL(url));
    await client.connect(transport);

    try {
      expect(client.getProtocolEra()).toBe('modern');
      const { tools } = await client.listTools();
      expect(tools.map(t => t.name)).toContain('remember');

      const written = await client.callTool({ name: 'remember', arguments: { content: 'Modern client durable memory' } }) as {
        structuredContent?: { results?: Array<{ id: string }> };
      };
      const id = written.structuredContent?.results?.[0]?.id;
      expect(id).toBeTruthy();

      const recalled = await client.callTool({ name: 'recall', arguments: { query: 'Modern client durable memory' } }) as {
        structuredContent?: { results?: Array<{ id: string }> };
      };
      expect(recalled.structuredContent?.results?.some(r => r.id === id)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('3.3 answers server/discover with 2026-07-28 and the tools, resources and prompts capabilities', async () => {
    const server = await buildTestServer();
    const { url } = await listen(server);

    const res = await fetch(url, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'server/discover' }),
      body: JSON.stringify(modernBody('server/discover')),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      result: {
        supportedVersions: string[];
        capabilities: Record<string, unknown>;
        instructions?: string;
        resultType: string;
      };
    };
    expect(body.result.supportedVersions).toContain(MODERN_VERSION);
    expect(body.result.capabilities).toMatchObject({ tools: {}, resources: {}, prompts: {} });
    expect(body.result.instructions).toBeTruthy();
    expect(body.result.resultType).toBe('complete');
  });

  it('3.4 rejects a contradicting Mcp-Method header with 400 and runs no tool', async () => {
    const server = await buildTestServer();
    const { url } = await listen(server);

    const res = await fetch(url, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'tools/list' }),
      body: JSON.stringify(modernBody('tools/call', { name: 'remember', arguments: { content: 'Should never be stored' } })),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { message: string } };
    expect(body.error.message).toContain('Mcp-Method');
    expect(server.sqlite.countMemories()).toBe(0);
  });

  it('3.4 rejects an unsupported protocol version with 400 listing supported versions', async () => {
    const server = await buildTestServer();
    const { url } = await listen(server);

    const res = await fetch(url, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-protocol-version': '2027-01-01', 'mcp-method': 'tools/list' }),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2027-01-01',
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'raw-modern', version: '1.0.0' },
          },
        },
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { message: string; data?: { supported?: string[] } } };
    expect(JSON.stringify(body.error)).toContain(MODERN_VERSION);
  });

  it('3.6 enforces bearer auth (401) and rate limiting (429) on modern requests', async () => {
    const authed = await buildTestServer({ token: 'secret-token' });
    const { url: authedUrl } = await listen(authed);
    const unauthenticated = await fetch(authedUrl, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'tools/list' }),
      body: JSON.stringify(modernBody('tools/list')),
    });
    expect(unauthenticated.status).toBe(401);

    const limited = await buildTestServer({ token: 'secret-token', rateLimitRpm: 1 });
    const { url: limitedUrl } = await listen(limited);
    const first = await fetch(limitedUrl, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'tools/list', authorization: 'Bearer secret-token' }),
      body: JSON.stringify(modernBody('tools/list', {}, 1)),
    });
    expect(first.status).toBe(200);
    const second = await fetch(limitedUrl, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'tools/list', authorization: 'Bearer secret-token' }),
      body: JSON.stringify(modernBody('tools/list', {}, 2)),
    });
    expect(second.status).toBe(429);
  });

  it('3.1 correlates the MCP tool_call log request_id with the X-Request-Id response header', async () => {
    const server = await buildTestServer();
    const { url } = await listen(server);

    const res = await fetch(url, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'tools/call', 'mcp-name': 'category_get', 'x-request-id': 'req-big-1266-1' }),
      body: JSON.stringify(modernBody('tools/call', { name: 'category_get', arguments: {} })),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBe('req-big-1266-1');

    const toolLogs = server.logRecords.filter(entry => entry.event === 'tool_call');
    expect(toolLogs).toHaveLength(1);
    expect(toolLogs[0]?.request_id).toBe('req-big-1266-1');
  });

  it('6.1 logs mcp_request and counts bhgbrain_mcp_requests_total separately for legacy and modern eras', async () => {
    const server = await buildTestServer();
    const { url } = await listen(server);

    const legacy = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: MCP_ACCEPT },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy', version: '1' } },
      }),
    });
    expect(legacy.status).toBe(200);

    const modern = await fetch(url, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'tools/list' }),
      body: JSON.stringify(modernBody('tools/list')),
    });
    expect(modern.status).toBe(200);

    const events = server.logRecords.filter(entry => entry.event === 'mcp_request');
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'initialize', era: 'legacy', protocol_version: '2025-11-25' }),
      expect.objectContaining({ method: 'tools/list', era: 'modern', protocol_version: MODERN_VERSION }),
    ]));

    const rendered = server.metrics.getMetrics()
      .filter(m => m.name === 'bhgbrain_mcp_requests_total')
      .map(m => `${m.labels?.era}=${m.value}`)
      .sort();
    expect(rendered).toEqual(['legacy=1', 'modern=1']);
  });

  it('6.2 emits public 5-minute cache hints on tools/list and private 0 on resources/read', async () => {
    const server = await buildTestServer();
    const { url } = await listen(server);

    const listRes = await fetch(url, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'tools/list' }),
      body: JSON.stringify(modernBody('tools/list')),
    });
    const listBody = await listRes.json() as { result: { ttlMs?: number; cacheScope?: string } };
    expect(listBody.result.ttlMs).toBe(300_000);
    expect(listBody.result.cacheScope).toBe('public');

    const readRes = await fetch(url, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'resources/read', 'mcp-name': 'memory://list' }),
      body: JSON.stringify(modernBody('resources/read', { uri: 'memory://list' })),
    });
    expect(readRes.status).toBe(200);
    const readBody = await readRes.json() as { result: { ttlMs?: number; cacheScope?: string } };
    expect(readBody.result.ttlMs).toBe(0);
    expect(readBody.result.cacheScope).toBe('private');
  });

  it('5.9 aborts a slow import when the HTTP client disconnects mid-request and logs tool_cancelled', async () => {
    const server = await buildTestServer({ importDelayMs: 25 });
    const { url } = await listen(server);
    const controller = new AbortController();

    const call = fetch(url, {
      method: 'POST',
      headers: modernHeaders({ 'mcp-method': 'tools/call', 'mcp-name': 'import' }),
      body: JSON.stringify(modernBody('tools/call', {
        name: 'import',
        arguments: { format: 'freeform', content: 'First chunk memory\n\nSecond chunk memory\n\nThird chunk memory\n\nFourth chunk memory' },
      })),
      signal: controller.signal,
    });
    call.catch(() => {});

    await vi.waitFor(() => {
      expect(server.sqlite.countMemories()).toBeGreaterThanOrEqual(1);
    }, { timeout: 2000, interval: 5 });
    controller.abort();

    await vi.waitFor(() => {
      const events = server.logRecords.filter(e => e.event === 'tool_cancelled' && e.tool === 'import');
      expect(events.length).toBeGreaterThanOrEqual(1);
    }, { timeout: 3000, interval: 10 });

    expect(server.sqlite.countMemories()).toBeLessThan(4);
  });
});
