import { describe, it, expect } from 'vitest';
import {
  RememberInputSchema, RecallInputSchema, ForgetInputSchema,
  SearchInputSchema, TagInputSchema, CollectionsInputSchema,
  CollectionsListInputSchema, CategoryInputSchema, CategoryGetInputSchema,
  RevisionsInputSchema, RevisionsListInputSchema,
  ReviewInputSchema, ReviewListInputSchema,
  RelateInputSchema, RelateListInputSchema, FeedbackInputSchema,
} from './schemas.js';

describe('RememberInputSchema', () => {
  it('accepts valid minimal input', () => {
    const result = RememberInputSchema.parse({ content: 'hello world' });
    expect(result.content).toBe('hello world');
    expect(result.namespace).toBe('global');
    expect(result.collection).toBe('general');
    expect(result.source).toBe('cli');
    expect(result.tags).toEqual([]);
  });

  it('accepts full input', () => {
    const result = RememberInputSchema.parse({
      content: 'test',
      namespace: 'myns',
      collection: 'mycol',
      type: 'episodic',
      tags: ['tag1', 'tag2'],
      importance: 0.8,
      source: 'agent',
    });
    expect(result.type).toBe('episodic');
    expect(result.tags).toEqual(['tag1', 'tag2']);
  });

  it('rejects unknown fields', () => {
    expect(() => RememberInputSchema.parse({ content: 'x', unknown: true })).toThrow();
  });

  it('rejects invalid namespace', () => {
    expect(() => RememberInputSchema.parse({ content: 'x', namespace: 'has spaces!' })).toThrow();
  });

  it('rejects invalid type', () => {
    expect(() => RememberInputSchema.parse({ content: 'x', type: 'invalid' })).toThrow();
  });

  it('rejects content over 100000 chars', () => {
    expect(() => RememberInputSchema.parse({ content: 'x'.repeat(100001) })).toThrow();
  });

  it('rejects more than 20 tags', () => {
    const tags = Array.from({ length: 21 }, (_, i) => `tag${i}`);
    expect(() => RememberInputSchema.parse({ content: 'x', tags })).toThrow();
  });

  it('rejects invalid tag format', () => {
    expect(() => RememberInputSchema.parse({ content: 'x', tags: ['has spaces'] })).toThrow();
  });

  it('strips control characters from content', () => {
    const result = RememberInputSchema.parse({ content: 'hello\x00world' });
    expect(result.content).toBe('helloworld');
  });

  // add-memory-provenance-metadata, task 8.1
  it('accepts valid origin/confidence and defaults both to absent when omitted', () => {
    const withDefaults = RememberInputSchema.parse({ content: 'x' });
    expect(withDefaults.origin).toBeUndefined();
    expect(withDefaults.confidence).toBeUndefined();

    const result = RememberInputSchema.parse({
      content: 'x',
      origin: { session_id: 'sess-1', tool: 'claude-code', repo: 'BHGBrain', branch: 'main' },
      confidence: 0.9,
    });
    expect(result.origin).toEqual({ session_id: 'sess-1', tool: 'claude-code', repo: 'BHGBrain', branch: 'main' });
    expect(result.confidence).toBe(0.9);
  });

  it('accepts a partial origin object (all fields optional)', () => {
    const result = RememberInputSchema.parse({ content: 'x', origin: { tool: 'codex' } });
    expect(result.origin).toEqual({ tool: 'codex' });
  });

  it('rejects out-of-range confidence', () => {
    expect(() => RememberInputSchema.parse({ content: 'x', confidence: -0.1 })).toThrow();
    expect(() => RememberInputSchema.parse({ content: 'x', confidence: 1.1 })).toThrow();
  });

  it('rejects unknown origin keys (.strict())', () => {
    expect(() => RememberInputSchema.parse({ content: 'x', origin: { session_id: 'a', bogus: 'nope' } })).toThrow();
  });
});

describe('RecallInputSchema', () => {
  it('accepts valid input with defaults', () => {
    const result = RecallInputSchema.parse({ query: 'test query' });
    expect(result.limit).toBe(5);
    expect(result.min_score).toBe(0.6);
    expect(result.namespace).toBe('global');
  });

  it('rejects query over 500 chars', () => {
    expect(() => RecallInputSchema.parse({ query: 'x'.repeat(501) })).toThrow();
  });

  it('accepts after-only', () => {
    const result = RecallInputSchema.parse({ query: 'test', after: '2026-01-01T00:00:00Z' });
    expect(result.after).toBe('2026-01-01T00:00:00Z');
    expect(result.before).toBeUndefined();
  });

  it('accepts before-only', () => {
    const result = RecallInputSchema.parse({ query: 'test', before: '2026-01-01T00:00:00Z' });
    expect(result.before).toBe('2026-01-01T00:00:00Z');
    expect(result.after).toBeUndefined();
  });

  it('rejects after later than before', () => {
    expect(() => RecallInputSchema.parse({
      query: 'test', after: '2026-06-01T00:00:00Z', before: '2026-01-01T00:00:00Z',
    })).toThrow();
  });

  it('accepts after equal to before', () => {
    const result = RecallInputSchema.parse({
      query: 'test', after: '2026-01-01T00:00:00Z', before: '2026-01-01T00:00:00Z',
    });
    expect(result.after).toBe(result.before);
  });

  it('rejects a non-ISO-8601 timestamp', () => {
    expect(() => RecallInputSchema.parse({ query: 'test', after: '2026-01-01' })).toThrow();
    expect(() => RecallInputSchema.parse({ query: 'test', before: 'not-a-date' })).toThrow();
  });
});

