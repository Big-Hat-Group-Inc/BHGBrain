/**
 * Real MCP over HTTP (`POST /mcp`), served on MCP SDK v2
 * (`openspec/changes/adopt-mcp-sdk-v2`).
 *
 * One composed handler serves both protocol eras statelessly:
 * - `2026-07-28` ("modern") requests go to `createMcpHandler` with
 *   `responseMode: 'auto'` (JSON unless the handler emits a related
 *   notification such as `notifications/progress`, then SSE) and
 *   `legacy: 'reject'` — every modern request is self-contained, with no
 *   handshake, and the SDK validates the `MCP-Protocol-Version`, `Mcp-Method`
 *   and `Mcp-Name` headers against the body.
 * - `2025`-era ("legacy") POSTs — identified by the SDK's own
 *   `isLegacyRequest` predicate — are served by a fresh `Server` and a
 *   stateless `WebStandardStreamableHTTPServerTransport`
 *   (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) per
 *   request, preserving `remove-mcp-http-sessions`'s exact `application/json`
 *   reply shape (the built-in `legacy: 'stateless'` fallback omits
 *   `enableJsonResponse` and would switch legacy replies to SSE).
 *
 * No `Mcp-Session-Id` is issued or required; `GET`/`DELETE` answer `405`.
 * Closing the request's transport (on response close, client disconnect or
 * process shutdown) aborts the in-flight handler's `AbortSignal`.
 */

import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { toNodeHandler, type FetchLikeMcpHandler, type NodeMcpRequestHandler } from '@modelcontextprotocol/node';
import {
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
  type McpHandlerRequestOptions,
} from '@modelcontextprotocol/server';
import type pino from 'pino';

import type { ToolContext } from '../tools/index.js';
import type { ResourceHandler } from '../resources/index.js';
import { buildMcpServer } from './mcp-server.js';
import { deriveTrustedClientId, requestLogger } from './middleware.js';
import { getMcpHttpRequestScope, runInMcpHttpRequestScope } from './mcp-request-context.js';
import { toLogError } from '../health/logger.js';

type ProtocolEra = 'legacy' | 'modern';

interface JsonRpcRequestLike {
  method?: unknown;
  params?: {
    protocolVersion?: unknown;
    _meta?: Record<string, unknown>;
  };
}

const MODERN_PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';

function isRequestLike(value: unknown): value is JsonRpcRequestLike {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && 'method' in value;
}

/**
 * Extracts `(method, protocolVersion)` from a parsed JSON-RPC body (single
 * request or batch) for the `mcp_request` log/metric. Falls back to the
 * `MCP-Protocol-Version` header, or `'unknown'` for legacy calls that carry
 * neither (stateless legacy has no handshake state).
 */
function describeMcpBody(body: unknown, headerVersion: string | undefined): { method: string; protocolVersion: string } {
  const first = Array.isArray(body) ? body.find(isRequestLike) : (isRequestLike(body) ? body : undefined);
  const method = typeof first?.method === 'string' ? first.method : 'unknown';
  const metaVersion = first?.params?._meta?.[MODERN_PROTOCOL_VERSION_META_KEY];
  const bodyVersion = first?.params?.protocolVersion;
  const protocolVersion = typeof metaVersion === 'string'
    ? metaVersion
    : typeof bodyVersion === 'string'
      ? bodyVersion
      : headerVersion ?? 'unknown';
  return { method, protocolVersion };
}

interface InFlightExchange {
  abort: AbortController;
  closeTransport?: () => Promise<void>;
}

/**
 * Owns MCP serving for one HTTP server instance.
 * `createHttpServer` creates one of these per app and registers the `/mcp`
 * route against it; `src/index.ts` calls `closeAll()` on process shutdown so
 * in-flight requests end promptly.
 *
 * The only state kept is the set of in-flight exchanges (one per `/mcp`
 * request currently being served, modern or legacy), so shutdown can abort
 * them promptly — no timer, no cap, no session registry.
 */
export class McpHttpHandler {
  private readonly inFlight = new Set<InFlightExchange>();
  private readonly modernHandler: ReturnType<typeof createMcpHandler>;
  private readonly composed: FetchLikeMcpHandler & { close: () => Promise<void> };
  private readonly nodeHandler: NodeMcpRequestHandler;

