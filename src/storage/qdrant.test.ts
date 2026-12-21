import { describe, it, expect, vi } from 'vitest';
import type { Mock } from 'vitest';
import { QdrantStore } from './qdrant.js';
import { CircuitBreaker } from '../resilience/index.js';
import type { BrainConfig } from '../config/index.js';
import type { QdrantClient } from '@qdrant/js-client-rest';

// Bound to the real client's method signatures (rather than an independently
// declared structural shape) so that an upstream removal or signature change
// of `getCollections`/`query` fails `npm run lint` instead of leaving this
// suite green against a client the adapter can no longer actually call.
type MockClient = {
  getCollections: Mock<QdrantClient['getCollections']>;
  query: Mock<QdrantClient['query']>;
  getCollection?: Mock<QdrantClient['getCollection']>;
  createCollection?: Mock<QdrantClient['createCollection']>;
  createPayloadIndex?: Mock<QdrantClient['createPayloadIndex']>;
  upsert?: Mock<QdrantClient['upsert']>;
  deleteCollection?: Mock<QdrantClient['deleteCollection']>;
  scroll?: Mock<QdrantClient['scroll']>;
  delete?: Mock<QdrantClient['delete']>;
  retrieve?: Mock<QdrantClient['retrieve']>;
  batchUpdate?: Mock<QdrantClient['batchUpdate']>;
};

function createStore(
  client: MockClient,
  options?: {
    breaker?: CircuitBreaker;
    logger?: { warn: Mock; info?: Mock };
    metrics?: { setGauge: Mock; incCounter: Mock };
    fanout?: { max_collections: number; concurrency: number; per_target_limit?: number };
  },
): QdrantStore {
  const config = {
    embedding: { dimensions: 3 },
    qdrant: {
      mode: 'embedded',
      operation_timeout_ms: 10_000,
      health_timeout_ms: 3_000,
      fanout: { per_target_limit: 50, ...(options?.fanout ?? { max_collections: 25, concurrency: 5 }) },
    },
    defaults: { namespace: 'global', collection: 'general' },
  } as unknown as BrainConfig;
  const store = new QdrantStore(config, options?.breaker, options?.logger, options?.metrics as never);
  // Inject the mock transport for both the operational and health clients (no
  // breaker -> executeWithBreaker calls through). Tests that need to exercise
  // the two clients independently override `healthClient` again afterward.
  (store as unknown as { client: MockClient; healthClient: MockClient }).client = client;
  (store as unknown as { client: MockClient; healthClient: MockClient }).healthClient = client;
  return store;
}

describe('QdrantStore.search collection fan-out', () => {
  it('searches every collection in the namespace when none is specified', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({
        collections: [
          { name: 'bhgbrain_global_work' },
          { name: 'bhgbrain_global_general' },
          { name: 'bhgbrain_other_work' }, // different namespace — must be skipped
        ],
      })),
      query: vi.fn<QdrantClient['query']>(async (name: string) => {
        if (name === 'bhgbrain_global_work') {
          return { points: [{ id: 'w1', score: 0.9, version: 0, payload: { namespace: 'global' } }] };
        }
        if (name === 'bhgbrain_global_general') {
          return { points: [{ id: 'g1', score: 0.8, version: 0, payload: { namespace: 'global' } }] };
        }
        return { points: [{ id: 'other', score: 0.99, version: 0, payload: { namespace: 'other' } }] };
      }),
    };
    const store = createStore(client);

    const results = await store.search('global', undefined, [1, 2, 3], 10);

    // Both global collections searched, the foreign-namespace one untouched.
    const searched = client.query.mock.calls.map(c => c[0]);
    expect(searched).toEqual(expect.arrayContaining(['bhgbrain_global_work', 'bhgbrain_global_general']));
    expect(searched).not.toContain('bhgbrain_other_work');
    // Merged + sorted by score, no silent `general`-only fallback.
    expect(results.map(r => r.id)).toEqual(['w1', 'g1']);
  });

  it('returns empty without querying when the namespace has no collections', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({ collections: [{ name: 'bhgbrain_other_work' }] })),
      query: vi.fn<QdrantClient['query']>(),
    };
    const store = createStore(client);
    const results = await store.search('global', undefined, [1, 2, 3], 10);
    expect(results).toEqual([]);
    expect(client.query).not.toHaveBeenCalled();
  });

  it('searches only the named collection when one is specified', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({
        points: [{ id: 'w1', score: 0.9, version: 0, payload: { namespace: 'global' } }],
      })),
    };
    const store = createStore(client);
    const results = await store.search('global', 'work', [1, 2, 3], 10);
    expect(client.getCollections).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls[0]![0]).toBe('bhgbrain_global_work');
    expect(results.map(r => r.id)).toEqual(['w1']);
  });

  it('unwraps response.points into mapped id/score/payload results', async () => {
    // Regression guard: if the adapter forgot to unwrap `response.points` and
    // instead mapped over the raw `{ points: [...] }` response object, this
    // would silently degrade to an empty/undefined-id result instead of
    // throwing, which is exactly the failure mode this change closes.
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({
        points: [{ id: 'w1', score: 0.9, version: 0, payload: { namespace: 'global' } }],
      })),
    };
    const store = createStore(client);
    const results = await store.search('global', 'work', [1, 2, 3], 10);
    expect(results).toEqual([{ id: 'w1', score: 0.9, payload: { namespace: 'global' } }]);
  });
});

// bound-qdrant-http-runtime task 1.4: collectionless search caps how many
// collections it fans out to and how many of those run concurrently.
describe('QdrantStore.search bounded fan-out (bound-qdrant-http-runtime)', () => {
  it('never runs more than `fanout.concurrency` queries in flight at once', async () => {
    const collectionCount = 9;
    const collections = Array.from({ length: collectionCount }, (_, i) => ({ name: `bhgbrain_global_c${i}` }));
    let inFlight = 0;
    let maxInFlight = 0;
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({ collections })),
      query: vi.fn<QdrantClient['query']>(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight--;
        return { points: [] };
      }),
    };
    const store = createStore(client, { fanout: { max_collections: 25, concurrency: 3 } });

    await store.search('global', undefined, [1, 2, 3], 10);

    expect(client.query).toHaveBeenCalledTimes(collectionCount);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });

  it('deterministically truncates the target list beyond max_collections and reports the width', async () => {
    const collections = Array.from({ length: 8 }, (_, i) => ({ name: `bhgbrain_global_c${i}` }));
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({ collections })),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const setGauge = vi.fn();
    const incCounter = vi.fn();
    const warn = vi.fn();
    const store = createStore(client, {
      fanout: { max_collections: 3, concurrency: 5 },
      metrics: { setGauge, incCounter },
      logger: { warn },
    });

    await store.search('global', undefined, [1, 2, 3], 10);

    expect(client.query).toHaveBeenCalledTimes(3);
    expect(setGauge).toHaveBeenCalledWith('bhgbrain_qdrant_fanout_width', 3);
    expect(incCounter).toHaveBeenCalledWith('bhgbrain_qdrant_fanout_truncated_total');
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'qdrant_fanout_truncated' }));
  });

  it('clamps the per-collection query limit to fanout.per_target_limit while fanning out, but not for a single-collection search', async () => {
    const collections = [{ name: 'bhgbrain_global_a' }, { name: 'bhgbrain_global_b' }];
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({ collections })),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client, { fanout: { max_collections: 25, concurrency: 5, per_target_limit: 4 } });

    await store.search('global', undefined, [1, 2, 3], 100);

    for (const call of client.query.mock.calls) {
      expect((call[1] as { limit: number }).limit).toBe(4);
    }

    // A single explicit collection keeps the caller's full limit.
    const singleClient: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const singleStore = createStore(singleClient, { fanout: { max_collections: 25, concurrency: 5, per_target_limit: 4 } });
    await singleStore.search('global', 'work', [1, 2, 3], 100);
    expect((singleClient.query.mock.calls[0]![1] as { limit: number }).limit).toBe(100);
  });

  it('does not truncate or report fanout metrics for a single-collection search', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const setGauge = vi.fn();
    const incCounter = vi.fn();
    const store = createStore(client, {
      fanout: { max_collections: 1, concurrency: 1 },
      metrics: { setGauge, incCounter },
    });

    await store.search('global', 'work', [1, 2, 3], 10);

    expect(setGauge).not.toHaveBeenCalled();
    expect(incCounter).not.toHaveBeenCalled();
  });
});