describe('ForgetInputSchema', () => {
  it('accepts valid UUID', () => {
    const result = ForgetInputSchema.parse({ id: '550e8400-e29b-41d4-a716-446655440000' });
    expect(result.id).toBe('550e8400-e29b-41d4-a716-446655440000');
  });

  it('rejects non-UUID', () => {
    expect(() => ForgetInputSchema.parse({ id: 'not-a-uuid' })).toThrow();
  });
});

describe('SearchInputSchema', () => {
  it('defaults to hybrid mode', () => {
    const result = SearchInputSchema.parse({ query: 'test' });
    expect(result.mode).toBe('hybrid');
    expect(result.limit).toBe(10);
  });

  it('accepts all modes', () => {
    for (const mode of ['semantic', 'fulltext', 'hybrid']) {
      const result = SearchInputSchema.parse({ query: 'test', mode });
      expect(result.mode).toBe(mode);
    }
  });

  it('rejects limit > 50', () => {
    expect(() => SearchInputSchema.parse({ query: 'test', limit: 51 })).toThrow();
  });

  it('defaults include_archived to false', () => {
    const result = SearchInputSchema.parse({ query: 'test' });
    expect(result.include_archived).toBe(false);
  });

  it('accepts an explicit include_archived: true', () => {
    const result = SearchInputSchema.parse({ query: 'test', include_archived: true });
    expect(result.include_archived).toBe(true);
  });

  it('accepts after-only', () => {
    const result = SearchInputSchema.parse({ query: 'test', after: '2026-01-01T00:00:00Z' });
    expect(result.after).toBe('2026-01-01T00:00:00Z');
    expect(result.before).toBeUndefined();
  });

  it('accepts before-only', () => {
    const result = SearchInputSchema.parse({ query: 'test', before: '2026-01-01T00:00:00Z' });
    expect(result.before).toBe('2026-01-01T00:00:00Z');
    expect(result.after).toBeUndefined();
  });

  it('rejects after later than before', () => {
    expect(() => SearchInputSchema.parse({
      query: 'test', after: '2026-06-01T00:00:00Z', before: '2026-01-01T00:00:00Z',
    })).toThrow();
  });

  it('rejects a non-ISO-8601 timestamp', () => {
    expect(() => SearchInputSchema.parse({ query: 'test', after: '2026-01-01' })).toThrow();
  });
});

describe('TagInputSchema', () => {
  it('accepts add and remove arrays', () => {
    const result = TagInputSchema.parse({
      id: '550e8400-e29b-41d4-a716-446655440000',
      add: ['new-tag'],
      remove: ['old-tag'],
    });
    expect(result.add).toEqual(['new-tag']);
    expect(result.remove).toEqual(['old-tag']);
  });
});

describe('CollectionsInputSchema', () => {
  it('accepts write actions and rejects the moved list action', () => {
    for (const action of ['create', 'delete']) {
      expect(() => CollectionsInputSchema.parse({ action })).not.toThrow();
    }
    expect(() => CollectionsInputSchema.parse({ action: 'list' })).toThrow();
  });
});

describe('CategoryInputSchema', () => {
  it('accepts write actions and rejects the moved list/get actions', () => {
    for (const action of ['set', 'delete']) {
      expect(() => CategoryInputSchema.parse({ action })).not.toThrow();
    }
    for (const action of ['list', 'get']) {
      expect(() => CategoryInputSchema.parse({ action })).toThrow();
    }
  });

  it('accepts valid slot values', () => {
    for (const slot of ['company-values', 'architecture', 'coding-requirements', 'custom']) {
      expect(() => CategoryInputSchema.parse({ action: 'set', slot, name: 'test', content: 'test' })).not.toThrow();
    }
  });
});