  constructor(
    private readonly ctx: ToolContext,
    private readonly resources: ResourceHandler,
    private readonly logger: pino.Logger,
  ) {
    const maxRequestBodySize = ctx.config.security?.max_request_size_bytes;
    const onerror = (err: Error): void => {
      this.logger.warn({ event: 'mcp_handler_error', err: toLogError(err) });
    };
    this.modernHandler = createMcpHandler(
      () => buildMcpServer(this.ctx, this.resources),
      {
        legacy: 'reject',
        responseMode: 'auto',
        onerror,
        ...(maxRequestBodySize !== undefined ? { maxRequestBodySize } : {}),
      },
    );

    this.composed = {
      close: () => this.modernHandler.close(),
      fetch: async (request: Request, options?: McpHandlerRequestOptions): Promise<Response> => {
        if (request.method.toUpperCase() !== 'POST') {
          return this.modernHandler.fetch(request, options);
        }
        const legacy = await isLegacyRequest(
          request,
          options?.parsedBody,
          maxRequestBodySize !== undefined ? { maxRequestBodySize } : undefined,
        );
        const era: ProtocolEra = legacy ? 'legacy' : 'modern';
        const { method, protocolVersion } = describeMcpBody(options?.parsedBody, request.headers.get('mcp-protocol-version') ?? undefined);
        const log = getMcpHttpRequestScope()?.logger ?? this.logger;
        log.info({ event: 'mcp_request', method, era, protocol_version: protocolVersion });
        this.ctx.metrics?.incCounter('bhgbrain_mcp_requests_total', 1, { era });

        if (legacy) {
          return this.serveLegacy(request, options);
        }
        return this.modernHandler.fetch(request, options);
      },
    };

    this.nodeHandler = toNodeHandler(this.composed, {
      onerror,
      ...(maxRequestBodySize !== undefined ? { maxRequestBodySize } : {}),
    });
  }

  /** Number of `/mcp` requests currently in flight — exposed for tests. */
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /**
   * Serves one `2025`-era POST with a fresh `Server` and stateless transport
   * (`enableJsonResponse: true`). The transport and server are closed once
   * the JSON reply is produced, when the request aborts (client disconnect),
   * or when `closeAll()` runs at shutdown.
   */
  private async serveLegacy(request: Request, options?: McpHandlerRequestOptions): Promise<Response> {
    const server = buildMcpServer(this.ctx, this.resources);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    getMcpHttpRequestScope()?.registerTransport?.(() => transport.close());
    await server.connect(transport);

    let tornDown = false;
    const teardown = (): void => {
      if (tornDown) return;
      tornDown = true;
      transport.close().catch((err: unknown) => {
        this.logger.warn({ event: 'mcp_transport_close_failed', err: toLogError(err) });
      });
      server.close().catch((err: unknown) => {
        this.logger.warn({ event: 'mcp_server_close_failed', err: toLogError(err) });
      });
    };

    // Abort when either the HTTP client disconnects (`request.signal`, wired
    // by `toNodeHandler`) or `closeAll()` aborts this request's scope signal
    // during process shutdown.
    const scopeSignal = getMcpHttpRequestScope()?.signal;
    const abortSignal = scopeSignal ? AbortSignal.any([request.signal, scopeSignal]) : request.signal;
    const aborted = new Promise<Response>(resolve => {
      const onAbort = (): void => {
        teardown();
        resolve(new Response(null, { status: 499 }));
      };
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      return await Promise.race([
        transport.handleRequest(request, {
          ...(options?.authInfo !== undefined ? { authInfo: options.authInfo } : {}),
          ...(options?.parsedBody !== undefined ? { parsedBody: options.parsedBody } : {}),
        }),
        aborted,
      ]);
    } finally {
      teardown();
    }
  }

  /** Express `/mcp` entry: runs the Node adapter inside this request's log/client/abort scope. */
  async handleRequest(req: ExpressRequest, res: ExpressResponse): Promise<void> {
    const clientId = deriveTrustedClientId(req) ?? 'http-client';
    const log = requestLogger(req, this.logger);
    // Tied to `res`'s `'close'` event until the response finishes, so this
    // signal aborts on client disconnect and on `closeAll()` (which aborts
    // every in-flight exchange's controller).
    const abort = new AbortController();
    const exchange: InFlightExchange = { abort };
    this.inFlight.add(exchange);

    const onClose = (): void => {
      if (!res.writableEnded) abort.abort();
    };
    res.once('close', onClose);
    try {
      await runInMcpHttpRequestScope({
        logger: log,
        clientId,
        signal: abort.signal,
        registerTransport: (close) => {
          exchange.closeTransport = close;
        },
      }, () => this.nodeHandler(req, res, req.body));
    } finally {
      res.removeListener('close', onClose);
      this.inFlight.delete(exchange);
    }
  }

  /** Aborts every in-flight MCP exchange. Called on process shutdown. */
  async closeAll(): Promise<void> {
    const exchanges = Array.from(this.inFlight);
    this.inFlight.clear();
    for (const exchange of exchanges) exchange.abort.abort();
    await Promise.all([
      this.composed.close(),
      ...exchanges.map(exchange => exchange.closeTransport?.() ?? Promise.resolve()),
    ]);
  }
}
