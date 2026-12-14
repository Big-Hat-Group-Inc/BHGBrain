import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { ToolContext } from '../tools/index.js';
import type { ResourceHandler } from '../resources/index.js';

const handleToolMock = vi.fn();

vi.mock('../tools/index.js', () => ({
  handleTool: handleToolMock,
}));

describe('buildMcpServer', () => {
  beforeEach(() => {
    handleToolMock.mockReset();
  });

  it('returns a distinct Server instance on every call', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;

    const a = buildMcpServer(ctx, resources);
    const b = buildMcpServer(ctx, resources);

    expect(a).not.toBe(b);
  });

  it('CallTool handler delegates to handleTool and shapes the MCP response', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;
    handleToolMock.mockResolvedValue({ ok: true, id: 'mem-1' });

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({ name: 'remember', arguments: { content: 'hello' } });

    // strengthen-operational-observability task 1.5: a trusted-client-id
    // default ('unknown' when buildMcpServer was given no options — the
    // stdio-shaped call) and a per-call child logger (undefined here since
    // this bare `ctx` carries no `logger` to build one from) are threaded
    // through to handleTool alongside the original 3 arguments.
    expect(handleToolMock).toHaveBeenCalledWith(ctx, 'remember', { content: 'hello' }, 'unknown', undefined, { caller: 'mcp', signal: expect.any(AbortSignal), onProgress: undefined });
    expect(JSON.stringify(result.structuredContent)).toContain('mem-1');

    await client.close();
    await server.close();
  });

  // strengthen-operational-observability task 1.5: "MCP uses session ID plus
  // a per-call ID; trusted client identity is passed into buildMcpServer and
  // child loggers" (design.md decision 1).
  it('threads the given clientId and a distinct per-call child logger into every handleTool call', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;
    handleToolMock.mockResolvedValue({ ok: true });

    const childLoggers: unknown[] = [];
    const sessionLogger = {
      warn: vi.fn(), info: vi.fn(), error: vi.fn(),
      child: vi.fn((bindings: Record<string, unknown>) => {
        const child = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), bindings };
        childLoggers.push(child);
        return child;
      }),
    };

    const server = buildMcpServer(ctx, resources, { logger: sessionLogger as never, clientId: '10.0.0.5' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // Two calls on the same session — each must get its own call_id-tagged
    // child logger (a concurrent-call correlation guarantee), while both
    // share the session's trusted clientId.
    await client.callTool({ name: 'recall', arguments: { query: 'a' } });
    await client.callTool({ name: 'recall', arguments: { query: 'b' } });

    expect(handleToolMock).toHaveBeenNthCalledWith(1, ctx, 'recall', { query: 'a' }, '10.0.0.5', childLoggers[0], { caller: 'mcp', signal: expect.any(AbortSignal), onProgress: undefined });
    expect(handleToolMock).toHaveBeenNthCalledWith(2, ctx, 'recall', { query: 'b' }, '10.0.0.5', childLoggers[1], { caller: 'mcp', signal: expect.any(AbortSignal), onProgress: undefined });
    expect(childLoggers).toHaveLength(2);
    expect(childLoggers[0]).not.toBe(childLoggers[1]);
    const bindingsA = (childLoggers[0] as { bindings: Record<string, unknown> }).bindings;
    const bindingsB = (childLoggers[1] as { bindings: Record<string, unknown> }).bindings;
    expect(bindingsA.call_id).not.toBe(bindingsB.call_id);

    await client.close();
    await server.close();
  });

  it('ReadResource handler delegates to resources.handle', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const handle = vi.fn(async (uri: string) => ({ uri, items: [] }));
    const resources = { handle } as unknown as ResourceHandler;

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.readResource({ uri: 'memory://list' });

    expect(handle).toHaveBeenCalledWith('memory://list');
    expect(result.contents[0]?.uri).toBe('memory://list');
    const [content] = result.contents;
    expect(content && 'text' in content).toBe(true);
    expect(JSON.stringify(content && 'text' in content ? content.text : undefined)).toContain('memory://list');

    await client.close();
    await server.close();
  });

  it('converts a resource read error envelope into an MCP protocol error, not a successful contents read (task 2.3)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const handle = vi.fn(async () => ({ error: { code: 'NOT_FOUND', message: 'Memory abc not found', retryable: false } }));
    const resources = { handle } as unknown as ResourceHandler;

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    await expect(client.readResource({ uri: 'memory://abc' }))
      .rejects.toMatchObject({ code: -32602, message: expect.stringContaining('Memory abc not found') });

    await client.close();
    await server.close();
  });

  // fix-mcp-protocol-conformance-gaps task 1.2: a malformed URI surfaces as
  // an INVALID_INPUT envelope from ResourceHandler.handle, which maps to
  // -32602 just like NOT_FOUND.
  it('answers a malformed resource URI with -32602 (task 1.2)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const handle = vi.fn(async () => ({ error: { code: 'INVALID_INPUT', message: 'Malformed resource URI: memory://', retryable: false } }));
    const resources = { handle } as unknown as ResourceHandler;

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    await expect(client.readResource({ uri: 'memory://' }))
      .rejects.toMatchObject({ code: -32602 });

    await client.close();
    await server.close();
  });

  // fix-mcp-protocol-conformance-gaps task 1.2: an INTERNAL envelope maps to
  // the JSON-RPC internal-error code.
  it('answers an INTERNAL resource-read envelope with -32603 (task 1.2)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const handle = vi.fn(async () => ({ error: { code: 'INTERNAL', message: 'storage read failed', retryable: true } }));
    const resources = { handle } as unknown as ResourceHandler;

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    await expect(client.readResource({ uri: 'memory://list' }))
      .rejects.toMatchObject({ code: -32603 });

    await client.close();
    await server.close();
  });

  it('rejects an unknown tool name as a JSON-RPC InvalidParams protocol error, not an isError tool result (task 3.1/3.2)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    await expect(client.callTool({ name: 'does-not-exist', arguments: {} }))
      .rejects.toMatchObject({ code: -32602 });
    expect(handleToolMock).not.toHaveBeenCalled();

    await client.close();
    await server.close();
  });

  it('withholds repair from tools/list and rejects calls to it as Unknown tool when expose_admin_tools is off', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    for (const config of [{}, { security: { expose_admin_tools: false } }]) {
      const ctx = { config } as unknown as ToolContext;
      const resources = { handle: vi.fn() } as unknown as ResourceHandler;
      const server = buildMcpServer(ctx, resources);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test-client', version: '0.0.0' });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const { tools } = await client.listTools();
      expect(tools.map(t => t.name)).not.toContain('repair');
      const backup = tools.find(t => t.name === 'backup');
      expect((backup?.inputSchema.properties?.action as { enum?: string[] }).enum).toEqual(['create', 'list']);

      await expect(client.callTool({ name: 'repair', arguments: {} }))
        .rejects.toMatchObject({ code: -32602, message: expect.stringContaining('Unknown tool: repair') });
      expect(handleToolMock).not.toHaveBeenCalled();

      await client.close();
      await server.close();
    }
  });

  it('lists repair and all backup actions when expose_admin_tools is true', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = { config: { security: { expose_admin_tools: true } } } as unknown as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;
    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    expect(tools.map(t => t.name)).toContain('repair');
    const backup = tools.find(t => t.name === 'backup');
    expect((backup?.inputSchema.properties?.action as { enum?: string[] }).enum).toEqual(['create', 'restore', 'list']);

    await client.close();
    await server.close();
  });

  it('normalizes a single remember result to { results: [...] } on the MCP path (task 2.3)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;
    handleToolMock.mockResolvedValue({ id: 'mem-1', summary: 's', type: 'semantic', operation: 'ADD', created_at: 'now' });

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({ name: 'remember', arguments: { content: 'hello' } });

    expect(result.structuredContent).toEqual({
      results: [{ id: 'mem-1', summary: 's', type: 'semantic', operation: 'ADD', created_at: 'now' }],
    });

    await client.close();
    await server.close();
  });

  it('normalizes a multi-candidate remember array result to { results: [...] } on the MCP path (task 2.3)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;
    const candidates = [
      { id: 'mem-1', summary: 's1', type: 'semantic', operation: 'ADD', created_at: 'now' },
      { id: 'mem-2', summary: 's2', type: 'semantic', operation: 'ADD', created_at: 'now' },
    ];
    handleToolMock.mockResolvedValue(candidates);

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({ name: 'remember', arguments: { content: 'hello' } });

    expect(result.structuredContent).toEqual({ results: candidates });

    await client.close();
    await server.close();
  });

  it('does not envelope a remember error result — isError stays as-is', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;
    handleToolMock.mockResolvedValue({ error: { code: 'INVALID_INPUT', message: 'bad', retryable: false } });

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({ name: 'remember', arguments: { content: 'hello' } });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();

    await client.close();
    await server.close();
  });

  it('lists both MCP prompts and serves prompts/get (task 4.1/4.2)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const handle = vi.fn(async () => ({ content: 'inject block' }));
    const resources = { handle } as unknown as ResourceHandler;

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const list = await client.listPrompts();
    expect(list.prompts.map(p => p.name).sort()).toEqual(['bootstrap-interview', 'session-context']);

    const got = await client.getPrompt({ name: 'session-context', arguments: {} });
    expect(JSON.stringify(got.messages)).toContain('inject block');

    await client.close();
    await server.close();
  });

  it('declares resources.listChanged only when the transport opts in (task 2.1)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;

    // The stdio-shaped call passes resourceListChanged: true and gets the
    // capability it is wired to deliver.
    const stdioServer = buildMcpServer(ctx, resources, { resourceListChanged: true });
    const [stdioClientTransport, stdioServerTransport] = InMemoryTransport.createLinkedPair();
    const stdioClient = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      stdioServer.connect(stdioServerTransport),
      stdioClient.connect(stdioClientTransport),
    ]);

    expect(stdioClient.getServerCapabilities()).toMatchObject({
      resources: { listChanged: true },
      prompts: {},
    });

    await stdioClient.close();
    await stdioServer.close();

    // Default options (the HTTP-shaped call) declare resources without
    // listChanged — a capability that transport never delivers
    // (fix-mcp-protocol-conformance-gaps decision 2, eval finding F-6).
    const httpServer = buildMcpServer(ctx, resources);
    const [httpClientTransport, httpServerTransport] = InMemoryTransport.createLinkedPair();
    const httpClient = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      httpServer.connect(httpServerTransport),
      httpClient.connect(httpClientTransport),
    ]);

    const capabilities = httpClient.getServerCapabilities();
    expect(capabilities).toBeDefined();
    expect(capabilities!.resources).toBeDefined();
    expect(capabilities!.resources?.listChanged).toBeUndefined();

    await httpClient.close();
    await httpServer.close();
  });

  it('returns the server instructions to an initializing client (add-server-instructions-and-tool-metadata tasks 2.2/2.3)', async () => {
    const { buildMcpServer } = await import('./mcp-server.js');
    const { SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_MAX_CHARS } = await import('./instructions.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(SERVER_INSTRUCTIONS_MAX_CHARS);
    for (const term of ['recall', 'search', 'remember', 'global', 'profile']) {
      expect(SERVER_INSTRUCTIONS).toContain(term);
    }

    await client.close();
    await server.close();
  });

  it('reports serverInfo.version equal to package.json version (task 1.1)', async () => {
    const { buildMcpServer, MCP_SERVER_VERSION } = await import('./mcp-server.js');
    const { PACKAGE_VERSION } = await import('../version.js');
    const ctx = {} as ToolContext;
    const resources = { handle: vi.fn() } as unknown as ResourceHandler;

    const server = buildMcpServer(ctx, resources);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    expect(MCP_SERVER_VERSION).toBe(PACKAGE_VERSION);
    expect(client.getServerVersion()?.version).toBe(PACKAGE_VERSION);

    await client.close();
    await server.close();
  });
});