describe('QdrantStore namespace/collection name encoding (slash safety)', () => {
  // fix-namespace-slash-collection-naming: `namespace` values may legally
  // contain `/` per the tool schema pattern (`^[a-zA-Z0-9/-]{1,200}$`), but a
  // raw `/` breaks Qdrant's REST client because the collection name is used
  // as a literal URL path segment (qdrant/qdrant-client#807). These guard the
  // fix's three required properties: it works, it can't collide two distinct
  // namespaces onto the same collection, and it can't make a short namespace
  // false-positive prefix-match a longer, related one during fan-out search.
  it('resolves a slash-containing namespace to a valid collection name on write', async () => {
    const upsert = vi.fn<QdrantClient['upsert']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => ({}) as never),
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex: vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never),
      upsert,
    };
    const store = createStore(client);

    await store.upsert('test/mcp-verify', 'general', 'id-1', [1, 2, 3], { content: 'x' });

    expect(upsert).toHaveBeenCalledWith(
      'bhgbrain_test.xmcp-verify_general',
      expect.objectContaining({ points: expect.any(Array) }),
    );
  });

  it('does not collide a literal-hyphen namespace with a slash-containing one', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);

    await store.searchSimilar('a-b', 'work', [1, 2, 3], 5);
    await store.searchSimilar('a/b', 'work', [1, 2, 3], 5);

    const [nameForLiteralHyphen, nameForSlash] = client.query.mock.calls.map(c => c[0]);
    expect(nameForLiteralHyphen).not.toBe(nameForSlash);
  });

  it('does not let a namespace false-positive prefix-match a longer, related namespace during fan-out', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({
        collections: [
          { name: 'bhgbrain_a_general' }, // namespace "a"
          { name: 'bhgbrain_a.xb_general' }, // namespace "a/b" — must stay distinct
        ],
      })),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);

    await store.search('a', undefined, [1, 2, 3], 10);

    const searched = client.query.mock.calls.map(c => c[0]);
    expect(searched).toContain('bhgbrain_a_general');
    expect(searched).not.toContain('bhgbrain_a.xb_general');
  });
});

describe('QdrantStore collection-name encoding (dot/slash collision safety)', () => {
  // fix-collection-name-collision: the namespace-slash fix above assumed raw
  // `collection` input could never contain the `.` substitution marker, but
  // `collection`'s schema (pre-fix) had no charset restriction — so
  // `collection: "a.b"` (literal dot) and `collection: "a/b"` (slash, encoded
  // to `.`) both resolved to the identical Qdrant collection name. The
  // encoder is now injective independent of schema (escapes literal `.`
  // before encoding `/`), verified directly here at the store layer.
  it('does not collide a literal-dot collection with a slash-containing one', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);

    await store.searchSimilar('global', 'a.b', [1, 2, 3], 5);
    await store.searchSimilar('global', 'a/b', [1, 2, 3], 5);

    const [nameForLiteralDot, nameForSlash] = client.query.mock.calls.map(c => c[0]);
    expect(nameForLiteralDot).not.toBe(nameForSlash);
  });

  it('does not collide a literal-slash-marker sequence with a doubled-dot escape', async () => {
    // Adversarial case for the escaping scheme itself: a collection value
    // containing the literal two-character sequence produced by escaping a
    // dot ("..") must not collide with one containing the literal sequence
    // produced by encoding a slash (".x").
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);

    await store.searchSimilar('global', 'a..b', [1, 2, 3], 5);
    await store.searchSimilar('global', 'a.xb', [1, 2, 3], 5);

    const [nameForDoubleDot, nameForDotX] = client.query.mock.calls.map(c => c[0]);
    expect(nameForDoubleDot).not.toBe(nameForDotX);
  });
});

describe('QdrantStore.search type/tags filter pushdown', () => {
  // push-down-recall-filters: type/tags filters are translated to a Qdrant
  // `must` clause so they narrow the candidate set inside the store, rather
  // than being discovered only after `limit` results are already spent.
  it('translates a type filter into a must-match clause', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);
    await store.search('global', 'work', [1, 2, 3], 10, { type: 'procedural' });
    const call = client.query.mock.calls[0]![1] as { filter?: { must: Array<Record<string, unknown>> } };
    expect(call.filter?.must).toEqual(expect.arrayContaining([
      { key: 'type', match: { value: 'procedural' } },
    ]));
  });

  it('translates a tags filter into a match-any clause', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);
    await store.search('global', 'work', [1, 2, 3], 10, { tags: ['urgent', 'billing'] });
    const call = client.query.mock.calls[0]![1] as { filter?: { must: Array<Record<string, unknown>> } };
    expect(call.filter?.must).toEqual(expect.arrayContaining([
      { key: 'tags', match: { any: ['urgent', 'billing'] } },
    ]));
  });

  it('omits type/tags clauses when no filter is provided', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);
    await store.search('global', 'work', [1, 2, 3], 10);
    const call = client.query.mock.calls[0]![1] as { filter?: { must: Array<Record<string, unknown>> } };
    const keys = call.filter?.must.map(m => m.key);
    expect(keys).not.toContain('type');
    expect(keys).not.toContain('tags');
  });
});

describe('QdrantStore.search created_at (after/before) filter pushdown', () => {
  // add-time-scoped-recall: after/before are translated to a Qdrant `must`
  // range clause on the created_at payload field so the store narrows the
  // candidate set instead of the caller discarding out-of-window results
  // after `limit` is already spent.
  it('translates an after-only bound into a range clause with gte only', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);
    await store.search('global', 'work', [1, 2, 3], 10, { after: '2026-01-01T00:00:00Z' });
    const call = client.query.mock.calls[0]![1] as { filter?: { must: Array<Record<string, unknown>> } };
    expect(call.filter?.must).toEqual(expect.arrayContaining([
      { key: 'created_at', range: { gte: '2026-01-01T00:00:00Z', lte: undefined } },
    ]));
  });

  it('translates a before-only bound into a range clause with lte only', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);
    await store.search('global', 'work', [1, 2, 3], 10, { before: '2026-06-01T00:00:00Z' });
    const call = client.query.mock.calls[0]![1] as { filter?: { must: Array<Record<string, unknown>> } };
    expect(call.filter?.must).toEqual(expect.arrayContaining([
      { key: 'created_at', range: { gte: undefined, lte: '2026-06-01T00:00:00Z' } },
    ]));
  });

  it('translates both bounds into a single range clause', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);
    await store.search('global', 'work', [1, 2, 3], 10, {
      after: '2026-01-01T00:00:00Z', before: '2026-06-01T00:00:00Z',
    });
    const call = client.query.mock.calls[0]![1] as { filter?: { must: Array<Record<string, unknown>> } };
    expect(call.filter?.must).toEqual(expect.arrayContaining([
      { key: 'created_at', range: { gte: '2026-01-01T00:00:00Z', lte: '2026-06-01T00:00:00Z' } },
    ]));
  });

  it('omits the created_at clause when neither bound is passed', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);
    await store.search('global', 'work', [1, 2, 3], 10);
    const call = client.query.mock.calls[0]![1] as { filter?: { must: Array<Record<string, unknown>> } };
    const keys = call.filter?.must.map(m => m.key);
    expect(keys).not.toContain('created_at');
  });
});

