/**
 * Builds a fresh MCP `Server` wired to the shared tool/resource handlers.
 *
 * Both transports (stdio via `serveStdio` in `src/index.ts` and stateless
 * per-request HTTP in `src/transport/mcp-http.ts`) construct their `Server`
 * through this factory so behavior never drifts between them. On SDK v2 the
 * serving entries own the protocol era (`2026-07-28` modern or `2025`-era
 * legacy) and call this factory for each serving unit. See
 * `openspec/changes/adopt-mcp-sdk-v2`.
 */

import { randomUUID } from 'node:crypto';
import type pino from 'pino';
import {
  Server,
  ProtocolError,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import type {
  CacheHint,
  ProgressNotification,
  ServerContext,
  Tool,
} from '@modelcontextprotocol/server';

import type { ResourceHandler } from '../resources/index.js';
import { MCP_RESOURCE_DEFINITIONS, MCP_RESOURCE_TEMPLATES } from '../resources/index.js';
import { handleTool, type ToolContext, type ToolCallOptions } from '../tools/index.js';
import { getToolsForConfig } from '../tools/schemas.js';
import { MCP_PROMPT_DEFINITIONS, handleGetPrompt } from '../prompts/index.js';
import { buildToolCallResponse, isErrorEnvelope } from './mcp-response.js';
import { SERVER_INSTRUCTIONS } from './instructions.js';
import { getMcpHttpRequestScope } from './mcp-request-context.js';
import { toLogError } from '../health/logger.js';
import type { WriteResult, ErrorCode as DomainErrorCode } from '../domain/types.js';
import { PACKAGE_VERSION } from '../version.js';

// Single source of truth for the MCP `serverInfo.version` field, kept in
// sync with `package.json` via `src/version.ts`.
export const MCP_SERVER_VERSION = PACKAGE_VERSION;

/**
 * List/discovery results are identical for every caller and change only on
 * upgrade, so modern (`2026-07-28`) responses may cache them publicly for
 * five minutes. Anything returning memory content (`resources/read`, tool
 * results) keeps the SDK's conservative default (`private`, `0`) — see
 * adopt-mcp-sdk-v2 design.md Decision 8.
 */
const PUBLIC_LIST_CACHE_HINT: CacheHint = { cacheScope: 'public', ttlMs: 300_000 };

/**
 * Maps a classified `ErrorCode` (domain/types.ts) to the MCP protocol error
 * code that best conveys the same failure over `resources/read` — mirrors
 * the REST `ERROR_STATUS` mapping in src/errors/index.ts, targeting the MCP
 * SDK's `ProtocolErrorCode` enum instead of an HTTP status. Exported so the
 * `session-context` prompt handler maps resource-layer failures identically.
 *
 * `NOT_FOUND` maps to `InvalidParams`: the 2026-07-28 resources rule
 * requires a read of a resource that does not exist to be answered with
 * `-32602` and forbids the legacy `-32002`.
 */
export function mcpErrorCodeFor(code: DomainErrorCode): number {
  switch (code) {
    case 'INVALID_INPUT':
    case 'NOT_FOUND':
      return ProtocolErrorCode.InvalidParams;
    case 'AUTH_REQUIRED':
    case 'RATE_LIMITED':
    case 'CONFLICT':
    case 'EMBEDDING_UNAVAILABLE':
    case 'INTERNAL':
    default:
      return ProtocolErrorCode.InternalError;
  }
}

/**
 * `remember`'s handler returns `WriteResult | WriteResult[]` (single object
 * for one candidate, array when multi-candidate extraction splits content).
 * `structuredContent` must be an object, so a bare array is silently dropped
 * by `buildToolCallResponse` and no `outputSchema` can describe a union.
 * This normalizes a successful `remember` result to a stable
 * `{ results: WriteResult[] }` envelope on the MCP path only — the REST
 * `/tool/:name` endpoint and `handleRemember`'s return type are untouched.
 */
function normalizeRememberResult(toolName: string, result: unknown): unknown {
  if (toolName !== 'remember' || isErrorEnvelope(result)) {
    return result;
  }
  const results: WriteResult[] = Array.isArray(result)
    ? (result as WriteResult[])
    : [result as WriteResult];
  return { results };
}

/**
 * Options threading request correlation and protocol era into a built `Server`.
 */
export interface BuildMcpServerOptions {
  /**
   * Base logger for this server instance — a request-scoped child logger
   * (carrying `request_id`/`client_id`) for stateless HTTP (see
   * `src/transport/mcp-http.ts`), or the process-wide logger for stdio.
   * Defaults to the active HTTP request scope's logger, then `ctx.logger`.
   */
  logger?: pino.Logger;
  /** Trusted client identity (HTTP: derived socket/forwarded IP; stdio: unknown). Defaults to 'unknown'. */
  clientId?: string;
  /**
   * Declare the `resources.listChanged` capability. Only the stdio
   * transport passes `true`: it is the transport wired to deliver
   * `notifications/resources/list_changed` after a collection/category
   * mutation (see `src/transport/mcp-stdio.ts`). HTTP requests never see the
   * notification, so they declare `resources: {}`. Defaults to `false`.
   */
  resourceListChanged?: boolean;
}

function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return AbortSignal.any(present);
}

