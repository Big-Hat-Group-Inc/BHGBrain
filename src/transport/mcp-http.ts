/**
 * Real MCP over HTTP: `POST /mcp` served statelessly. Each request gets a
 * fresh `Server` (built via `buildMcpServer`) and a stateless
 * `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`). No
 * `Mcp-Session-Id` is issued or required; a session id left over from before
 * the upgrade is ignored. There is no session registry, no idle sweep and no
 * capacity cap — all durable state lives in SQLite and Qdrant. See
 * `openspec/changes/remove-mcp-http-sessions`.
 */

import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type pino from 'pino';

import type { ToolContext } from '../tools/index.js';
import type { ResourceHandler } from '../resources/index.js';
import { buildMcpServer } from './mcp-server.js';
import { deriveTrustedClientId, requestLogger } from './middleware.js';
import { toLogError } from '../health/logger.js';

/**
 * Owns per-request MCP serving for one HTTP server instance.
 * `createHttpServer` creates one of these per app and registers the
 * `POST /mcp` route against it; `src/index.ts` calls `closeAll()` on process
 * shutdown so in-flight requests end promptly.
 *
 * The only state kept is the set of transports created for requests whose
 * response has not closed yet. It exists solely so shutdown can close those
 * transports promptly — it has no timer and no cap, and an entry lives only
 * for the duration of one request.
 */
export class McpHttpHandler {
  private readonly inFlight = new Set<StreamableHTTPServerTransport>();

  constructor(
    private readonly ctx: ToolContext,
    private readonly resources: ResourceHandler,
    private readonly logger: pino.Logger,
  ) {}

  /** Number of request transports whose response has not closed yet — exposed for tests. */
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /**
   * `POST /mcp`: build a server with this request's logger and trusted client
   * id, connect a fresh stateless transport, and hand the request over. The
   * transport (and with it the server) is closed when the response closes —
   * both when it finishes and when the client disconnects mid-request — so
   * nothing is left referenced after a request. Closing the transport aborts
   * the SDK's in-flight handler signal.
   */
  async handlePost(req: Request, res: Response): Promise<void> {
    const clientId = deriveTrustedClientId(req) ?? 'http-client';
    // Per-request log context replaces the retired session log context:
    // `request_id`/`call_id` already identify a call.
    const requestLog = requestLogger(req, this.logger);
    const server = buildMcpServer(this.ctx, this.resources, { logger: requestLog, clientId });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    this.inFlight.add(transport);

    res.once('close', () => {
      this.inFlight.delete(transport);
      // A close that fails is logged and otherwise ignored. `Server.close()`
      // re-closes the already-closed transport (an SDK no-op) and then runs
      // its own teardown, which is idempotent here.
      transport.close().catch((err: unknown) => {
        requestLog.warn({ event: 'mcp_transport_close_failed', err: toLogError(err) });
      });
      server.close().catch((err: unknown) => {
        requestLog.warn({ event: 'mcp_server_close_failed', err: toLogError(err) });
      });
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  /** Closes every in-flight transport. Called on process shutdown. */
  async closeAll(): Promise<void> {
    const transports = Array.from(this.inFlight);
    this.inFlight.clear();
    await Promise.all(transports.map(transport => transport.close()));
  }
}