describe('read-only tool input schemas (separate-read-and-write-tool-actions)', () => {
  const UUID = '550e8400-e29b-41d4-a716-446655440000';

  it('CollectionsListInputSchema defaults namespace and rejects extras', () => {
    expect(CollectionsListInputSchema.parse({})).toEqual({ namespace: 'global' });
    expect(CollectionsListInputSchema.parse({ namespace: 'team-a' })).toEqual({ namespace: 'team-a' });
    expect(() => CollectionsListInputSchema.parse({ action: 'list' })).toThrow();
  });

  it('CategoryGetInputSchema accepts an optional name and rejects extras', () => {
    expect(CategoryGetInputSchema.parse({})).toEqual({});
    expect(CategoryGetInputSchema.parse({ name: 'policy' })).toEqual({ name: 'policy' });
    expect(() => CategoryGetInputSchema.parse({ name: 'a.b' })).toThrow();
    expect(() => CategoryGetInputSchema.parse({ name: 'policy', action: 'get' })).toThrow();
  });

  it('RevisionsInputSchema accepts only revert and requires revision', () => {
    expect(RevisionsInputSchema.parse({ action: 'revert', id: UUID, revision: 1 }).action).toBe('revert');
    expect(() => RevisionsInputSchema.parse({ action: 'revert', id: UUID })).toThrow();
    expect(() => RevisionsInputSchema.parse({ action: 'list', id: UUID })).toThrow();
  });

  it('RevisionsListInputSchema requires a UUID id and rejects extras', () => {
    expect(RevisionsListInputSchema.parse({ id: UUID })).toEqual({ id: UUID });
    expect(() => RevisionsListInputSchema.parse({})).toThrow();
    expect(() => RevisionsListInputSchema.parse({ id: UUID, action: 'list' })).toThrow();
  });

  it('ReviewInputSchema accepts only keep/archive/restore and drops list-only fields', () => {
    for (const action of ['keep', 'archive', 'restore']) {
      expect(ReviewInputSchema.parse({ action, id: UUID }).action).toBe(action);
    }
    expect(() => ReviewInputSchema.parse({ action: 'list' })).toThrow();
    expect(() => ReviewInputSchema.parse({ action: 'keep', id: UUID, limit: 5 })).toThrow();
    expect(() => ReviewInputSchema.parse({ action: 'keep', id: UUID, namespace: 'global' })).toThrow();
  });

  it('ReviewListInputSchema applies defaults and rejects extras', () => {
    expect(ReviewListInputSchema.parse({})).toEqual({ days: 0, namespace: 'global', limit: 20 });
    expect(ReviewListInputSchema.parse({ days: 7, limit: 1, cursor: 'c' })).toEqual({
      days: 7, namespace: 'global', limit: 1, cursor: 'c',
    });
    expect(() => ReviewListInputSchema.parse({ limit: 101 })).toThrow();
    expect(() => ReviewListInputSchema.parse({ action: 'list' })).toThrow();
  });

  it('RelateInputSchema accepts only add/remove and drops list-only fields', () => {
    expect(RelateInputSchema.parse({ action: 'add', from_id: UUID, to_id: '550e8400-e29b-41d4-a716-446655440001', relation: 'refines' }).action).toBe('add');
    expect(RelateInputSchema.parse({ action: 'remove', from_id: UUID, to_id: '550e8400-e29b-41d4-a716-446655440001', relation: 'refines' }).action).toBe('remove');
    expect(() => RelateInputSchema.parse({ action: 'list', id: UUID })).toThrow();
    expect(() => RelateInputSchema.parse({ action: 'remove', from_id: UUID, to_id: '550e8400-e29b-41d4-a716-446655440001', relation: 'refines', direction: 'from' })).toThrow();
  });

  it('RelateListInputSchema requires id, defaults direction, and rejects extras', () => {
    expect(RelateListInputSchema.parse({ id: UUID })).toEqual({ id: UUID, direction: 'both' });
    expect(RelateListInputSchema.parse({ id: UUID, relation: 'refines', direction: 'from' })).toEqual({
      id: UUID, relation: 'refines', direction: 'from',
    });
    expect(() => RelateListInputSchema.parse({ id: UUID, action: 'list' })).toThrow();
  });
});

describe('FeedbackInputSchema', () => {
  const validId = '123e4567-e89b-12d3-a456-426614174000';

  it('accepts valid minimal input (id + useful only)', () => {
    const result = FeedbackInputSchema.parse({ id: validId, useful: true });
    expect(result.id).toBe(validId);
    expect(result.useful).toBe(true);
    expect(result.query).toBeUndefined();
    expect(result.score).toBeUndefined();
  });

  it('accepts full input with query and score', () => {
    const result = FeedbackInputSchema.parse({
      id: validId, useful: false, query: 'search text', score: 0.75,
    });
    expect(result.query).toBe('search text');
    expect(result.score).toBe(0.75);
  });

  it('rejects a non-UUID id', () => {
    expect(() => FeedbackInputSchema.parse({ id: 'not-a-uuid', useful: true })).toThrow();
  });

  it('rejects score outside [0,1]', () => {
    expect(() => FeedbackInputSchema.parse({ id: validId, useful: true, score: 1.5 })).toThrow();
    expect(() => FeedbackInputSchema.parse({ id: validId, useful: true, score: -0.1 })).toThrow();
  });

  it('rejects unknown keys', () => {
    expect(() => FeedbackInputSchema.parse({ id: validId, useful: true, extra: 'nope' })).toThrow();
  });

  it('rejects query over 500 chars', () => {
    const longQuery = 'a'.repeat(501);
    expect(() => FeedbackInputSchema.parse({ id: validId, useful: true, query: longQuery })).toThrow();
  });
});
