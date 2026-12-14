/**
 * stdio MCP server construction (`openspec/changes/adopt-mcp-sdk-v2`).
 *
 * `serveStdioMcpServer` serves both protocol eras over stdio through SDK
 * v2's `serveStdio` (`legacy: 'serve'`): a `server/discover` probe or modern
 * envelope pins a `2026-07-28` instance, while an `initialize` opening pins
 * a `2025`-era instance. Stdio is the one transport that both declares
 * `resources.listChanged` and delivers it: on a legacy connection the SDK
 * forwards the notification directly, and on a modern connection `serveStdio`
 * routes it to matching `subscriptions/listen` streams.
 */

import type pino from 'pino';
import type { JSONRPCMessage, Server, Transport } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport, type ServeStdioOptions, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { buildMcpServer } from './mcp-server.js';
import { toLogError } from '../health/logger.js';
import type { ToolContext } from '../tools/index.js';
import type { ResourceHandler } from '../resources/index.js';

const MODERN_PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';

interface StdioMessageLike {
  id?: unknown;
  method?: unknown;
  params?: {
    protocolVersion?: unknown;
    _meta?: Record<string, unknown>;
  };
}

/**
 * Builds one stdio `Server` with `resources.listChanged` declared and
 * `ctx.notifyResourceListChanged` pointed at it. Kept separate from
 * `serveStdioMcpServer` so single-instance wiring is unit-testable over an
 * in-memory transport.
 */
export function buildStdioMcpServer(
  ctx: ToolContext,
  resources: ResourceHandler,
  logger: pino.Logger,
): Server {
  const server = buildMcpServer(ctx, resources, { logger, resourceListChanged: true });
  ctx.notifyResourceListChanged = () => {
    server.sendResourceListChanged().catch((err: unknown) => {
      logger.debug({ event: 'resource_list_changed_notify_failed', err: toLogError(err) });
    });
  };
  return server;
}

export interface StdioMcpServerHandle {
  close(): Promise<void>;
}

/**
 * Starts serving MCP over stdio via `serveStdio`, returning a handle whose
 * `close()` tears down the pinned instance and transport.
 *
 * `serveStdio` owns `transport.onclose` and exposes no close callback on its
 * handle (spike answer 3), so callers that need to shut the process down when
 * the client closes the pipe listen for `'end'`/`'close'` on `process.stdin`
 * (see `src/index.ts`).
 */
export function serveStdioMcpServer(
  ctx: ToolContext,
  resources: ResourceHandler,
  logger: pino.Logger,
  options?: ServeStdioOptions & { transport?: Transport },
): StdioMcpServerHandle {
  const transport = options?.transport ?? new StdioServerTransport();
  let activeServer: Server | undefined;
  let pinnedEra: 'legacy' | 'modern' = 'legacy';

  const handle = serveStdio((mcpCtx) => {
    pinnedEra = mcpCtx.era;
    activeServer = buildMcpServer(ctx, resources, { logger, resourceListChanged: true });
    return activeServer;
  }, {
    legacy: 'serve',
    ...options,
    transport,
    onerror: (err) => {
      options?.onerror?.(err);
      logger.warn({ event: 'mcp_stdio_error', err: toLogError(err) });
    },
  });

  ctx.notifyResourceListChanged = () => {
    activeServer?.sendResourceListChanged().catch((err: unknown) => {
      logger.debug({ event: 'resource_list_changed_notify_failed', err: toLogError(err) });
    });
  };

  // Observe inbound requests for era logging without touching the SDK's
  // message pump (`serveStdio` assigned `transport.onmessage` above).
  const sdkOnMessage = transport.onmessage;
  transport.onmessage = (message: JSONRPCMessage) => {
    const req = message as StdioMessageLike;
    if (req.id !== undefined && typeof req.method === 'string') {
      const metaVersion = req.params?._meta?.[MODERN_PROTOCOL_VERSION_META_KEY];
      const initVersion = req.params?.protocolVersion;
      const era: 'legacy' | 'modern' = typeof metaVersion === 'string'
        ? 'modern'
        : req.method === 'initialize'
          ? 'legacy'
          : pinnedEra;
      const protocolVersion = typeof metaVersion === 'string'
        ? metaVersion
        : typeof initVersion === 'string'
          ? initVersion
          : activeServer?.getNegotiatedProtocolVersion() ?? 'unknown';
      logger.info({ event: 'mcp_request', method: req.method, era, protocol_version: protocolVersion });
      ctx.metrics?.incCounter('bhgbrain_mcp_requests_total', 1, { era });
    }
    sdkOnMessage?.(message);
  };

  return {
    close: () => handle.close(),
  };
}
