import { describe, it, expect, vi } from 'vitest';
import type { AccessToken, TokenCredential } from '@azure/identity';
import {
  EntraTokenProvider,
  DEFAULT_TOKEN_REFRESH_MARGIN_MS,
  createEntraTokenProvider,
  getEntraTokenProvider,
} from './token-provider.js';

const SCOPE = 'https://cognitiveservices.azure.com/.default';

/** Deterministic fake credential: serves the scripted steps in order. */
function fakeCredential(script: Array<AccessToken | Error>) {
  return {
    getToken: vi.fn(async (scope: string | string[]): Promise<AccessToken> => {
      const step = script.shift();
      if (step === undefined) throw new Error('fake credential exhausted');
      expect(scope).toBe(SCOPE);
      if (step instanceof Error) throw step;
      return step;
    }),
  } satisfies TokenCredential;
}

function accessToken(token: string, expiresOnTimestamp: number): AccessToken {
  return { token, expiresOnTimestamp };
}

describe('EntraTokenProvider', () => {
  it('fetches a token on first use and caches it until the refresh margin', async () => {
    let now = 1_000_000;
    const credential = fakeCredential([accessToken('token-a', now + 3_600_000)]);
    const provider = new EntraTokenProvider(credential, SCOPE, DEFAULT_TOKEN_REFRESH_MARGIN_MS, () => now);

    await expect(provider.getToken()).resolves.toBe('token-a');
    // Still valid, well inside the margin: served from cache, no new fetch.
    now += 60_000;
    await expect(provider.getToken()).resolves.toBe('token-a');
    expect(credential.getToken).toHaveBeenCalledTimes(1);
  });

  it('refreshes before the token expires, with no expired token served in between', async () => {
    let now = 1_000_000;
    const firstExpiry = now + 3_600_000;
    const credential = fakeCredential([
      accessToken('token-a', firstExpiry),
      accessToken('token-b', firstExpiry + 3_600_000),
    ]);
    const provider = new EntraTokenProvider(credential, SCOPE, 300_000, () => now);

    await expect(provider.getToken()).resolves.toBe('token-a');

    // One second before the margin window opens: old token still served, and
    // no request has failed or seen an expired credential.
    now = firstExpiry - 300_000 - 1_000;
    await expect(provider.getToken()).resolves.toBe('token-a');
    expect(credential.getToken).toHaveBeenCalledTimes(1);

    // Inside the margin: refresh happens while token-a is still valid; the
    // caller receives a fresh, unexpired token — the refresh lands before
    // expiry, not after a failure.
    now = firstExpiry - 300_000 + 1_000;
    await expect(provider.getToken()).resolves.toBe('token-b');
    expect(credential.getToken).toHaveBeenCalledTimes(2);

    // Past token-a's true expiry: token-b is served from cache, token-a is
    // never returned again.
    now = firstExpiry + 1_000;
    await expect(provider.getToken()).resolves.toBe('token-b');
    expect(credential.getToken).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent refreshes onto one credential call', async () => {
    let now = 1_000_000;
    const credential = fakeCredential([accessToken('token-a', now + 3_600_000)]);
    const provider = new EntraTokenProvider(credential, SCOPE, 300_000, () => now);

    const [first, second, third] = await Promise.all([
      provider.getToken(),
      provider.getToken(),
      provider.getToken(),
    ]);
    expect([first, second, third]).toEqual(['token-a', 'token-a', 'token-a']);
    expect(credential.getToken).toHaveBeenCalledTimes(1);
  });

  it('keeps the previous token cached when a refresh fails, and rejects', async () => {
    let now = 1_000_000;
    const firstExpiry = now + 3_600_000;
    const credential = fakeCredential([
      accessToken('token-a', firstExpiry),
      new Error('IMDS unreachable'),
      accessToken('token-b', firstExpiry + 3_600_000),
    ]);
    const provider = new EntraTokenProvider(credential, SCOPE, 300_000, () => now);

    await expect(provider.getToken()).resolves.toBe('token-a');

    // Inside the margin the first refresh attempt fails: the call rejects…
    now = firstExpiry - 300_000 + 1_000;
    await expect(provider.getToken()).rejects.toThrow('IMDS unreachable');
    // …but a retry (transient failures are expected) still gets a token
    // without ever surfacing an expired one, and the successful refresh is
    // cached again.
    await expect(provider.getToken()).resolves.toBe('token-b');
    now = firstExpiry + 1_000;
    await expect(provider.getToken()).resolves.toBe('token-b');
    expect(credential.getToken).toHaveBeenCalledTimes(3);
  });

  it('rejects when the credential returns no token', async () => {
    const credential = {
      getToken: vi.fn(async (): Promise<AccessToken | null> => null),
    } satisfies TokenCredential;
    const provider = new EntraTokenProvider(credential, SCOPE);

    await expect(provider.getToken()).rejects.toThrow('Entra credential returned an empty token');
  });

  it('requests the configured scope', async () => {
    let now = 1_000_000;
    const credential = fakeCredential([accessToken('token-a', now + 3_600_000)]);
    const provider = new EntraTokenProvider(credential, 'https://example.test/.default', 300_000, () => now);
    credential.getToken.mockImplementation(async (scope: string | string[]) => {
      expect(scope).toBe('https://example.test/.default');
      return accessToken('token-a', now + 3_600_000);
    });

    await expect(provider.getToken()).resolves.toBe('token-a');
  });
});

describe('createEntraTokenProvider / getEntraTokenProvider', () => {
  it('createEntraTokenProvider builds a working provider over ManagedIdentityCredential', () => {
    // No network: construction alone never contacts the identity endpoint,
    // and the provider shape is exercised by the class tests above.
    const provider = createEntraTokenProvider({ client_id: null, scope: SCOPE });
    expect(provider).toBeInstanceOf(EntraTokenProvider);
  });

  it('getEntraTokenProvider memoizes one provider per client_id|scope', () => {
    const a1 = getEntraTokenProvider({ client_id: null, scope: SCOPE });
    const a2 = getEntraTokenProvider({ client_id: null, scope: SCOPE });
    const b = getEntraTokenProvider({ client_id: '11111111-2222-3333-4444-555555555555', scope: SCOPE });
    const c = getEntraTokenProvider({ client_id: null, scope: 'https://other.example/.default' });

    expect(a1).toBe(a2);
    expect(getEntraTokenProvider({ client_id: null, scope: SCOPE })).toBe(a1);
    expect(b).not.toBe(a1);
    expect(c).not.toBe(a1);
  });
});