describe('QdrantStore.searchSimilar', () => {
  it('returns mapped results from a populated query response', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({
        points: [{ id: 'dup-1', score: 0.95, version: 0 }],
      })),
    };
    const store = createStore(client);
    const results = await store.searchSimilar('global', 'work', [1, 2, 3], 10);
    expect(results).toEqual([{ id: 'dup-1', score: 0.95 }]);
  });

  it('reports a genuinely empty result as no similar vectors', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);
    const results = await store.searchSimilar('global', 'work', [1, 2, 3], 10);
    expect(results).toEqual([]);
  });

  it('treats a missing collection as no similar vectors', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        const err = new Error('Collection `bhgbrain_global_work` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
    };
    const store = createStore(client);
    const results = await store.searchSimilar('global', 'work', [1, 2, 3], 10);
    expect(results).toEqual([]);
  });

  it('propagates a client failure instead of reporting no similar vectors', async () => {
    // A transport failure, auth failure, or a removed client method must not
    // be swallowed into "no near duplicates" — the write pipeline needs to
    // see this as a failed similarity check, not a novel write.
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        throw new TypeError('this.client.query is not a function');
      }),
    };
    const store = createStore(client);
    await expect(store.searchSimilar('global', 'work', [1, 2, 3], 10)).rejects.toThrow(
      'this.client.query is not a function',
    );
  });

  it('logs a warning when a genuine similarity-search failure occurs', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        throw new Error('transport failure');
      }),
    };
    const warn = vi.fn();
    const store = createStore(client, { logger: { warn } });
    await expect(store.searchSimilar('global', 'work', [1, 2, 3], 10)).rejects.toThrow('transport failure');
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'similarity_search_failed',
      namespace: 'global',
      collection: 'work',
      err: expect.objectContaining({ message: 'transport failure' }),
    }));
  });

  it('does not log when a missing collection is treated as no similar vectors', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        const err = new Error('Collection `bhgbrain_global_work` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
    };
    const warn = vi.fn();
    const store = createStore(client, { logger: { warn } });
    await store.searchSimilar('global', 'work', [1, 2, 3], 10);
    expect(warn).not.toHaveBeenCalled();
  });

  it('routes calls through the circuit breaker and reports an open circuit as a failure', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        throw new Error('transport failure');
      }),
    };
    const breaker = new CircuitBreaker({ failureThreshold: 1, openWindowMs: 60_000, halfOpenProbeCount: 1 });
    const store = createStore(client, { breaker });

    // First call trips the breaker (failureThreshold: 1).
    await expect(store.searchSimilar('global', 'work', [1, 2, 3], 10)).rejects.toThrow('transport failure');
    expect(breaker.getState()).toBe('open');

    // Second call must not reach the client at all - the open breaker short-circuits it.
    await expect(store.searchSimilar('global', 'work', [1, 2, 3], 10)).rejects.toThrow(
      'Qdrant circuit breaker is open',
    );
    expect(client.query).toHaveBeenCalledTimes(1);
  });
});

describe('QdrantStore.findNeighborsById', () => {
  // add-duplicate-cluster-consolidation: per-point ANN neighbor discovery for
  // the `consolidate list` action.
  it('queries by point id and excludes the self-hit from the mapped results', async () => {
    const query = vi.fn<QdrantClient['query']>(async () => ({
      points: [
        { id: 'p1', score: 1.0, version: 0 }, // self-hit at score 1.0
        { id: 'dup-1', score: 0.95, version: 0 },
        { id: 'dup-2', score: 0.91, version: 0 },
      ],
    }));
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query,
    };
    const store = createStore(client);

    const results = await store.findNeighborsById('global', 'work', 'p1', 20, 0.9);

    expect(results).toEqual([{ id: 'dup-1', score: 0.95 }, { id: 'dup-2', score: 0.91 }]);
    const call = query.mock.calls[0]!;
    expect(call[0]).toBe('bhgbrain_global_work');
    expect(call[1]).toEqual(expect.objectContaining({
      query: 'p1',
      limit: 21,
      score_threshold: 0.9,
      with_payload: false,
    }));
  });

  it('returns an empty array for a collection that has never been written to, not a thrown error', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        const err = new Error('Collection `bhgbrain_global_work` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
    };
    const store = createStore(client);
    const results = await store.findNeighborsById('global', 'work', 'p1', 20, 0.9);
    expect(results).toEqual([]);
  });

  it('propagates a genuine transport failure instead of reporting no neighbors', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        throw new Error('transport failure');
      }),
    };
    const store = createStore(client);
    await expect(store.findNeighborsById('global', 'work', 'p1', 20, 0.9)).rejects.toThrow('transport failure');
  });

  it('routes calls through the circuit breaker', async () => {
    const query = vi.fn<QdrantClient['query']>(async () => {
      throw new Error('transport failure');
    });
    const client: MockClient = { getCollections: vi.fn<QdrantClient['getCollections']>(), query };
    const breaker = new CircuitBreaker({ failureThreshold: 1, openWindowMs: 60_000, halfOpenProbeCount: 1 });
    const store = createStore(client, { breaker });

    await expect(store.findNeighborsById('global', 'work', 'p1', 20, 0.9)).rejects.toThrow('transport failure');
    expect(breaker.getState()).toBe('open');

    await expect(store.findNeighborsById('global', 'work', 'p1', 20, 0.9)).rejects.toThrow(
      'Qdrant circuit breaker is open',
    );
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('QdrantStore.ensureCollection device_id index migration', () => {
  // Regression guard: the index was originally created only inside the
  // collection-not-found branch, so a collection that already exists (the
  // post-upgrade multi-device Qdrant Cloud case) never got the device_id
  // index. It must now be ensured unconditionally.
  it('creates the device_id index when the collection already exists', async () => {
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => ({}) as never),
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
    };
    const store = createStore(client);

    await store.ensureCollection('global', 'general');

    expect(client.getCollection).toHaveBeenCalledTimes(1);
    expect(client.createCollection).not.toHaveBeenCalled();
    expect(createPayloadIndex).toHaveBeenCalledWith(
      'bhgbrain_global_general',
      { field_name: 'device_id', field_schema: 'keyword' },
    );
  });

  it('still creates the device_id index (plus the rest) when the collection is newly created', async () => {
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => {
        const err = new Error('Collection `bhgbrain_global_general` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
      createCollection: vi.fn<QdrantClient['createCollection']>(async () => ({}) as never),
      createPayloadIndex,
    };
    const store = createStore(client);

    await store.ensureCollection('global', 'general');

    expect(client.createCollection).toHaveBeenCalledTimes(1);
    const deviceIdCalls = createPayloadIndex.mock.calls.filter(c => c[1]?.field_name === 'device_id');
    expect(deviceIdCalls).toHaveLength(1);
  });

  it('is idempotent: tolerates an already-exists conflict from a repeat call', async () => {
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => {
      const err = new Error('Index already exists') as Error & { status?: number };
      err.status = 409;
      throw err;
    });
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => ({}) as never),
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
    };
    const store = createStore(client);

    await expect(store.ensureCollection('global', 'general')).resolves.toBeUndefined();
  });

  it('propagates a non-conflict failure from the device_id index call', async () => {
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => {
      throw new TypeError('this.client.createPayloadIndex is not a function');
    });
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => ({}) as never),
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
    };
    const store = createStore(client);

    await expect(store.ensureCollection('global', 'general')).rejects.toThrow(
      'this.client.createPayloadIndex is not a function',
    );
  });

  // harden-dual-store-mutations task 3.6: tags is the one keyword index used
  // for filtering by tag (RecallFilter.tags -> `{ key: 'tags', match: {
  // any: ... } }` in `search`), so it must be ensured the same unconditional
  // way as device_id/created_at above, not only on first collection creation.
  it('creates the tags keyword index when the collection already exists', async () => {
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => ({}) as never),
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
    };
    const store = createStore(client);

    await store.ensureCollection('global', 'general');

    expect(createPayloadIndex).toHaveBeenCalledWith(
      'bhgbrain_global_general',
      { field_name: 'tags', field_schema: 'keyword' },
    );
  });

  // harden-dual-store-mutations task 3.6 / design.md decision 6: a
  // collection is memoized as "ensured" only once the *entire*
  // REQUIRED_PAYLOAD_INDEXES sequence succeeds, so a call that fails partway
  // through must retry the full sequence (not just the missing index) on the
  // next use, and must converge (no further retry needed) once the retry
  // succeeds.
  it('retries the whole index sequence on the next call after a partial index-creation failure, and converges', async () => {
    let call = 0;
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async (_name, index) => {
      call++;
      // Fail the 4th index call (mid-sequence) on the first attempt only.
      if (call === 4) {
        throw new TypeError('transient index-service error');
      }
      return { field_name: index.field_name } as never;
    });
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => ({}) as never),
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
    };
    const store = createStore(client);

    // First call fails partway through the index sequence.
    await expect(store.ensureCollection('global', 'general')).rejects.toThrow('transient index-service error');
    const callsAfterFirstAttempt = createPayloadIndex.mock.calls.length;
    expect(callsAfterFirstAttempt).toBeGreaterThan(0);
    expect(callsAfterFirstAttempt).toBeLessThan(8); // fewer than every required index — it really did fail partway

    // The failed attempt must not have been memoized: the next call retries
    // the FULL sequence from scratch (getCollection is called again, not
    // skipped as an already-ensured collection).
    await store.ensureCollection('global', 'general');
    expect(client.getCollection).toHaveBeenCalledTimes(2);
    // Every required index was (re-)created on the successful retry.
    const fieldsOnRetry = createPayloadIndex.mock.calls.slice(callsAfterFirstAttempt).map(c => c[1]?.field_name);
    expect(fieldsOnRetry).toEqual(expect.arrayContaining([
      'namespace', 'type', 'tags', 'retention_tier', 'decay_eligible', 'expires_at', 'device_id', 'created_at',
    ]));

    // Now converged: a third call issues no further getCollection/index
    // calls at all (memoized).
    const totalCallsBeforeThirdAttempt = createPayloadIndex.mock.calls.length;
    await store.ensureCollection('global', 'general');
    expect(client.getCollection).toHaveBeenCalledTimes(2);
    expect(createPayloadIndex.mock.calls.length).toBe(totalCallsBeforeThirdAttempt);
  });
});

