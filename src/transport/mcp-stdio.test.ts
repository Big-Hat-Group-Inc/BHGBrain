import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ResourceListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type pino from 'pino';
import type { ToolContext } from '../tools/index.js';
import type { ResourceHandler } from '../resources/index.js';

const handleToolMock = vi.fn();

vi.mock('../tools/index.js', () => ({
  handleTool: handleToolMock,
}));

describe('buildStdioMcpServer', () => {
  beforeEach(() => {
    handleToolMock.mockReset();
  });

  // fix-mcp-protocol-conformance-gaps task 2.3: the wiring that lived
  // untested inline in main() — stdio declares resources.listChanged AND
  // delivers it. The handleTool double mirrors what the real `collections`
  // tool does after a successful create: invoke ctx.notifyResourceListChanged
  // (src/tools/index.ts). This test fails if the notifier assignment is
  // removed from buildStdioMcpServer.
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
    client.setNotificationHandler(ResourceListChangedNotificationSchema, (notification) => {
      notifications.push(notification);
    });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    // stdio is built with the capability on — the client sees it at
    // initialize time.
    expect(client.getServerCapabilities()).toMatchObject({
      resources: { listChanged: true },
    });

    await client.callTool({ name: 'collections', arguments: { action: 'create', name: 'test-collection' } });

    // sendResourceListChanged is fire-and-forget from the tool's
    // perspective; give the transport a tick to deliver the notification.
    await vi.waitFor(() => expect(notifications).toHaveLength(1));

    await client.close();
    await server.close();
  });
});
