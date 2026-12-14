import { AsyncLocalStorage } from 'node:async_hooks';
import type pino from 'pino';

/**
 * Per-HTTP-request context that `createMcpHandler`'s `McpRequestContext` does
 * not carry: its `requestInfo` is the web-standard `Request`, so the Express
 * request's server-generated `request_id` logger and trusted client id are
 * passed through `AsyncLocalStorage` instead (adopt-mcp-sdk-v2 design.md
 * Decision 3, spike answer 2).
 */
export interface McpHttpRequestScope {
  logger: pino.Logger;
  clientId: string;
  signal: AbortSignal;
  /** Registers a legacy per-request transport's close hook for `McpHttpHandler.closeAll()`. */
  registerTransport?: (close: () => Promise<void>) => void;
}

const httpRequestScope = new AsyncLocalStorage<McpHttpRequestScope>();

export function runInMcpHttpRequestScope<T>(scope: McpHttpRequestScope, fn: () => T): T {
  return httpRequestScope.run(scope, fn);
}

export function getMcpHttpRequestScope(): McpHttpRequestScope | undefined {
  return httpRequestScope.getStore();
}