describe('QdrantStore.ensureCollection created_at datetime index migration', () => {
  // add-time-scoped-recall: same retroactive-indexing rationale as the
  // device_id migration above — collections created before this change
  // shipped still need the created_at datetime index applied.
  it('creates the created_at datetime index when the collection already exists', async () => {
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => ({}) as never),
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
    };
    const store = createStore(client);

    await store.ensureCollection('global', 'general');

    expect(createPayloadIndex).toHaveBeenCalledWith(
      'bhgbrain_global_general',
      { field_name: 'created_at', field_schema: 'datetime' },
    );
  });

  it('still creates the created_at index (plus the rest) when the collection is newly created', async () => {
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => {
        const err = new Error('Collection `bhgbrain_global_general` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
      createCollection: vi.fn<QdrantClient['createCollection']>(async () => ({}) as never),
      createPayloadIndex,
    };
    const store = createStore(client);

    await store.ensureCollection('global', 'general');

    const createdAtCalls = createPayloadIndex.mock.calls.filter(c => c[1]?.field_name === 'created_at');
    expect(createdAtCalls).toHaveLength(1);
    expect(createdAtCalls[0]![1]).toEqual({ field_name: 'created_at', field_schema: 'datetime' });
  });

  it('is idempotent: tolerates an already-exists conflict from a repeat call', async () => {
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => {
      const err = new Error('Index already exists') as Error & { status?: number };
      err.status = 409;
      throw err;
    });
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => ({}) as never),
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
    };
    const store = createStore(client);

    await expect(store.ensureCollection('global', 'general')).resolves.toBeUndefined();
  });
});

describe('QdrantStore ensured-collection memoization (cut-embedding-and-qdrant-round-trips)', () => {
  it('issues no getCollection/createPayloadIndex calls on a second upsert to the same collection', async () => {
    const getCollection = vi.fn<QdrantClient['getCollection']>(async () => ({}) as never);
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    const upsert = vi.fn<QdrantClient['upsert']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection,
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
      upsert,
    };
    const store = createStore(client);

    await store.upsert('global', 'general', 'id-1', [1, 2, 3], { content: 'a' });
    expect(getCollection).toHaveBeenCalledTimes(1);
    expect(createPayloadIndex).toHaveBeenCalledTimes(8); // every filterable field (collection already existed)

    await store.upsert('global', 'general', 'id-2', [4, 5, 6], { content: 'b' });

    // No further ensure round trips against the now-warm collection.
    expect(getCollection).toHaveBeenCalledTimes(1);
    expect(createPayloadIndex).toHaveBeenCalledTimes(8);
    expect(upsert).toHaveBeenCalledTimes(2);
  });

  it('re-ensures the collection after a local deleteCollection', async () => {
    const getCollection = vi.fn<QdrantClient['getCollection']>(async () => ({}) as never);
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    const upsert = vi.fn<QdrantClient['upsert']>(async () => ({}) as never);
    const deleteCollection = vi.fn<QdrantClient['deleteCollection']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection,
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
      upsert,
      deleteCollection,
    };
    const store = createStore(client);

    await store.upsert('global', 'general', 'id-1', [1, 2, 3], { content: 'a' });
    expect(getCollection).toHaveBeenCalledTimes(1);

    await store.deleteCollection('global', 'general');

    await store.upsert('global', 'general', 'id-2', [4, 5, 6], { content: 'b' });
    expect(getCollection).toHaveBeenCalledTimes(2);
  });

  it('a not-found during upsert invalidates the memo, re-ensures, and retries exactly once', async () => {
    const getCollection = vi.fn<QdrantClient['getCollection']>(async () => ({}) as never);
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    let upsertCalls = 0;
    const upsert = vi.fn<QdrantClient['upsert']>(async () => {
      upsertCalls++;
      if (upsertCalls === 2) {
        const err = new Error('Collection `bhgbrain_global_general` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }
      return {} as never;
    });
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection,
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
      upsert,
    };
    const store = createStore(client);

    // Warm the memo first (upsert call #1, succeeds).
    await store.upsert('global', 'general', 'id-1', [1, 2, 3], { content: 'a' });
    expect(getCollection).toHaveBeenCalledTimes(1);

    // Second upsert's first attempt (#2) hits a not-found — collection
    // deleted out from under this process — and must self-heal and retry.
    await store.upsert('global', 'general', 'id-2', [4, 5, 6], { content: 'b' });
    expect(getCollection).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenCalledTimes(3); // ok, 404, retry-ok
  });

  it('propagates a second not-found instead of retrying indefinitely', async () => {
    const getCollection = vi.fn<QdrantClient['getCollection']>(async () => ({}) as never);
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async () => ({}) as never);
    const upsert = vi.fn<QdrantClient['upsert']>(async () => {
      const err = new Error('Collection `bhgbrain_global_general` doesn\'t exist!') as Error & { status?: number };
      err.status = 404;
      throw err;
    });
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection,
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
      upsert,
    };
    const store = createStore(client);

    await expect(store.upsert('global', 'general', 'id-1', [1, 2, 3], { content: 'a' }))
      .rejects.toThrow('doesn\'t exist');
    expect(upsert).toHaveBeenCalledTimes(2); // one attempt + one self-heal retry, both 404
  });

  it('leaves the collection un-memoized when the ensure sequence fails partway', async () => {
    const getCollection = vi.fn<QdrantClient['getCollection']>(async () => ({}) as never);
    let deviceIdCallCount = 0;
    const createPayloadIndex = vi.fn<QdrantClient['createPayloadIndex']>(async (_name, opts) => {
      if (opts?.field_name === 'device_id') {
        deviceIdCallCount++;
        if (deviceIdCallCount === 1) {
          throw new TypeError('transport failure');
        }
      }
      return {} as never;
    });
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection,
      createCollection: vi.fn<QdrantClient['createCollection']>(),
      createPayloadIndex,
    };
    const store = createStore(client);

    await expect(store.ensureCollection('global', 'general')).rejects.toThrow('transport failure');
    expect(getCollection).toHaveBeenCalledTimes(1);

    // Un-memoized: the next call retries the full sequence, including
    // getCollection again.
    await store.ensureCollection('global', 'general');
    expect(getCollection).toHaveBeenCalledTimes(2);
  });
});

