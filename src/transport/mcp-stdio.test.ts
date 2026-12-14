import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type pino from 'pino';
import type { ToolContext } from '../tools/index.js';
import type { ResourceHandler } from '../resources/index.js';
import type { MetricsCollector } from '../health/metrics.js';

const handleToolMock = vi.fn();

vi.mock('../tools/index.js', () => ({
  handleTool: handleToolMock,
}));

describe('buildStdioMcpServer', () => {
  beforeEach(() => {
    handleToolMock.mockReset();
  });

  it('sends notifications/resources/list_changed to the connected client after a collection is created (task 2.3)', async () => {
    const { buildStdioMcpServer } = await import('./mcp-stdio.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;
    const logger = { debug: vi.fn() } as unknown as pino.Logger;

    handleToolMock.mockImplementation(async () => {
      ctx.notifyResourceListChanged?.();
      return { ok: true, namespace: 'global', name: 'test-collection' };
    });

    const server = buildStdioMcpServer(ctx, resources, logger);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    const notifications: unknown[] = [];
    client.setNotificationHandler('notifications/resources/list_changed', (notification) => {
      notifications.push(notification);
    });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    expect(client.getServerCapabilities()).toMatchObject({
      resources: { listChanged: true },
    });

    await client.callTool({ name: 'collections', arguments: { action: 'create', name: 'test-collection' } });

    await vi.waitFor(() => expect(notifications).toHaveLength(1));

    await client.close();
    await server.close();
  });
});

describe('serveStdioMcpServer (adopt-mcp-sdk-v2)', () => {
  beforeEach(() => {
    handleToolMock.mockReset();
  });

  it('4.3 keeps delivering notifications/resources/list_changed on a legacy stdio connection', async () => {
    const { serveStdioMcpServer } = await import('./mcp-stdio.js');
    const metrics = { incCounter: vi.fn() } as unknown as MetricsCollector;
    const ctx = { metrics } as unknown as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as pino.Logger;

    handleToolMock.mockImplementation(async () => {
      ctx.notifyResourceListChanged?.();
      return { ok: true, namespace: 'global', name: 'test-collection' };
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveStdioMcpServer(ctx, resources, logger, { transport: serverTransport });

    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const notifications: unknown[] = [];
    client.setNotificationHandler('notifications/resources/list_changed', n => {
      notifications.push(n);
    });
    await client.connect(clientTransport);

    expect(client.getServerCapabilities()).toMatchObject({ resources: { listChanged: true } });
    await client.callTool({ name: 'collections', arguments: { action: 'create', name: 'test-collection' } });
    await vi.waitFor(() => expect(notifications).toHaveLength(1));
    expect(metrics.incCounter).toHaveBeenCalledWith('bhgbrain_mcp_requests_total', 1, { era: 'legacy' });

    await client.close();
    await handle.close();
  });
});

interface JsonRpcLine {
  jsonrpc: string;
  id?: number | string;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function spawnStdioServer(dataDir: string): {
  child: ChildProcessWithoutNullStreams;
  messages: JsonRpcLine[];
  waitForResponse: (id: number) => Promise<JsonRpcLine>;
} {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const configPath = join(dataDir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    data_dir: dataDir,
    observability: { log_level: 'info', metrics_enabled: true },
  }));

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', join(repoRoot, 'src/index.ts'), '--stdio', `--config=${configPath}`],
    {
      cwd: repoRoot,
      env: { ...process.env, OPENAI_API_KEY: 'test-key', BHGBRAIN_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const messages: JsonRpcLine[] = [];
  const waiters = new Map<number, (msg: JsonRpcLine) => void>();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) {
        // Task 4.4: every stdout line must be a valid JSON-RPC 2.0 message.
        const parsed = JSON.parse(line) as JsonRpcLine;
        if (parsed.jsonrpc !== '2.0') {
          throw new Error(`Non-JSON-RPC line on stdio stdout: ${line}`);
        }
        messages.push(parsed);
        if (typeof parsed.id === 'number') {
          waiters.get(parsed.id)?.(parsed);
          waiters.delete(parsed.id);
        }
      }
      idx = buffer.indexOf('\n');
    }
  });

  return {
    child,
    messages,
    waitForResponse: (id: number) => new Promise<JsonRpcLine>((resolve, reject) => {
      const existing = messages.find(m => m.id === id);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for stdio response id=${id}`)), 15_000);
      waiters.set(id, msg => {
        clearTimeout(timer);
        resolve(msg);
      });
    }),
  };
}

describe('stdio server process integration (adopt-mcp-sdk-v2 tasks 4.1/4.2/4.4)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('serves 2026-07-28 server/discover, keeps stdout pure JSON-RPC, and exits 0 when stdin closes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bhgbrain-stdio-modern-'));
    tempDirs.push(dataDir);
    const { child, messages, waitForResponse } = spawnStdioServer(dataDir);
    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'stdio-probe', version: '1.0.0' },
          },
        },
      }) + '\n');

      const response = await waitForResponse(1);
      expect(response.error).toBeUndefined();
      expect(response.result?.supportedVersions).toContain('2026-07-28');
      expect(response.result?.capabilities).toMatchObject({ tools: {}, resources: { listChanged: true }, prompts: {} });
      expect(response.result?.resultType).toBe('complete');

      const exited = once(child, 'exit');
      child.stdin.end();
      const [code] = await Promise.race([
        exited,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stdio server did not exit within 8s of stdin close')), 8_000)),
      ]);
      expect(code).toBe(0);
      expect(messages.length).toBeGreaterThanOrEqual(1);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 25_000);

  it('serves a 2025-11-25 initialize handshake and exits 0 when stdin closes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bhgbrain-stdio-legacy-'));
    tempDirs.push(dataDir);
    const { child, waitForResponse } = spawnStdioServer(dataDir);
    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'legacy-stdio', version: '1.0.0' },
        },
      }) + '\n');

      const response = await waitForResponse(1);
      expect(response.error).toBeUndefined();
      expect(response.result?.protocolVersion).toBe('2025-11-25');
      expect((response.result?.serverInfo as Record<string, unknown>)?.name).toBe('bhgbrain');
      expect(response.result?.resultType).toBeUndefined();

      const exited = once(child, 'exit');
      child.stdin.end();
      const [code] = await exited;
      expect(code).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 25_000);
});