/**
 * Builds the `onProgress` hook for a `tools/call` request when (and only when)
 * the caller supplied `_meta.progressToken`. Notifications ride the request's
 * own response stream via `ctx.mcpReq.notify` (design.md Decision 7).
 */
function buildProgressNotifier(
  mcpCtx: ServerContext,
  logger?: pino.Logger,
): ToolCallOptions['onProgress'] {
  const progressToken = mcpCtx.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return undefined;

  return (p) => {
    if (mcpCtx.mcpReq.signal.aborted) return;
    const params: ProgressNotification['params'] = {
      progressToken,
      progress: p.completed,
      ...(p.total !== undefined ? { total: p.total } : {}),
      ...(p.message !== undefined ? { message: p.message } : {}),
    };
    void mcpCtx.mcpReq.notify({ method: 'notifications/progress', params }).catch((err: unknown) => {
      logger?.debug({ event: 'mcp_progress_notify_failed', err: toLogError(err) });
    });
  };
}

/**
 * Constructs a new MCP `Server` with method-string handlers registered for
 * `tools/list`, `tools/call`, `prompts/list`, `prompts/get`, `resources/list`,
 * `resources/templates/list` and `resources/read`. `initialize` (legacy era)
 * and `server/discover` (modern era) are answered by the SDK's `Server`
 * itself from the constructor's capabilities and instructions.
 */
export function buildMcpServer(ctx: ToolContext, resources: ResourceHandler, options?: BuildMcpServerOptions): Server {
  const httpScope = getMcpHttpRequestScope();
  const baseLogger = options?.logger ?? httpScope?.logger ?? ctx.logger;
  const clientId = options?.clientId ?? httpScope?.clientId ?? 'unknown';

  const server = new Server(
    { name: 'bhgbrain', version: MCP_SERVER_VERSION },
    {
      capabilities: {
        tools: {},
        resources: options?.resourceListChanged ? { listChanged: true } : {},
        prompts: {},
      },
      instructions: SERVER_INSTRUCTIONS,
      cacheHints: {
        'tools/list': PUBLIC_LIST_CACHE_HINT,
        'prompts/list': PUBLIC_LIST_CACHE_HINT,
        'resources/list': PUBLIC_LIST_CACHE_HINT,
        'resources/templates/list': PUBLIC_LIST_CACHE_HINT,
        'server/discover': PUBLIC_LIST_CACHE_HINT,
      },
    },
  );

  const exposedTools = getToolsForConfig(ctx.config);
  const exposedToolNames = new Set(exposedTools.map(t => t.name));

  server.setRequestHandler('tools/list', async () => ({
    // `McpToolDefinition` is BHGBrain's hand-written JSON Schema authoring
    // type (open `[key: string]: unknown` property bags); the SDK's `Tool`
    // models a closed recursive JSON-value union. The wire shape is validated
    // by a real SDK `Client.listTools()` in `src/tools/schemas.test.ts`.
    tools: exposedTools as unknown as Tool[],
  }));

  server.setRequestHandler('tools/call', async (request, mcpCtx) => {
    const { name, arguments: toolArgs } = request.params;
    // Unknown or withheld tool names are a protocol error (JSON-RPC -32602
    // InvalidParams), not a tool-execution failure — thrown before
    // `handleTool` so it never reaches `dispatch`'s REST-oriented `isError`
    // envelope path.
    if (!exposedToolNames.has(name)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }
    const callLogger = baseLogger?.child?.({ call_id: randomUUID() });
    const signal = combineAbortSignals(mcpCtx.mcpReq.signal, httpScope?.signal);
    const onProgress = buildProgressNotifier(mcpCtx, baseLogger);
    const result = await handleTool(ctx, name, toolArgs, clientId, callLogger, {
      caller: 'mcp',
      signal,
      onProgress,
    });
    return buildToolCallResponse(normalizeRememberResult(name, result));
  });

  server.setRequestHandler('prompts/list', async () => ({
    prompts: MCP_PROMPT_DEFINITIONS,
  }));

  server.setRequestHandler('prompts/get', async (request) => {
    const { name, arguments: promptArgs } = request.params;
    return handleGetPrompt(resources, name, promptArgs);
  });

  server.setRequestHandler('resources/list', async () => ({
    resources: MCP_RESOURCE_DEFINITIONS.map(r => ({
      uri: r.uri,
      name: r.name,
      description: r.description,
      mimeType: 'application/json',
    })),
  }));

  server.setRequestHandler('resources/templates/list', async () => ({
    resourceTemplates: MCP_RESOURCE_TEMPLATES.map(r => ({
      uriTemplate: r.uriTemplate,
      name: r.name,
      description: r.description,
      mimeType: 'application/json',
    })),
  }));

  server.setRequestHandler('resources/read', async (request) => {
    const { uri } = request.params;
    const result = await resources.handle(uri);
    // `ResourceHandler.handle` reports failures (unknown scheme, malformed
    // URI, not found, ...) by *returning* an error-envelope object rather
    // than throwing — surface that as a native MCP protocol error rather
    // than JSON-stringifying the envelope into `contents`.
    if (isErrorEnvelope(result)) {
      throw new ProtocolError(mcpErrorCodeFor(result.error.code), result.error.message);
    }
    return {
      contents: [{
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(result),
      }],
    };
  });

  return server;
}