describe('QdrantStore.listAllCollections TTL cache (cut-embedding-and-qdrant-round-trips)', () => {
  it('issues one getCollections call for two namespace-wide searches within the TTL', async () => {
    const getCollections = vi.fn<QdrantClient['getCollections']>(async () => ({
      collections: [{ name: 'bhgbrain_global_work' }],
    }));
    const client: MockClient = {
      getCollections,
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);

    await store.search('global', undefined, [1, 2, 3], 10);
    await store.search('global', undefined, [1, 2, 3], 10);

    expect(getCollections).toHaveBeenCalledTimes(1);
  });

  it('forces a refetch after a local deleteCollection even within the TTL', async () => {
    const getCollections = vi.fn<QdrantClient['getCollections']>(async () => ({
      collections: [{ name: 'bhgbrain_global_work' }],
    }));
    const deleteCollection = vi.fn<QdrantClient['deleteCollection']>(async () => ({}) as never);
    const client: MockClient = {
      getCollections,
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
      deleteCollection,
    };
    const store = createStore(client);

    await store.search('global', undefined, [1, 2, 3], 10);
    await store.deleteCollection('global', 'work');
    await store.search('global', undefined, [1, 2, 3], 10);

    expect(getCollections).toHaveBeenCalledTimes(2);
  });

  it('forces a refetch once the TTL expires', async () => {
    vi.useFakeTimers();
    try {
      const getCollections = vi.fn<QdrantClient['getCollections']>(async () => ({
        collections: [{ name: 'bhgbrain_global_work' }],
      }));
      const client: MockClient = {
        getCollections,
        query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
      };
      const store = createStore(client);

      await store.search('global', undefined, [1, 2, 3], 10);
      await vi.advanceTimersByTimeAsync(5001);
      await store.search('global', undefined, [1, 2, 3], 10);

      expect(getCollections).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('QdrantStore.healthCheck', () => {
  // Regression guard for the 1.19 outage: the server was reachable
  // (`getCollections` succeeded) but every retrieval call threw. A probe
  // that only checks connectivity cannot detect this.
  it('reports unhealthy when the retrieval call throws even though the store is reachable', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({ collections: [] })),
      query: vi.fn<QdrantClient['query']>(async () => {
        throw new TypeError('this.client.query is not a function');
      }),
    };
    const store = createStore(client);

    await expect(store.healthCheck()).rejects.toThrow('this.client.query is not a function');
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it('reports healthy on a successful probe that returns zero results', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => ({ points: [] })),
    };
    const store = createStore(client);

    await expect(store.healthCheck()).resolves.toBe(true);
    // Bounded and side-effect free: a minimal limit, no payload hydration.
    const call = client.query.mock.calls[0]![1] as { limit: number; with_payload: boolean };
    expect(call.limit).toBe(1);
    expect(call.with_payload).toBe(false);
  });

  it('reports healthy when the probed collection does not exist yet', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        const err = new Error('Collection `bhgbrain_global_general` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
    };
    const store = createStore(client);

    await expect(store.healthCheck()).resolves.toBe(true);
  });

  // bound-qdrant-http-runtime task 1.3: only a confirmed missing collection
  // (a message that actually names what's missing) is idempotent — a bare
  // 404 from every endpoint on the route (wrong path, an ingress/proxy's own
  // error page) must surface as a real failure so health reports unhealthy
  // rather than "empty collection, all good".
  it('reports unhealthy (throws) on a route-wide 404 that does not name a missing collection', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(async () => {
        const err = new Error(
          'Unexpected Response: 404 (Not Found)\nRaw response content:\n<html><body>404 page not found</body></html>',
        );
        throw err;
      }),
    };
    const store = createStore(client);

    await expect(store.healthCheck()).rejects.toThrow('404');
  });

  // bound-qdrant-http-runtime task 1.1/2.1: the health probe uses its own
  // client instance (constructed with `qdrant.health_timeout_ms`), never the
  // operational `client`, and never routes through the breaker.
  it('probes through a dedicated health client, independent of the operational client and breaker', async () => {
    const operationalQuery = vi.fn<QdrantClient['query']>(async () => {
      throw new Error('operational client must not be used by healthCheck');
    });
    const healthQuery = vi.fn<QdrantClient['query']>(async () => ({ points: [] }));
    const breaker = new CircuitBreaker({ failureThreshold: 1, openWindowMs: 60_000, halfOpenProbeCount: 1 });
    const store = createStore(
      { getCollections: vi.fn<QdrantClient['getCollections']>(), query: operationalQuery },
      { breaker },
    );
    (store as unknown as { healthClient: MockClient }).healthClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: healthQuery,
    };

    await expect(store.healthCheck()).resolves.toBe(true);
    expect(healthQuery).toHaveBeenCalledTimes(1);
    expect(operationalQuery).not.toHaveBeenCalled();
    // The breaker never saw a call from healthCheck, so it stays closed even
    // though the operational client (unused here) would have failed.
    expect(breaker.getState()).toBe('closed');
  });
});

