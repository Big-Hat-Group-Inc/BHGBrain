import { describe, it, expect } from 'vitest';
import { BrainError, ERROR_STATUS, forbidden, isErrorEnvelope } from './index.js';
import type { ErrorCode } from '../domain/types.js';

describe('errors (validate-http-origin-and-host task 1.2)', () => {
  it('maps every ErrorCode to an HTTP status, including FORBIDDEN -> 403', () => {
    const expected: Record<ErrorCode, number> = {
      INVALID_INPUT: 400,
      NOT_FOUND: 404,
      CONFLICT: 409,
      AUTH_REQUIRED: 401,
      FORBIDDEN: 403,
      RATE_LIMITED: 429,
      EMBEDDING_UNAVAILABLE: 503,
      INTERNAL: 500,
    };
    expect(ERROR_STATUS).toEqual(expected);
  });

  it('builds a non-retryable FORBIDDEN envelope via forbidden()', () => {
    const err = forbidden('Origin header is not allowed');
    expect(err).toBeInstanceOf(BrainError);
    expect(err.code).toBe('FORBIDDEN');
    expect(err.retryable).toBe(false);
    expect(ERROR_STATUS[err.code]).toBe(403);

    const envelope = err.toEnvelope();
    expect(envelope).toEqual({
      error: { code: 'FORBIDDEN', message: 'Origin header is not allowed', retryable: false },
    });
    expect(isErrorEnvelope(envelope)).toBe(true);
  });
});
