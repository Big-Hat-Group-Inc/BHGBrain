/**
 * stdio MCP server construction, extracted from `main()` so the wiring is
 * unit-testable (fix-mcp-protocol-conformance-gaps task 2.2). Stdio is the
 * one transport that both declares `resources.listChanged` and delivers it:
 * the returned `Server` is built with `resourceListChanged: true`, and the
 * tool-layer notifier hook is pointed at `server.sendResourceListChanged()`.
 */

import type pino from 'pino';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { buildMcpServer } from './mcp-server.js';
import { toLogError } from '../health/logger.js';
import type { ToolContext } from '../tools/index.js';
import type { ResourceHandler } from '../resources/index.js';

/**
 * Builds the stdio `Server` and wires `ctx.notifyResourceListChanged` to it.
 * The notifier is fire-and-forget — a notification failure never fails the
 * tool call that triggered it, since the underlying mutation already
 * succeeded (task 5.2's original inline wiring, unchanged in behavior).
 */
export function buildStdioMcpServer(
  ctx: ToolContext,
  resources: ResourceHandler,
  logger: pino.Logger,
): Server {
  const server = buildMcpServer(ctx, resources, { resourceListChanged: true });

  // stdio serves exactly one client through one long-lived `Server`, so the
  // notifier hook can point straight at it.
  ctx.notifyResourceListChanged = () => {
    server.sendResourceListChanged().catch((err: unknown) => {
      logger.debug({ event: 'resource_list_changed_notify_failed', err: toLogError(err) });
    });
  };

  return server;
}