// bound-corpus-scale-workflows task 1.1: paged iterator with payload
// projection, optional vectors, stable cursors, and cancellation.
describe('QdrantStore.scrollAllPages', () => {
  function makeScrollMock(pages: Array<{ points: Array<{ id: string; payload?: Record<string, unknown> }>; next?: string }>) {
    let call = 0;
    return vi.fn<QdrantClient['scroll']>(async () => {
      const page = pages[call]!;
      call++;
      return {
        points: page.points.map(p => ({ id: p.id, payload: p.payload ?? {}, version: 0 })),
        next_page_offset: page.next,
      } as never;
    });
  }

  it('requests only the projected payload fields when payloadFields is given, and the full payload when omitted', async () => {
    const scroll = makeScrollMock([{ points: [{ id: 'p1' }] }]);
    const client: MockClient = { getCollections: vi.fn<QdrantClient['getCollections']>(), query: vi.fn<QdrantClient['query']>(), scroll };
    const store = createStore(client);

    for await (const _page of store.scrollAllPages('bhgbrain_global_general', { payloadFields: ['checksum', 'device_id'] })) { /* drain */ }

    expect(scroll.mock.calls[0]![1]).toEqual(expect.objectContaining({ with_payload: ['checksum', 'device_id'] }));
  });

  it('requests the full payload (with_payload: true) when no projection is given', async () => {
    const scroll = makeScrollMock([{ points: [{ id: 'p1' }] }]);
    const client: MockClient = { getCollections: vi.fn<QdrantClient['getCollections']>(), query: vi.fn<QdrantClient['query']>(), scroll };
    const store = createStore(client);

    for await (const _page of store.scrollAllPages('bhgbrain_global_general')) { /* drain */ }

    expect(scroll.mock.calls[0]![1]).toEqual(expect.objectContaining({ with_payload: true }));
  });

  it('yields one page at a time (never accumulates the whole collection) and threads next_page_offset as the resumption cursor', async () => {
    const scroll = makeScrollMock([
      { points: [{ id: 'p1' }, { id: 'p2' }], next: 'cursor-1' },
      { points: [{ id: 'p3' }], next: undefined },
    ]);
    const client: MockClient = { getCollections: vi.fn<QdrantClient['getCollections']>(), query: vi.fn<QdrantClient['query']>(), scroll };
    const store = createStore(client);

    const pages: Array<{ points: unknown[]; cursor: string | number | null; done: boolean }> = [];
    for await (const page of store.scrollAllPages('bhgbrain_global_general', { batchSize: 2 })) {
      pages.push(page);
    }

    expect(pages).toHaveLength(2);
    // First page carries only its own 2 points -- peak retained data per
    // yield stays bounded near one page, not the whole (3-point) collection.
    expect(pages[0]!.points).toHaveLength(2);
    expect(pages[0]!.cursor).toBe('cursor-1');
    expect(pages[0]!.done).toBe(false);
    expect(pages[1]!.points).toHaveLength(1);
    expect(pages[1]!.cursor).toBeNull();
    expect(pages[1]!.done).toBe(true);
    // The second server call resumed from the first call's cursor.
    expect(scroll.mock.calls[1]![1]).toEqual(expect.objectContaining({ offset: 'cursor-1' }));
  });

  it('resumes from an explicit starting cursor when one is passed in', async () => {
    const scroll = makeScrollMock([{ points: [{ id: 'p3' }] }]);
    const client: MockClient = { getCollections: vi.fn<QdrantClient['getCollections']>(), query: vi.fn<QdrantClient['query']>(), scroll };
    const store = createStore(client);

    for await (const _page of store.scrollAllPages('bhgbrain_global_general', { cursor: 'cursor-1' })) { /* drain */ }

    expect(scroll.mock.calls[0]![1]).toEqual(expect.objectContaining({ offset: 'cursor-1' }));
  });

  it('stops paging once isCancelled reports true, without requesting a further page', async () => {
    const scroll = makeScrollMock([
      { points: [{ id: 'p1' }], next: 'cursor-1' },
      { points: [{ id: 'p2' }], next: 'cursor-2' },
      { points: [{ id: 'p3' }], next: undefined },
    ]);
    const client: MockClient = { getCollections: vi.fn<QdrantClient['getCollections']>(), query: vi.fn<QdrantClient['query']>(), scroll };
    const store = createStore(client);

    let calls = 0;
    const pages: Array<{ points: unknown[]; cancelled: boolean; done: boolean }> = [];
    for await (const page of store.scrollAllPages('bhgbrain_global_general', { isCancelled: () => calls >= 1 })) {
      calls++;
      pages.push(page);
    }

    // First page fetched normally; isCancelled trips before a second server call.
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(pages).toHaveLength(2);
    expect(pages[0]!.cancelled).toBe(false);
    expect(pages[1]!).toEqual({ points: [], cursor: 'cursor-1', done: false, cancelled: true });
  });

  it('scrollCollectionPages resolves the namespace/collection to the internal name and yields nothing for a never-written collection', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      scroll: vi.fn<QdrantClient['scroll']>(async () => {
        const err = new Error('Collection `bhgbrain_global_work` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
    };
    const store = createStore(client);

    const pages: unknown[] = [];
    for await (const page of store.scrollCollectionPages('global', 'work')) {
      pages.push(page);
    }

    expect(pages).toEqual([]);
  });

  it('scrollCollectionPages propagates a genuine transport failure instead of silently yielding nothing', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      scroll: vi.fn<QdrantClient['scroll']>(async () => { throw new Error('transport failure'); }),
    };
    const store = createStore(client);

    const drain = async () => {
      for await (const _page of store.scrollCollectionPages('global', 'work')) { /* drain */ }
    };
    await expect(drain()).rejects.toThrow('transport failure');
  });
});

// bound-qdrant-http-runtime task 1.2: every operational method — cleanup
// (deleteMany), list (listAllCollections), scroll (scrollAllPages), collection
// info/delete, and snapshot creation — now contributes to the shared breaker,
// not just upsert/updatePayload/delete/compact/search.
describe('QdrantStore operational breaker coverage (bound-qdrant-http-runtime task 1.2)', () => {
  function failingBreaker(): CircuitBreaker {
    return new CircuitBreaker({ failureThreshold: 1, openWindowMs: 60_000, halfOpenProbeCount: 1 });
  }

  it('deleteMany opens the breaker on failure and short-circuits the next call', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      delete: vi.fn(async () => { throw new Error('transport failure'); }),
    };
    const breaker = failingBreaker();
    const store = createStore(client, { breaker });

    await expect(store.deleteMany('global', 'work', ['a'])).rejects.toThrow('transport failure');
    expect(breaker.getState()).toBe('open');
    await expect(store.deleteMany('global', 'work', ['b'])).rejects.toThrow('Qdrant circuit breaker is open');
    expect(client.delete).toHaveBeenCalledTimes(1);
  });

  it('listAllCollections opens the breaker on failure and short-circuits the next call', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => { throw new Error('transport failure'); }),
      query: vi.fn<QdrantClient['query']>(),
    };
    const breaker = failingBreaker();
    const store = createStore(client, { breaker });

    await expect(store.listAllCollections()).rejects.toThrow('transport failure');
    expect(breaker.getState()).toBe('open');
    await expect(store.listAllCollections()).rejects.toThrow('Qdrant circuit breaker is open');
    expect(client.getCollections).toHaveBeenCalledTimes(1);
  });

  it('scrollAllPages opens the breaker on failure and short-circuits the next call', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      scroll: vi.fn<QdrantClient['scroll']>(async () => { throw new Error('transport failure'); }),
    };
    const breaker = failingBreaker();
    const store = createStore(client, { breaker });

    const drainFirst = async () => {
      for await (const _page of store.scrollAllPages('bhgbrain_global_work')) { /* drain */ }
    };
    await expect(drainFirst()).rejects.toThrow('transport failure');
    expect(breaker.getState()).toBe('open');

    const drainSecond = async () => {
      for await (const _page of store.scrollAllPages('bhgbrain_global_work')) { /* drain */ }
    };
    await expect(drainSecond()).rejects.toThrow('Qdrant circuit breaker is open');
    expect(client.scroll).toHaveBeenCalledTimes(1);
  });

  it('getCollectionInfo opens the breaker on a genuine failure but returns null (not an open circuit) for a confirmed missing collection', async () => {
    const notFound: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => {
        const err = new Error('Collection `bhgbrain_global_work` doesn\'t exist!') as Error & { status?: number };
        err.status = 404;
        throw err;
      }),
    };
    const store = createStore(notFound);
    await expect(store.getCollectionInfo('global', 'work')).resolves.toBeNull();

    const failing: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async () => { throw new Error('transport failure'); }),
    };
    const breaker = failingBreaker();
    const failingStore = createStore(failing, { breaker });
    await expect(failingStore.getCollectionInfo('global', 'work')).rejects.toThrow('transport failure');
    expect(breaker.getState()).toBe('open');
  });

  it('getTotalManagedPointsCount sums points_count across every managed collection (task 3.2)', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({
        collections: [
          { name: 'bhgbrain_global_general' },
          { name: 'bhgbrain_global_work' },
          { name: 'other_namespace_prefix' }, // not bhgbrain_-prefixed — excluded by listAllCollections
        ],
      })),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async (name: string) => {
        const counts: Record<string, number> = { bhgbrain_global_general: 10, bhgbrain_global_work: 25 };
        return { points_count: counts[name] } as never;
      }),
    };
    const store = createStore(client);

    await expect(store.getTotalManagedPointsCount()).resolves.toBe(35);
  });

  it('getTotalManagedPointsCount tolerates one collection vanishing mid-count rather than failing the whole sum', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(async () => ({
        collections: [{ name: 'bhgbrain_global_general' }, { name: 'bhgbrain_global_gone' }],
      })),
      query: vi.fn<QdrantClient['query']>(),
      getCollection: vi.fn<QdrantClient['getCollection']>(async (name: string) => {
        if (name === 'bhgbrain_global_gone') {
          const err = new Error('doesn\'t exist!') as Error & { status?: number };
          err.status = 404;
          throw err;
        }
        return { points_count: 7 } as never;
      }),
    };
    const store = createStore(client);

    await expect(store.getTotalManagedPointsCount()).resolves.toBe(7);
  });

  it('deleteCollection opens the breaker on a genuine failure and short-circuits the next call', async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      deleteCollection: vi.fn(async () => { throw new Error('transport failure'); }),
    };
    const breaker = failingBreaker();
    const store = createStore(client, { breaker });

    await expect(store.deleteCollection('global', 'work')).rejects.toThrow('transport failure');
    expect(breaker.getState()).toBe('open');
    await expect(store.deleteCollection('global', 'work')).rejects.toThrow('Qdrant circuit breaker is open');
  });
});

// bound-qdrant-http-runtime task 1.1: a stalled (accepts the connection, never
// responds) endpoint must abort within the configured client-side deadline —
// exercised against a real HTTP server and a real QdrantStore/QdrantClient,
// not a mock, since the abort behavior lives in the client's own transport
// layer (AbortController wired to the constructor's `timeout` option).
describe('QdrantStore operational/health timeouts against a stalled endpoint (bound-qdrant-http-runtime task 1.1)', () => {
  async function withStalledServer<T>(fn: (url: string) => Promise<T>): Promise<T> {
    const { createServer } = await import('node:http');
    const server = createServer(() => { /* never respond — connection stays open */ });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      return await fn(`http://127.0.0.1:${port}`);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  it('aborts an operational call within qdrant.operation_timeout_ms', async () => {
    await withStalledServer(async (url) => {
      const config = {
        embedding: { dimensions: 3 },
        qdrant: {
          mode: 'external',
          external_url: url,
          api_key_env: null,
          operation_timeout_ms: 250,
          health_timeout_ms: 150,
          fanout: { max_collections: 25, concurrency: 5, per_target_limit: 50 },
        },
        defaults: { namespace: 'global', collection: 'general' },
      } as unknown as BrainConfig;
      const store = new QdrantStore(config);

      const start = Date.now();
      await expect(store.listAllCollections()).rejects.toThrow();
      expect(Date.now() - start).toBeLessThan(2000);
    });
  }, 10_000);

  it('aborts the health probe within the shorter qdrant.health_timeout_ms', async () => {
    await withStalledServer(async (url) => {
      const config = {
        embedding: { dimensions: 3 },
        qdrant: {
          mode: 'external',
          external_url: url,
          api_key_env: null,
          operation_timeout_ms: 5000,
          health_timeout_ms: 150,
          fanout: { max_collections: 25, concurrency: 5, per_target_limit: 50 },
        },
        defaults: { namespace: 'global', collection: 'general' },
      } as unknown as BrainConfig;
      const store = new QdrantStore(config);

      const start = Date.now();
      await expect(store.healthCheck()).rejects.toThrow();
      // Bounded by the short health timeout, not the much longer operation timeout.
      expect(Date.now() - start).toBeLessThan(2000);
    });
  }, 10_000);
});

// fix-non-default-collection-writes (BIG-928): every test above that covers a
// missing collection fakes the error as a plain `Error` whose *message* says
// "doesn't exist". The real `@qdrant/js-client-rest` never produces that: a
// non-2xx response surfaces as the fetcher's `ApiError`, whose `message` is
// only the HTTP status text ("Not Found") and whose Qdrant explanation lives
// in `data.status.error`. These tests drive the *real* client against a
// minimal in-process Qdrant stand-in so the adapter's error classification is
// checked against the shape production actually sees.
describe('QdrantStore against the real client (fix-non-default-collection-writes)', () => {
  interface FakeQdrantOptions {
    /** Respond to every request with this raw 404 body instead of emulating Qdrant (a proxy/ingress 404). */
    routeWide404Body?: string;
    /** Respond to every request with a Qdrant-style JSON 404 that names only the request path (a misrouted endpoint). */
    endpointJson404?: boolean;
  }

  async function withFakeQdrant<T>(
    fn: (url: string, collections: Set<string>) => Promise<T>,
    options: FakeQdrantOptions = {},
  ): Promise<T> {
    const { createServer } = await import('node:http');
    const collections = new Set<string>();
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => {
        const send = (status: number, payload: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const ok = (result: unknown): void => send(200, { result, status: 'ok', time: 0.0001 });

        if (options.routeWide404Body !== undefined) {
          res.writeHead(404, { 'content-type': 'text/html' });
          res.end(options.routeWide404Body);
          return;
        }

        if (options.endpointJson404) {
          send(404, { status: { error: `Not found: ${new URL(req.url ?? '/', 'http://localhost').pathname}` }, time: 0 });
          return;
        }

        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname === '/') {
          ok(undefined);
          return;
        }
        const match = /^\/collections\/([^/]+)(\/.*)?$/.exec(url.pathname);
        if (!match) {
          send(404, { status: { error: `Not found: ${url.pathname}` }, time: 0 });
          return;
        }
        const name = decodeURIComponent(match[1]!);
        const rest = match[2] ?? '';
        const missing = (): void => send(404, {
          status: { error: `Not found: Collection \`${name}\` doesn't exist!` },
          time: 0.0001,
        });

        if (rest === '' && req.method === 'PUT') {
          collections.add(name);
          ok(true);
          return;
        }
        if (!collections.has(name)) {
          missing();
          return;
        }
        if (rest === '' && req.method === 'GET') {
          ok({ status: 'green', points_count: 0, config: {} });
        } else if (rest === '/index') {
          ok({ operation_id: 1, status: 'completed' });
        } else if (rest === '/points') {
          ok({ operation_id: 1, status: 'completed' });
        } else if (rest === '/points/query') {
          ok({ points: [] });
        } else {
          send(404, { status: { error: `Not found: ${url.pathname}` }, time: 0 });
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      return await fn(`http://127.0.0.1:${port}`, collections);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  function realClientStore(url: string, logger?: { warn: Mock }): QdrantStore {
    const config = {
      embedding: { dimensions: 3 },
      qdrant: {
        mode: 'external',
        external_url: url,
        api_key_env: null,
        operation_timeout_ms: 5000,
        health_timeout_ms: 2000,
        fanout: { max_collections: 25, concurrency: 5, per_target_limit: 50 },
      },
      defaults: { namespace: 'global', collection: 'general' },
    } as unknown as BrainConfig;
    return new QdrantStore(config, undefined, logger);
  }

  it.each([
    ['a new namespace without a slash', 'profile', 'general'],
    ['a new namespace with a slash', 'projects/shipwin32', 'general'],
    ['a new collection in the default namespace', 'global', 'diagnostic'],
  ])('treats a missing collection as no near-duplicates for %s', async (_label, namespace, collection) => {
    await withFakeQdrant(async (url) => {
      const warn = vi.fn();
      const store = realClientStore(url, { warn });
      await expect(store.searchSimilar(namespace, collection, [1, 0, 0], 5)).resolves.toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    });
  }, 10_000);

  it('completes the remember sequence (dedup check, then first upsert) into a collection that does not exist yet', async () => {
    await withFakeQdrant(async (url, collections) => {
      const store = realClientStore(url);
      // Pipeline order: similarity check first, then the write.
      await expect(store.searchSimilar('profile', 'general', [1, 0, 0], 5)).resolves.toEqual([]);
      await expect(store.upsert('profile', 'general', '00000000-0000-4000-8000-000000000001', [1, 0, 0], {}))
        .resolves.toBeUndefined();
      expect(collections.has('bhgbrain_profile_general')).toBe(true);
      // Once created, the collection is queryable normally.
      await expect(store.searchSimilar('profile', 'general', [1, 0, 0], 5)).resolves.toEqual([]);
    });
  }, 10_000);

  it('reports healthy when the probed default collection does not exist yet', async () => {
    await withFakeQdrant(async (url) => {
      const store = realClientStore(url);
      await expect(store.healthCheck()).resolves.toBe(true);
    });
  }, 10_000);

  it('returns no results from an explicit-collection search of a missing collection', async () => {
    await withFakeQdrant(async (url) => {
      const store = realClientStore(url);
      await expect(store.search('profile', 'general', [1, 0, 0], 5)).resolves.toEqual([]);
    });
  }, 10_000);

  // bound-qdrant-http-runtime task 1.3 must still hold with the real client: a
  // 404 whose body does not name a missing Qdrant collection/point (a proxy or
  // ingress error page, a wrong base URL) is a real failure, not "empty".
  it('still propagates a route-wide 404 that does not come from Qdrant', async () => {
    await withFakeQdrant(async (url) => {
      const store = realClientStore(url, { warn: vi.fn() });
      await expect(store.searchSimilar('profile', 'general', [1, 0, 0], 5)).rejects.toMatchObject({ status: 404 });
      await expect(store.healthCheck()).rejects.toMatchObject({ status: 404 });
    }, { routeWide404Body: '<html><body>404 page not found</body></html>' });
  }, 10_000);

  // PR #24 review: a JSON 404 whose text only names the request path
  // ("Not found: /collections/<name>/points/query") contains the words "not
  // found" and "collection" but does not say a collection is missing. It must
  // still fail, or a misrouted query endpoint would silently disable dedup.
  it('still propagates an endpoint-level JSON 404 that only names the request path', async () => {
    await withFakeQdrant(async (url) => {
      const store = realClientStore(url, { warn: vi.fn() });
      await expect(store.searchSimilar('global', 'general', [1, 0, 0], 5)).rejects.toMatchObject({ status: 404 });
      await expect(store.search('global', 'general', [1, 0, 0], 5)).rejects.toMatchObject({ status: 404 });
      await expect(store.healthCheck()).rejects.toMatchObject({ status: 404 });
    }, { endpointJson404: true });
  }, 10_000);

  it("treats Qdrant's missing-point 404 as an idempotent delete", async () => {
    const client: MockClient = {
      getCollections: vi.fn<QdrantClient['getCollections']>(),
      query: vi.fn<QdrantClient['query']>(),
      delete: vi.fn<QdrantClient['delete']>(async () => {
        throw Object.assign(new Error('Not Found'), {
          status: 404,
          data: { status: { error: 'Not found: No point with id 00000000-0000-4000-8000-000000000001 found' } },
        });
      }),
    };
    const store = createStore(client);
    await expect(store.delete('global', 'general', '00000000-0000-4000-8000-000000000001')).resolves.toBeUndefined();
  });
});

describe('QdrantStore payload refresh calls (refresh-vector-payload-after-reads)', () => {
  const client = (overrides: Partial<MockClient>): MockClient => ({
    getCollections: vi.fn<QdrantClient['getCollections']>(),
    query: vi.fn<QdrantClient['query']>(),
    ...overrides,
  });

  it('getVectorStamps asks for the two stamp fields only, and leaves out what is not there', async () => {
    const retrieve = vi.fn<QdrantClient['retrieve']>(async () => [
      { id: 'a', payload: { checksum: 'sum-a', embedding_model: 'openai/x@3' } },
      { id: 'b', payload: {} },
    ]);
    const store = createStore(client({ retrieve }));
    const stamps = await store.getVectorStamps('global', 'work', ['a', 'b', 'c']);
    expect(retrieve).toHaveBeenCalledWith(expect.stringContaining('work'), {
      ids: ['a', 'b', 'c'], with_payload: ['checksum', 'embedding_model'], with_vector: false,
    });
    expect([...stamps]).toEqual([
      ['a', { checksum: 'sum-a', embeddingModel: 'openai/x@3' }],
      ['b', { checksum: null, embeddingModel: null }],
    ]);
  });

  it('getVectorStamps finds nothing in a collection that does not exist, but does not hide other failures', async () => {
    const retrieve = vi.fn<QdrantClient['retrieve']>()
      .mockRejectedValueOnce(Object.assign(new Error('Not Found'), {
        status: 404, data: { status: { error: "Not found: Collection `x` doesn't exist!" } },
      }))
      .mockRejectedValueOnce(new Error('transport failure'));
    const store = createStore(client({ retrieve }));
    await expect(store.getVectorStamps('global', 'work', ['a'])).resolves.toEqual(new Map());
    await expect(store.getVectorStamps('global', 'work', ['a'])).rejects.toThrow('transport failure');
  });

  it('updatePayloads sends one request that merges into each point', async () => {
    const batchUpdate = vi.fn<QdrantClient['batchUpdate']>(async () => []);
    const store = createStore(client({ batchUpdate }));
    await store.updatePayloads('global', 'work', [
      { id: 'a', payload: { expires_at: 1 } },
      { id: 'b', payload: { expires_at: null } },
    ]);
    expect(batchUpdate).toHaveBeenCalledTimes(1);
    expect(batchUpdate).toHaveBeenCalledWith(expect.stringContaining('work'), {
      wait: true,
      operations: [
        { set_payload: { payload: { expires_at: 1, namespace: 'global' }, points: ['a'] } },
        { set_payload: { payload: { expires_at: null, namespace: 'global' }, points: ['b'] } },
      ],
    });
  });

  it('asks the server nothing for an empty list', async () => {
    const retrieve = vi.fn<QdrantClient['retrieve']>();
    const batchUpdate = vi.fn<QdrantClient['batchUpdate']>();
    const store = createStore(client({ retrieve, batchUpdate }));
    expect(await store.getVectorStamps('global', 'work', [])).toEqual(new Map());
    await store.updatePayloads('global', 'work', []);
    expect(retrieve).not.toHaveBeenCalled();
    expect(batchUpdate).not.toHaveBeenCalled();
  });

  it('both count toward the circuit breaker', async () => {
    const failing = (): CircuitBreaker => new CircuitBreaker({ failureThreshold: 1, openWindowMs: 60_000, halfOpenProbeCount: 1 });
    const down = async (): Promise<never> => { throw new Error('transport failure'); };
    const read = createStore(client({ retrieve: vi.fn<QdrantClient['retrieve']>(down) }), { breaker: failing() });
    await expect(read.getVectorStamps('global', 'work', ['a'])).rejects.toThrow('transport failure');
    await expect(read.getVectorStamps('global', 'work', ['a'])).rejects.toThrow('Qdrant circuit breaker is open');
    const write = createStore(client({ batchUpdate: vi.fn<QdrantClient['batchUpdate']>(down) }), { breaker: failing() });
    await expect(write.updatePayloads('global', 'work', [{ id: 'a', payload: {} }])).rejects.toThrow('transport failure');
    await expect(write.updatePayloads('global', 'work', [{ id: 'a', payload: {} }])).rejects.toThrow('Qdrant circuit breaker is open');
  });
});
