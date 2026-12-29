import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { MCP_TOOL_DEFINITIONS, MCP_TOOL_NAMES, getToolsForConfig } from './schemas.js';
import { handleTool, type ToolContext } from './index.js';
import { buildMcpServer } from '../transport/mcp-server.js';
import { SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_MAX_CHARS } from '../transport/instructions.js';
import type { ResourceHandler } from '../resources/index.js';
import { StorageManager } from '../storage/index.js';
import { SqliteStore } from '../storage/sqlite.js';
import type { QdrantStore, ScrollPageOptions, ScrollPageResult } from '../storage/qdrant.js';
import type { EmbeddingProvider } from '../embedding/index.js';
import { WritePipeline } from '../pipeline/index.js';
import type { ExtractionProvider } from '../pipeline/extraction.js';
import { SearchService } from '../search/index.js';
import { cosineSimilarity } from '../search/similarity.js';
import { BackupService } from '../backup/index.js';
import type { HealthService } from '../health/index.js';
import type { MetricsCollector } from '../health/metrics.js';
import { loadFileConfig, deriveRuntimeConfig, type BrainConfig } from '../config/index.js';
import type { RecallFilter } from '../domain/types.js';
import type pino from 'pino';

function bareCtx(): ToolContext {
  return {
    config: {} as ToolContext['config'],
    storage: {} as StorageManager,
    embedding: {} as EmbeddingProvider,
    pipeline: {} as WritePipeline,
    search: {} as SearchService,
    backup: {} as BackupService,
    health: {} as HealthService,
    metrics: { incCounter: vi.fn(), recordHistogram: vi.fn(), setGauge: vi.fn() } as unknown as MetricsCollector,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as pino.Logger,
  };
}

describe('MCP_TOOL_DEFINITIONS (task 2.1)', () => {
  it('has exactly 21 tools', () => {
    expect(MCP_TOOL_DEFINITIONS).toHaveLength(21);
  });

  it('every tool has a non-empty title and an annotations block', () => {
    for (const tool of MCP_TOOL_DEFINITIONS) {
      expect(tool.title, `${tool.name} is missing a title`).toBeTruthy();
      expect(tool.annotations, `${tool.name} is missing annotations`).toBeDefined();
      expect(tool.annotations.openWorldHint).toBe(false);
    }
  });

  it('read-only tools are readOnlyHint and omit destructive/idempotent hints', () => {
    for (const name of ['recall', 'search', 'collections_list', 'category_get', 'revisions_list', 'review_list', 'relate_list']) {
      const tool = MCP_TOOL_DEFINITIONS.find(t => t.name === name)!;
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect('destructiveHint' in tool.annotations).toBe(false);
      expect('idempotentHint' in tool.annotations).toBe(false);
    }
  });

  it('write tools that can permanently remove or overwrite stored content declare destructiveHint: true', () => {
    for (const name of ['remember', 'import', 'forget', 'collections', 'category', 'backup', 'revisions', 'review', 'bootstrap', 'consolidate']) {
      const tool = MCP_TOOL_DEFINITIONS.find(t => t.name === name)!;
      expect(tool.annotations.destructiveHint, `${name} should be destructiveHint: true`).toBe(true);
    }
  });

  it('every tool declares an outputSchema with root type "object", and no schema anywhere uses oneOf', () => {
    const containsOneOf = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.some(containsOneOf);
      if (value !== null && typeof value === 'object') {
        return Object.entries(value).some(([key, child]) => key === 'oneOf' || containsOneOf(child));
      }
      return false;
    };

    for (const config of [undefined, { security: { expose_admin_tools: true } }]) {
      const tools = getToolsForConfig(config);
      expect(tools).toHaveLength(config?.security?.expose_admin_tools ? 21 : 20);
      for (const tool of tools) {
        expect(tool.outputSchema, `${tool.name} should declare outputSchema`).toBeDefined();
        expect(tool.outputSchema?.type, `${tool.name} outputSchema root type`).toBe('object');
        expect(containsOneOf(tool.outputSchema), `${tool.name} outputSchema must not use oneOf`).toBe(false);
      }
    }
  });

  it('every tool description is 80..600 characters and names every action (or repair mode) value', () => {
    for (const config of [undefined, { security: { expose_admin_tools: true } }]) {
      for (const tool of getToolsForConfig(config)) {
        expect(tool.description.length, `${tool.name} description too short`).toBeGreaterThanOrEqual(80);
        expect(tool.description.length, `${tool.name} description too long`).toBeLessThanOrEqual(600);
        const actions = tool.inputSchema.properties.action?.enum
          ?? (tool.name === 'repair' ? tool.inputSchema.properties.mode?.enum : undefined);
        for (const action of actions ?? []) {
          expect(tool.description, `${tool.name} description must name "${action}"`).toContain(action);
        }
      }
    }
  });

  it('recall and search descriptions each name the other tool and when to prefer it', () => {
    const recall = MCP_TOOL_DEFINITIONS.find(t => t.name === 'recall')!;
    const search = MCP_TOOL_DEFINITIONS.find(t => t.name === 'search')!;
    expect(recall.description).toContain('search');
    expect(search.description).toContain('recall');
  });

  // add-server-instructions-and-tool-metadata tasks 1.1 / 5.1:
  // Pre-change baseline on this branch (after merging BIG-1267's 21 tools,
  // before BIG-1265's descriptions/output schemas):
  //   default (expose_admin_tools off): 24,701 chars -> ceiling 61,752 (2.5x)
  //   admin on (expose_admin_tools on): 26,283 chars -> ceiling 65,707 (2.5x)
  // Post-change serialized size:
  //   default (expose_admin_tools off): 37,835 chars
  //   admin on (expose_admin_tools on): 41,372 chars
  it('keeps the serialized tools/list result under 2.5x the pre-change baseline', () => {
    const ceilings = [
      { config: undefined, baseline: 24_701 },
      { config: { security: { expose_admin_tools: true } }, baseline: 26_283 },
    ] as const;
    for (const { config, baseline } of ceilings) {
      const serialized = JSON.stringify({ tools: getToolsForConfig(config) }).length;
      expect(serialized).toBeLessThanOrEqual(Math.floor(baseline * 2.5));
    }
  });

  it('describes the backups-directory confinement rule on the backup restore path property (confine-backup-restore-path)', () => {
    const backup = MCP_TOOL_DEFINITIONS.find(t => t.name === 'backup')!;
    const pathDescription = backup.inputSchema.properties.path?.description ?? '';
    expect(pathDescription).toContain('backup list');
    expect(pathDescription).toContain("inside the server's backups directory");
  });

  it('each narrowed write tool names the read-only tool that now holds its read', () => {
    const counterparts: Record<string, string> = {
      collections: 'collections_list',
      category: 'category_get',
      revisions: 'revisions_list',
      review: 'review_list',
      relate: 'relate_list',
    };
    for (const [writeTool, readTool] of Object.entries(counterparts)) {
      const tool = MCP_TOOL_DEFINITIONS.find(t => t.name === writeTool)!;
      expect(tool.description, `${writeTool} description should name ${readTool}`).toContain(readTool);
    }
  });

  it('the five read-only tools have full descriptions and strict object input schemas', () => {
    for (const name of ['collections_list', 'category_get', 'revisions_list', 'review_list', 'relate_list']) {
      const tool = MCP_TOOL_DEFINITIONS.find(t => t.name === name)!;
      expect(tool.description.length, `${name} description length`).toBeGreaterThanOrEqual(80);
      expect(tool.description.length, `${name} description length`).toBeLessThanOrEqual(600);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.outputSchema?.type).toBe('object');
    }
  });
});

describe('collection/category name charset (fix-collection-name-collision)', () => {
  // `collection` and `category.name` are embedded directly in a Qdrant
  // collection name (`QdrantStore.collectionName`); a literal `.` or `/`
  // used to pass schema validation and could collide two distinct values
  // onto the same physical Qdrant collection. Both must now be rejected at
  // the input boundary instead of silently colliding downstream.
  it("rejects a literal dot in remember's collection with INVALID_INPUT", async () => {
    const result = await handleTool(bareCtx(), 'remember', { content: 'x', collection: 'a.b' }, 'c1') as { error: { code: string } };
    expect(result.error.code).toBe('INVALID_INPUT');
  });

  it("rejects a slash in remember's collection with INVALID_INPUT", async () => {
    const result = await handleTool(bareCtx(), 'remember', { content: 'x', collection: 'a/b' }, 'c1') as { error: { code: string } };
    expect(result.error.code).toBe('INVALID_INPUT');
  });

  it('rejects a slash in collections.name with INVALID_INPUT', async () => {
    const result = await handleTool(bareCtx(), 'collections', { action: 'create', name: 'a/b' }, 'c1') as { error: { code: string } };
    expect(result.error.code).toBe('INVALID_INPUT');
  });

  it("rejects a literal dot in category's name with INVALID_INPUT", async () => {
    const result = await handleTool(bareCtx(), 'category', { action: 'set', name: 'a.b', slot: 'custom', content: 'x' }, 'c1') as { error: { code: string } };
    expect(result.error.code).toBe('INVALID_INPUT');
  });
});

describe('MCP_TOOL_NAMES lockstep with dispatch (task 3.2)', () => {
  it('every name in MCP_TOOL_NAMES has a dispatch case (does not return "Unknown tool")', async () => {
    for (const name of MCP_TOOL_NAMES) {
      const result = await handleTool(bareCtx(), name, {}, 'c1') as { error?: { message?: string } };
      // Any dispatch-reachable tool fails on input validation (bare {} args)
      // rather than falling through to the "Unknown tool" default arm.
      expect(result.error?.message, `${name} unexpectedly hit the "Unknown tool" arm`).not.toMatch(/^Unknown tool:/);
    }
  });

  it('an unknown name through dispatch surfaces "Unknown tool" (REST backstop, task 3.1 note)', async () => {
    const result = await handleTool(bareCtx(), 'does-not-exist', {}, 'c1') as { error: { code: string; message: string } };
    expect(result.error.code).toBe('INVALID_INPUT');
    expect(result.error.message).toMatch(/^Unknown tool:/);
  });
});

// strengthen-verification-and-code-boundaries task 2.4: the block above only
// checks one direction (every schema name reaches a dispatch case). A tool
// added straight to `dispatch`'s switch without a matching schema/
// registration would still work when called directly — invisible in
// `tools/list`, unvalidated, undocumented — and nothing above would catch
// it (see design.md decision 4, "a one-direction check ... hidden
// dispatch-only tools still escape it"). The tests below close that gap in
// both directions across every surface a tool name is registered on:
// dispatch's own case list (source-scanned, since `dispatch`'s `toolName`
// parameter is plain `string`, not a literal union TS could exhaustiveness-
// check for us), the real MCP `tools/list` declaration, and the REST
// `/tool/:name` endpoint.
describe('tool name parity across dispatch, schemas, MCP declarations, and REST (task 2.4)', () => {
  // Source-scanned rather than imported: `dispatch` in ./index.ts is
  // intentionally unexported (it's an internal routing detail, not part of
  // the module's public surface), so its case labels are the one part of
  // this parity chain not already reachable through an export. Regexing the
  // switch statement's own source is the direct way to see what dispatch
  // actually declares, independent of what MCP_TOOL_NAMES claims.
  function dispatchCaseNames(): string[] {
    const indexTsPath = join(dirname(fileURLToPath(import.meta.url)), 'index.ts');
    const source = readFileSync(indexTsPath, 'utf-8');
    const dispatchStart = source.indexOf('async function dispatch(');
    expect(dispatchStart, 'dispatch() not found in tools/index.ts — has it been renamed?').toBeGreaterThanOrEqual(0);
    const dispatchEnd = source.indexOf('\n}', source.indexOf('switch (toolName) {', dispatchStart));
    expect(dispatchEnd, 'could not locate the end of dispatch()\'s switch statement').toBeGreaterThan(dispatchStart);
    const switchBody = source.slice(dispatchStart, dispatchEnd);
    return [...switchBody.matchAll(/case '([\w-]+)':/g)].map(m => m[1]!);
  }

  it('every dispatch case has a registered schema (the direction the lockstep test above does not cover)', () => {
    const caseNames = dispatchCaseNames();
    expect(caseNames.length, 'source-scan found no cases at all — the regex likely no longer matches dispatch\'s shape').toBeGreaterThan(0);
    for (const name of caseNames) {
      expect(MCP_TOOL_NAMES.has(name), `dispatch has a case for "${name}" with no matching MCP_TOOL_NAMES/MCP_TOOL_DEFINITIONS registration`).toBe(true);
    }
  });

  it('dispatch cases and MCP_TOOL_NAMES are the exact same set, not just each subset of the other', () => {
    const caseNames = new Set(dispatchCaseNames());
    expect(caseNames).toEqual(new Set(MCP_TOOL_NAMES));
  });

  it('the real MCP tools/list declaration matches getToolsForConfig with admin tools off and on', async () => {
    const offCtx = bareCtx();
    offCtx.config = { security: { expose_admin_tools: false } } as ToolContext['config'];
    const offServer = buildMcpServer(offCtx, { handle: vi.fn() } as unknown as ResourceHandler);
    const offPair = InMemoryTransport.createLinkedPair();
    const offClient = new Client({ name: 'parity-test-client', version: '0.0.0' });
    await Promise.all([offServer.connect(offPair[1]), offClient.connect(offPair[0])]);

    const offList = await offClient.listTools();
    const expectedOff = new Set([...MCP_TOOL_NAMES].filter(name => name !== 'repair'));
    expect(new Set(offList.tools.map(t => t.name))).toEqual(expectedOff);
    expect(offList.tools.map(t => t.name)).not.toContain('repair');
    const offBackup = offList.tools.find(t => t.name === 'backup')!;
    expect((offBackup.inputSchema.properties?.action as { enum?: string[] }).enum).toEqual(['create', 'list']);

    await offClient.close();
    await offServer.close();

    const onCtx = bareCtx();
    onCtx.config = { security: { expose_admin_tools: true } } as ToolContext['config'];
    const onServer = buildMcpServer(onCtx, { handle: vi.fn() } as unknown as ResourceHandler);
    const onPair = InMemoryTransport.createLinkedPair();
    const onClient = new Client({ name: 'parity-test-client', version: '0.0.0' });
    await Promise.all([onServer.connect(onPair[1]), onClient.connect(onPair[0])]);

    const onList = await onClient.listTools();
    expect(new Set(onList.tools.map(t => t.name))).toEqual(new Set(MCP_TOOL_NAMES));

    await onClient.close();
    await onServer.close();
  });

  it('the REST /tool/:name route has no separate allowlist that could drift from dispatch (source-scanned)', () => {
    // Structural, not behavioral: confirms `req.params.name` is passed
    // straight into `handleTool` with nothing in between that could filter
    // or remap it — i.e. REST has no allowlist array of its own to fall out
    // of sync with `MCP_TOOL_NAMES`/dispatch, unlike a hand-maintained list
    // would. Every tool name's REST behavior is therefore already covered by
    // the dispatch-level assertions above, and separately exercised
    // end-to-end (one representative tool, over real HTTP) in
    // transport/http.test.ts.
    const httpTsPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'transport', 'http.ts');
    const source = readFileSync(httpTsPath, 'utf-8');
    const routeStart = source.indexOf("app.post('/tool/:name'");
    expect(routeStart, "POST /tool/:name route not found in transport/http.ts — has it moved or been renamed?").toBeGreaterThanOrEqual(0);
    const routeEnd = source.indexOf('});', routeStart);
    const routeBody = source.slice(routeStart, routeEnd);
    expect(routeBody).toMatch(/handleTool\(ctx, req\.params\.name,/);
  });
});

type ActionSafetyClass = 'read' | 'reversible' | 'destructive';

interface ActionClassification {
  class: ActionSafetyClass;
  refs: string[];
  reason: string;
}

// Code-derived classification for every tool and action
// (separate-read-and-write-tool-actions, Decision 3/4).
//
// Rule:
// - `readOnlyHint` is true iff every entry is `read` (no action changes stored data).
// - Otherwise `destructiveHint` is true iff any entry is `destructive`: it can
//   remove or overwrite stored content with no way to get it back through the
//   server's own tools. Otherwise `destructiveHint` is false.
//
// `'*'` is the single entry for tools that take no `action` argument; `repair`
// is keyed by its `mode` enum.
const TOOL_ACTION_CLASSIFICATION: Record<string, Record<string, ActionClassification>> = {
  remember: {
    '*': {
      class: 'destructive',
      refs: ['src/pipeline/index.ts:366-376', 'src/pipeline/index.ts:487-497', 'src/storage/index.ts:335-358', 'src/storage/index.ts:218-234'],
      reason: 'Dedup DELETE hard-deletes an invalidated/contradicted memory with no archive; UPDATE overwrites non-T0 content without a revision snapshot.',
    },
  },
  recall: {
    '*': {
      class: 'read',
      refs: ['src/tools/index.ts:307-443'],
      reason: 'Semantic search, optional rerank and one-hop link reads; never mutates storage.',
    },
  },
  forget: {
    '*': {
      class: 'destructive',
      refs: ['src/tools/index.ts:445-460', 'src/storage/index.ts:335-358'],
      reason: 'Permanently deletes the memory row, vector, FTS row, and links without archiving.',
    },
  },
  search: {
    '*': {
      class: 'read',
      refs: ['src/tools/index.ts:462-517'],
      reason: 'Semantic/fulltext/hybrid query with optional archived matches; read-only.',
    },
  },
  tag: {
    '*': {
      class: 'reversible',
      refs: ['src/tools/index.ts:519-560'],
      reason: 'Updates only tags and pinned state; added/removed tags and pin state can be re-applied with another tag call.',
    },
  },
  collections: {
    create: {
      class: 'reversible',
      refs: ['src/tools/index.ts:1188-1196'],
      reason: 'Registers an empty collection record; can be removed with collections delete.',
    },
    delete: {
      class: 'destructive',
      refs: ['src/tools/index.ts:1198-1225', 'src/storage/index.ts:560-590'],
      reason: 'With force=true permanently deletes every memory and vector in the collection without archiving.',
    },
  },
  collections_list: {
    '*': {
      class: 'read',
      refs: ['src/tools/index.ts:1230-1246'],
      reason: 'Lists collection names and memory counts; read-only.',
    },
  },
  category: {
    set: {
      class: 'destructive',
      refs: ['src/tools/index.ts:1252-1260', 'src/storage/sqlite.ts:2752-2768'],
      reason: 'Overwrites an existing category\'s content and slot in place; the revision counter increments but prior content is not stored.',
    },
    delete: {
      class: 'destructive',
      refs: ['src/tools/index.ts:1262-1270', 'src/storage/sqlite.ts:2793-2799'],
      reason: 'Permanently deletes the category row with no archive.',
    },
  },
  category_get: {
    '*': {
      class: 'read',
      refs: ['src/tools/index.ts:1273-1289'],
      reason: 'Reads one category or lists all categories with previews; read-only.',
    },
  },
  backup: {
    create: {
      class: 'reversible',
      refs: ['src/tools/index.ts:1299-1300', 'src/backup/index.ts:93-177', 'src/backup/index.ts:212-269'],
      reason: 'Writes a new SQLite snapshot file; retention pruning removes only redundant backup copies, never live memories.',
    },
    restore: {
      class: 'destructive',
      refs: ['src/tools/index.ts:1305-1310', 'src/backup/index.ts:281-321', 'src/backup/index.ts:323-454'],
      reason: 'Replaces both stores with an older snapshot, discarding all writes since that backup with no server-tool undo.',
    },
    list: {
      class: 'read',
      refs: ['src/tools/index.ts:1302-1303', 'src/backup/index.ts:188-199'],
      reason: 'Reads backup metadata rows; read-only.',
    },
  },
  bootstrap: {
    start: {
      class: 'reversible',
      refs: ['src/tools/bootstrap.ts:37-38', 'src/tools/bootstrap.ts:60-90'],
      reason: 'Creates or resumes interview session state without touching memories.',
    },
    submit: {
      class: 'destructive',
      refs: ['src/tools/bootstrap.ts:121-138', 'src/pipeline/index.ts:366-376'],
      reason: 'Runs WritePipeline.process per answer chunk, which can DELETE or overwrite existing memories on dedup.',
    },
    status: {
      class: 'read',
      refs: ['src/tools/bootstrap.ts:172-195'],
      reason: 'Reads interview progress; read-only.',
    },
    reset: {
      class: 'destructive',
      refs: ['src/tools/bootstrap.ts:234-242', 'src/storage/index.ts:335-358'],
      reason: 'Permanently deletes all memories tracked for the section via storage.deleteMemory with no archive.',
    },
  },
  import: {
    '*': {
      class: 'destructive',
      refs: ['src/tools/import.ts:191-202', 'src/pipeline/index.ts:366-376'],
      reason: 'Runs each imported chunk through WritePipeline.process, which can DELETE or overwrite existing memories on dedup.',
    },
  },
  revisions: {
    revert: {
      class: 'destructive',
      refs: ['src/tools/index.ts:562-573', 'src/storage/index.ts:296-331', 'src/storage/index.ts:218-234'],
      reason: 'Overwrites current content with a prior revision; updateMemory snapshots prior content only for T0, so T1/T2/T3 content is lost.',
    },
  },
  revisions_list: {
    '*': {
      class: 'read',
      refs: ['src/tools/index.ts:575-592'],
      reason: 'Lists stored revision rows for a memory; read-only.',
    },
  },
  review: {
    keep: {
      class: 'reversible',
      refs: ['src/tools/index.ts:656-692'],
      reason: 'Recomputes review_due and expires_at from tier policy; dates can be re-extended by another keep.',
    },
    archive: {
      class: 'destructive',
      refs: ['src/tools/index.ts:694-732', 'src/storage/sqlite.ts:2544-2568', 'src/domain/archive-restore.ts:35-50'],
      reason: 'Archive retains only summary/tags/tier before hard-deleting content/vector/links; restore yields only a summary stub under a new id.',
    },
    restore: {
      class: 'reversible',
      refs: ['src/tools/index.ts:734-766', 'src/domain/archive-restore.ts:35-50'],
      reason: 'Writes a new active stub from the retained archive row; the archive row is kept and the stub can be forgotten.',
    },
  },
  review_list: {
    '*': {
      class: 'read',
      refs: ['src/tools/index.ts:616-654'],
      reason: 'Lists T1 memories due for review with cursor pagination; read-only.',
    },
  },
  feedback: {
    '*': {
      class: 'reversible',
      refs: ['src/tools/index.ts:774-795'],
      reason: 'Inserts an append-only recall_feedback event; never mutates or removes the referenced memory.',
    },
  },
  relate: {
    add: {
      class: 'reversible',
      refs: ['src/tools/index.ts:807-841'],
      reason: 'Inserts a directed memory_links edge that can be removed with relate remove.',
    },
    remove: {
      class: 'reversible',
      refs: ['src/tools/index.ts:843-850'],
      reason: 'Deletes one memory_links edge that can be recreated identically with relate add.',
    },
  },
  relate_list: {
    '*': {
      class: 'read',
      refs: ['src/tools/index.ts:853-882'],
      reason: 'Lists memory_links edges for a memory with optional relation/direction filters; read-only.',
    },
  },
  repair: {
    'from-qdrant': {
      class: 'reversible',
      refs: ['src/tools/index.ts:1319-1425'],
      reason: 'Hydrates only SQLite rows missing from existingIds; never overwrites existing rows.',
    },
    're-embed': {
      class: 'reversible',
      refs: ['src/tools/index.ts:1427-1462', 'src/storage/index.ts:1051-1138'],
      reason: 'Recomputes vectors from unchanged SQLite content and re-stamps embedding_model; vectors are a rebuildable projection.',
    },
    'reconcile': {
      class: 'reversible',
      refs: ['src/tools/index.ts:1521-1559', 'src/storage/index.ts:1172-1272'],
      reason: 'Flips stale vector_synced flags for vectors already confirmed in Qdrant (no content change) and rebuilds missing vectors from unchanged SQLite content; vectors are a rebuildable projection.',
    },
  },
  consolidate: {
    list: {
      class: 'read',
      refs: ['src/tools/index.ts:947-1062'],
      reason: 'Scans a page and runs read-only Qdrant neighbor queries + union-find; no writes.',
    },
    merge: {
      class: 'destructive',
      refs: ['src/tools/index.ts:1116-1122', 'src/tools/index.ts:1163-1168', 'src/domain/archive-restore.ts:35-50'],
      reason: 'Archives sources (summary/tags/tier only) and hard-deletes them; overwrites target tags/importance/merged_from with no metadata undo.',
    },
  },
};

describe('tool safety annotations derived from the code classification (separate-read-and-write-tool-actions)', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

  function expectedOperations(tool: (typeof MCP_TOOL_DEFINITIONS)[number]): string[] {
    const actionEnum = tool.inputSchema.properties.action?.enum;
    if (actionEnum) return [...actionEnum];
    if (tool.name === 'repair') return [...tool.inputSchema.properties.mode!.enum!];
    return ['*'];
  }

  it('covers every registered tool and every action/mode exactly once, with valid code references', () => {
    const definedNames = MCP_TOOL_DEFINITIONS.map(t => t.name).sort();
    expect(Object.keys(TOOL_ACTION_CLASSIFICATION).sort()).toEqual(definedNames);

    for (const tool of MCP_TOOL_DEFINITIONS) {
      const entries = TOOL_ACTION_CLASSIFICATION[tool.name]!;
      expect(Object.keys(entries).sort(), `${tool.name} classified actions`).toEqual(expectedOperations(tool).sort());
      for (const [action, entry] of Object.entries(entries)) {
        expect(['read', 'reversible', 'destructive'], `${tool.name}.${action} class`).toContain(entry.class);
        expect(entry.reason.length, `${tool.name}.${action} reason`).toBeGreaterThan(10);
        expect(entry.refs.length, `${tool.name}.${action} refs`).toBeGreaterThan(0);
        for (const ref of entry.refs) {
          const match = /^(src\/[\w/.-]+):(\d+)(?:-(\d+))?$/.exec(ref);
          expect(match, `${tool.name}.${action} malformed ref "${ref}"`).not.toBeNull();
          const [, relPath, startStr, endStr] = match!;
          const absPath = join(repoRoot, relPath!);
          expect(existsSync(absPath), `${tool.name}.${action} cites missing file ${relPath}`).toBe(true);
          const lineCount = readFileSync(absPath, 'utf-8').split('\n').length;
          const start = Number(startStr);
          const end = endStr ? Number(endStr) : start;
          expect(start, `${tool.name}.${action} ref ${ref} start line`).toBeGreaterThanOrEqual(1);
          expect(end, `${tool.name}.${action} ref ${ref} end line`).toBeGreaterThanOrEqual(start);
          expect(end, `${tool.name}.${action} ref ${ref} exceeds ${relPath} line count`).toBeLessThanOrEqual(lineCount);
        }
      }
    }
  });

  it('derives readOnlyHint and destructiveHint from the classification and matches MCP_TOOL_DEFINITIONS', () => {
    for (const tool of MCP_TOOL_DEFINITIONS) {
      const classes = Object.values(TOOL_ACTION_CLASSIFICATION[tool.name]!).map(e => e.class);
      const readOnly = classes.every(c => c === 'read');
      const destructive = !readOnly && classes.some(c => c === 'destructive');

      expect(tool.annotations.readOnlyHint, `${tool.name} readOnlyHint`).toBe(readOnly);
      if (readOnly) {
        expect('destructiveHint' in tool.annotations, `${tool.name} should omit destructiveHint`).toBe(false);
        expect('idempotentHint' in tool.annotations, `${tool.name} should omit idempotentHint`).toBe(false);
      } else {
        expect(tool.annotations.destructiveHint, `${tool.name} destructiveHint`).toBe(destructive);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// add-server-instructions-and-tool-metadata (tasks 4.1-4.6)
//
// Variants table: every distinct structuredContent result shape a tool can
// return, with the input that produces it. Reviewed against every `return`
// statement in src/tools/index.ts, src/tools/bootstrap.ts, and src/tools/import.ts:
// - remember: single candidate (results[0]) vs multi-candidate array, both
//   normalized by mcp-server.ts normalizeRememberResult to { results: [...] }.
// - recall: plain vs follow_links (adds linked_from/link_relation/link_direction).
// - forget / tag / collections_list / revisions / revisions_list / review_list /
//   feedback / relate_list: one shape each.
// - search: { results, degraded, truncated } across semantic/fulltext/hybrid and
//   include_archived (adds archived: true on archive hits).
// - collections: create { ok, namespace, name } vs delete (+ deleted_memory_count).
// - category: set CategoryRecord vs delete { ok, name }.
// - category_get: named get CategoryRecord vs list { categories: [...] }.
// - backup: create BackupInfo vs list { backups } vs restore RestoreResult.
// - bootstrap: start (questions vs all-complete), submit (next section vs
//   all-complete), status (no session vs active session, last_updated nullable),
//   reset { section, message, memories_removed }.
// - import: dry_run preview (with previews, optional sections_processed/ignored)
//   vs real run (optional sections_processed/ignored, failed/failures).
// - review: keep { id, review_due, expires_at } vs archive { id, archived } vs
//   restore { id, restored_from, archive_id, restored }.
// - relate: add edge { id, namespace, from_id, to_id, relation, created_at, created }
//   vs remove { removed, from_id, to_id, relation }.
// - repair: from-qdrant (dry_run true/false share one shape, optional
//   skipped_device_filter/errors) vs re-embed dry_run ({ ..., would_re_embed })
//   vs re-embed apply ({ ..., updated, failed, remaining, bound_reached, converged })
//   vs reconcile dry_run ({ mode, dry_run, unsynced_vectors }) vs reconcile
//   apply ({ mode, dry_run, verified, re_embedded, failed, remaining, bound_reached }).
// - consolidate: list { clusters, cursor } vs merge { target_id, merged, failed, failures }.
// ---------------------------------------------------------------------------

type ToolResultVariant = {
  name: string;
  setup?: (ctx: ToolContext) => Promise<Record<string, unknown>>;
} & (
  | { args: Record<string, unknown>; operation?: string }
  | { args: (state: Record<string, unknown>) => Record<string, unknown>; operation: string }
);

function createTestLogger(): pino.Logger {
  const logger: Record<string, unknown> = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  logger.child = vi.fn(() => logger);
  return logger as unknown as pino.Logger;
}

function fakeEmbeddingVector(text: string): number[] {
  const vector = new Array<number>(16).fill(0);
  for (const token of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    let hash = 0;
    for (let i = 0; i < token.length; i++) hash = (hash * 31 + token.charCodeAt(i)) >>> 0;
    vector[hash % 16] += 1;
  }
  return vector.some(v => v > 0) ? vector : [1, ...new Array<number>(15).fill(0)];
}

function matchesRecallFilter(payload: Record<string, unknown>, filter?: RecallFilter): boolean {
  if (!filter) return true;
  if (filter.type !== undefined && payload.type !== filter.type) return false;
  if (filter.tags && filter.tags.length > 0) {
    const tags = Array.isArray(payload.tags) ? payload.tags : [];
    if (!filter.tags.some(t => tags.includes(t))) return false;
  }
  const createdAt = typeof payload.created_at === 'string' ? payload.created_at : '';
  if (filter.after !== undefined && createdAt < filter.after) return false;
  if (filter.before !== undefined && createdAt > filter.before) return false;
  return true;
}

interface StubPoint {
  namespace: string;
  collection: string;
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

function stubCollectionName(namespace: string, collection: string): string {
  return `bhgbrain_${namespace.replace(/\//g, '_')}__${collection}`;
}

class InMemoryQdrantStub {
  private readonly points = new Map<string, StubPoint>();

  async upsert(namespace: string, collection: string, id: string, vector: number[], payload: Record<string, unknown>): Promise<void> {
    this.points.set(`${namespace}/${collection}/${id}`, {
      namespace,
      collection,
      id,
      vector,
      payload: { ...payload, namespace, collection },
    });
  }

  async delete(namespace: string, collection: string, id: string): Promise<void> {
    this.points.delete(`${namespace}/${collection}/${id}`);
  }

  async deleteMany(namespace: string, collection: string, ids: string[]): Promise<void> {
    for (const id of ids) this.points.delete(`${namespace}/${collection}/${id}`);
  }

  async deleteCollection(namespace: string, collection: string): Promise<void> {
    for (const [key, point] of this.points) {
      if (point.namespace === namespace && point.collection === collection) this.points.delete(key);
    }
  }

  async getVectorStamps(namespace: string, collection: string, ids: string[]): Promise<Map<string, { checksum: string | null; embeddingModel: string | null }>> {
    const stamps = new Map<string, { checksum: string | null; embeddingModel: string | null }>();
    for (const id of ids) {
      const point = this.points.get(`${namespace}/${collection}/${id}`);
      if (!point) continue;
      stamps.set(id, {
        checksum: typeof point.payload['checksum'] === 'string' ? point.payload['checksum'] as string : null,
        embeddingModel: typeof point.payload['embedding_model'] === 'string' ? point.payload['embedding_model'] as string : null,
      });
    }
    return stamps;
  }

  async clearManagedCollections(): Promise<number> {
    const count = this.points.size;
    this.points.clear();
    return count;
  }

  async listAllCollections(): Promise<string[]> {
    return [...new Set([...this.points.values()].map(p => stubCollectionName(p.namespace, p.collection)))];
  }

  async *scrollAllPages(collectionName: string, options: ScrollPageOptions = {}): AsyncGenerator<ScrollPageResult> {
    const points = [...this.points.values()]
      .filter(p => stubCollectionName(p.namespace, p.collection) === collectionName)
      .map(p => ({
        id: p.id,
        payload: options.payloadFields
          ? Object.fromEntries(options.payloadFields.filter(f => p.payload[f] !== undefined).map(f => [f, p.payload[f]]))
          : p.payload,
        ...(options.withVector ? { vector: p.vector } : {}),
      }));
    yield { points, cursor: null, done: true, cancelled: false };
  }

  async search(
    namespace: string,
    collection: string | undefined,
    vector: number[],
    limit: number,
    filters?: RecallFilter & { minScore?: number; withVector?: boolean },
  ): Promise<Array<{ id: string; score: number; payload: Record<string, unknown>; vector?: number[] }>> {
    return [...this.points.values()]
      .filter(p => p.namespace === namespace && (collection === undefined || p.collection === collection))
      .filter(p => matchesRecallFilter(p.payload, filters))
      .map(p => ({
        id: p.id,
        score: cosineSimilarity(vector, p.vector),
        payload: p.payload,
        ...(filters?.withVector ? { vector: p.vector } : {}),
      }))
      .filter(r => filters?.minScore === undefined || r.score >= filters.minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async searchSimilar(namespace: string, collection: string, vector: number[], topK: number): Promise<Array<{ id: string; score: number }>> {
    return [...this.points.values()]
      .filter(p => p.namespace === namespace && p.collection === collection)
      .map(p => ({ id: p.id, score: cosineSimilarity(vector, p.vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  async findNeighborsById(
    namespace: string,
    collection: string,
    pointId: string,
    topK: number,
    minScore: number,
  ): Promise<Array<{ id: string; score: number }>> {
    const source = [...this.points.values()].find(p => p.namespace === namespace && p.collection === collection && p.id === pointId);
    if (!source) return [];
    return [...this.points.values()]
      .filter(p => p.namespace === namespace && p.collection === collection && p.id !== pointId)
      .map(p => ({ id: p.id, score: cosineSimilarity(source.vector, p.vector) }))
      .filter(r => r.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

interface ConformanceHarness {
  ctx: ToolContext;
  sqlite: SqliteStore;
}

async function createConformanceHarness(dataDir: string): Promise<ConformanceHarness> {
  mkdirSync(join(dataDir, 'backups'), { recursive: true });
  const fileConfig = loadFileConfig(join(dataDir, 'config.json'));
  const config: BrainConfig = deriveRuntimeConfig({
    ...fileConfig,
    data_dir: dataDir,
    security: { ...fileConfig.security, expose_admin_tools: true },
    pipeline: { ...fileConfig.pipeline, extraction_min_chars: 5 },
  });
  const logger = createTestLogger();
  const metrics = {
    incCounter: vi.fn(),
    recordHistogram: vi.fn(),
    setGauge: vi.fn(),
  } as unknown as MetricsCollector;
  const sqlite = new SqliteStore(dataDir);
  await sqlite.init();
  const embedding: EmbeddingProvider = {
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 16,
    identity: 'openai/text-embedding-3-small@16',
    embed: vi.fn(async (text: string) => fakeEmbeddingVector(text)),
    embedBatch: vi.fn(async (texts: string[]) => texts.map(fakeEmbeddingVector)),
    healthCheck: vi.fn(async () => true),
  };
  const storage = new StorageManager(sqlite, new InMemoryQdrantStub() as unknown as QdrantStore, embedding, metrics, config);
  const extraction: ExtractionProvider = {
    extractCandidates: vi.fn(async (content: string) => content.startsWith('multi:')
      ? [
        { content: 'Extracted database preference: PostgreSQL for relational workloads' },
        { content: 'Extracted caching preference: Redis for ephemeral session cache' },
      ]
      : null),
  };
  const pipeline = new WritePipeline(config, storage, embedding, logger, extraction, metrics);
  const search = new SearchService(config, storage, embedding, metrics, logger);
  const backup = new BackupService(config, storage, logger);
  const ctx: ToolContext = {
    config,
    storage,
    embedding,
    pipeline,
    search,
    backup,
    health: {} as HealthService,
    metrics,
    logger,
  };
  return { ctx, sqlite };
}

async function seedRemember(ctx: ToolContext, content: string, extra: Record<string, unknown> = {}): Promise<string> {
  const result = await handleTool(ctx, 'remember', { content, ...extra }, 'conformance-setup') as {
    id?: string;
    results?: Array<{ id: string }>;
    error?: { message: string };
  };
  if (result.error) throw new Error(`seedRemember failed: ${result.error.message}`);
  const id = result.id ?? result.results?.[0]?.id;
  if (!id) throw new Error(`seedRemember returned no id for "${content}"`);
  return id;
}

async function seedBootstrapThroughSection(ctx: ToolContext, lastSection: number): Promise<void> {
  await handleTool(ctx, 'bootstrap', { action: 'start' }, 'conformance-setup');
  for (let section = 1; section <= lastSection; section++) {
    const result = await handleTool(ctx, 'bootstrap', {
      action: 'submit',
      section,
      answers: `Section ${section} answer: Ada Lovelace works on analytical engines and software design.`,
    }, 'conformance-setup') as { error?: { message: string } };
    if (result.error) throw new Error(`seedBootstrapThroughSection(${section}) failed: ${result.error.message}`);
  }
}

const PROFILE_FIXTURE = '## 1. Identity\nMy name is Ada Lovelace and I design analytical engines.\n\n## 11. Legacy\nIgnored legacy section.';

const TOOL_RESULT_VARIANTS: Record<string, ToolResultVariant[]> = {
  remember: [
    { name: 'single', args: { content: 'User prefers dark mode in the code editor' } },
    { name: 'multi', args: { content: 'multi: remember my database and caching preferences' } },
  ],
  recall: [
    {
      name: 'default',
      setup: async ctx => { await seedRemember(ctx, 'User prefers dark mode in the code editor'); return {}; },
      args: { query: 'dark mode code editor' },
    },
    {
      name: 'follow_links',
      setup: async ctx => {
        const baseId = await seedRemember(ctx, 'User prefers dark mode in the code editor');
        const neighborId = await seedRemember(ctx, 'Theme configuration lives in the user settings file');
        await handleTool(ctx, 'relate', { action: 'add', from_id: baseId, to_id: neighborId, relation: 'refines' }, 'conformance-setup');
        return {};
      },
      args: { query: 'dark mode code editor', follow_links: true },
    },
  ],
  forget: [
    {
      name: 'delete',
      operation: 'delete',
      setup: async ctx => ({ id: await seedRemember(ctx, 'Temporary scratch note') }),
      args: state => ({ id: state.id }),
    },
  ],
  search: [
    {
      name: 'hybrid',
      setup: async ctx => { await seedRemember(ctx, 'User prefers dark mode in the code editor'); return {}; },
      args: { query: 'dark mode' },
    },
    {
      name: 'fulltext',
      setup: async ctx => { await seedRemember(ctx, 'User prefers dark mode in the code editor'); return {}; },
      args: { query: 'dark mode', mode: 'fulltext' },
    },
    {
      name: 'include_archived',
      setup: async ctx => {
        const id = await seedRemember(ctx, 'Graphql federation migration notes', { retention_tier: 'T1' });
        await handleTool(ctx, 'review', { action: 'archive', id }, 'conformance-setup');
        return {};
      },
      args: { query: 'graphql', include_archived: true },
    },
  ],
  tag: [
    {
      name: 'add_remove_pin',
      operation: 'update',
      setup: async ctx => ({ id: await seedRemember(ctx, 'Memory to curate with tags') }),
      args: state => ({ id: state.id, add: ['curated'], pinned: true }),
    },
  ],
  collections: [
    { name: 'create', args: { action: 'create', name: 'projects' } },
    {
      name: 'delete',
      setup: async ctx => { await handleTool(ctx, 'collections', { action: 'create', name: 'projects' }, 'conformance-setup'); return {}; },
      args: { action: 'delete', name: 'projects' },
    },
    {
      name: 'delete_force_nonempty',
      operation: 'delete',
      setup: async ctx => {
        await handleTool(ctx, 'collections', { action: 'create', name: 'projects' }, 'conformance-setup');
        await seedRemember(ctx, 'Project-specific memory', { collection: 'projects' });
        return {};
      },
      args: { action: 'delete', name: 'projects', force: true },
    },
  ],
  collections_list: [
    {
      name: 'default',
      setup: async ctx => { await seedRemember(ctx, 'Memory in general collection'); return {}; },
      args: {},
    },
  ],
  category: [
    {
      name: 'set',
      args: { action: 'set', name: 'coding-style', slot: 'coding-requirements', content: 'Always use strict TypeScript.' },
    },
    {
      name: 'delete',
      setup: async ctx => {
        await handleTool(ctx, 'category', { action: 'set', name: 'coding-style', content: 'Always use strict TypeScript.' }, 'conformance-setup');
        return {};
      },
      args: { action: 'delete', name: 'coding-style' },
    },
  ],
  category_get: [
    {
      name: 'get',
      setup: async ctx => {
        await handleTool(ctx, 'category', { action: 'set', name: 'coding-style', slot: 'coding-requirements', content: 'Always use strict TypeScript.' }, 'conformance-setup');
        return {};
      },
      args: { name: 'coding-style' },
    },
    {
      name: 'list',
      setup: async ctx => {
        await handleTool(ctx, 'category', { action: 'set', name: 'coding-style', slot: 'coding-requirements', content: 'Always use strict TypeScript.' }, 'conformance-setup');
        return {};
      },
      args: {},
    },
  ],
  backup: [
    {
      name: 'create',
      setup: async ctx => { await seedRemember(ctx, 'Backed-up memory'); return {}; },
      args: { action: 'create' },
    },
    {
      name: 'list',
      setup: async ctx => { await ctx.backup.create(); return {}; },
      args: { action: 'list' },
    },
    {
      name: 'restore',
      operation: 'restore',
      setup: async ctx => {
        await seedRemember(ctx, 'Memory captured in backup');
        const info = await ctx.backup.create();
        return { path: info.path };
      },
      args: state => ({ action: 'restore', path: state.path }),
    },
  ],
  bootstrap: [
    { name: 'start', args: { action: 'start' } },
    {
      name: 'start-complete',
      setup: async ctx => { await seedBootstrapThroughSection(ctx, 10); return {}; },
      args: { action: 'start' },
    },
    {
      name: 'submit',
      setup: async ctx => { await seedBootstrapThroughSection(ctx, 0); return {}; },
      args: { action: 'submit', section: 1, answers: 'My name is Ada Lovelace and I am a software engineer.' },
    },
    {
      name: 'submit-complete',
      setup: async ctx => { await seedBootstrapThroughSection(ctx, 9); return {}; },
      args: { action: 'submit', section: 10, answers: 'My current goal is to ship reliable software.' },
    },
    { name: 'status-empty', args: { action: 'status', namespace: 'unstarted' } },
    {
      name: 'status',
      setup: async ctx => { await seedBootstrapThroughSection(ctx, 1); return {}; },
      args: { action: 'status' },
    },
    {
      name: 'reset',
      setup: async ctx => { await seedBootstrapThroughSection(ctx, 1); return {}; },
      args: { action: 'reset', section: 1, confirm: 'RESET' },
    },
  ],
  import: [
    { name: 'dry-run-profile', args: { format: 'profile', content: PROFILE_FIXTURE, dry_run: true } },
    { name: 'dry-run-freeform', args: { format: 'freeform', content: 'First standalone fact.\n\nSecond standalone fact.', dry_run: true } },
    { name: 'import-profile', args: { format: 'profile', content: PROFILE_FIXTURE } },
    { name: 'import-freeform', args: { format: 'freeform', content: 'First standalone fact.\n\nSecond standalone fact.' } },
  ],
  revisions: [
    {
      name: 'revert',
      operation: 'revert',
      setup: async ctx => {
        const id = await seedRemember(ctx, 'Original architecture decision for the storage engine', { category: 'architecture' });
        await ctx.storage.updateMemory(id, { content: 'Updated architecture decision for the storage engine' }, fakeEmbeddingVector('Updated architecture decision for the storage engine'));
        return { id };
      },
      args: state => ({ action: 'revert', id: state.id, revision: 1 }),
    },
  ],
  revisions_list: [
    {
      name: 'default',
      operation: 'list',
      setup: async ctx => {
        const id = await seedRemember(ctx, 'Original architecture decision for the storage engine', { category: 'architecture' });
        await ctx.storage.updateMemory(id, { content: 'Updated architecture decision for the storage engine' }, fakeEmbeddingVector('Updated architecture decision for the storage engine'));
        return { id };
      },
      args: state => ({ id: state.id }),
    },
  ],
  review: [
    {
      name: 'keep',
      operation: 'keep',
      setup: async ctx => ({ id: await seedRemember(ctx, 'T1 memory due for review', { retention_tier: 'T1' }) }),
      args: state => ({ action: 'keep', id: state.id }),
    },
    {
      name: 'archive',
      operation: 'archive',
      setup: async ctx => ({ id: await seedRemember(ctx, 'T1 memory to archive', { retention_tier: 'T1' }) }),
      args: state => ({ action: 'archive', id: state.id }),
    },
    {
      name: 'restore',
      operation: 'restore',
      setup: async ctx => {
        const id = await seedRemember(ctx, 'T1 memory to archive and restore', { retention_tier: 'T1' });
        await handleTool(ctx, 'review', { action: 'archive', id }, 'conformance-setup');
        return { id };
      },
      args: state => ({ action: 'restore', id: state.id }),
    },
  ],
  review_list: [
    {
      name: 'default',
      setup: async ctx => { await seedRemember(ctx, 'T1 memory awaiting review', { retention_tier: 'T1' }); return {}; },
      args: {},
    },
  ],
  feedback: [
    {
      name: 'record',
      operation: 'record',
      setup: async ctx => ({ id: await seedRemember(ctx, 'Memory rated by the user') }),
      args: state => ({ id: state.id, useful: true, query: 'rated memory', score: 0.9 }),
    },
  ],
  relate: [
    {
      name: 'add',
      operation: 'add',
      setup: async ctx => ({
        fromId: await seedRemember(ctx, 'PostgreSQL stores relational tables on disk'),
        toId: await seedRemember(ctx, 'Redis caches ephemeral session keys in memory'),
      }),
      args: state => ({ action: 'add', from_id: state.fromId, to_id: state.toId, relation: 'refines' }),
    },
    {
      name: 'remove',
      operation: 'remove',
      setup: async ctx => {
        const fromId = await seedRemember(ctx, 'PostgreSQL stores relational tables on disk');
        const toId = await seedRemember(ctx, 'Redis caches ephemeral session keys in memory');
        await handleTool(ctx, 'relate', { action: 'add', from_id: fromId, to_id: toId, relation: 'refines' }, 'conformance-setup');
        return { fromId, toId };
      },
      args: state => ({ action: 'remove', from_id: state.fromId, to_id: state.toId, relation: 'refines' }),
    },
  ],
  relate_list: [
    {
      name: 'default',
      operation: 'list',
      setup: async ctx => {
        const fromId = await seedRemember(ctx, 'PostgreSQL stores relational tables on disk');
        const toId = await seedRemember(ctx, 'Redis caches ephemeral session keys in memory');
        await handleTool(ctx, 'relate', { action: 'add', from_id: fromId, to_id: toId, relation: 'refines' }, 'conformance-setup');
        return { fromId };
      },
      args: state => ({ id: state.fromId }),
    },
  ],
  repair: [
    {
      name: 'from-qdrant-dry-run',
      setup: async ctx => {
        const id = randomUUID();
        await ctx.storage.qdrant.upsert('global', 'general', id, fakeEmbeddingVector('Orphan vector'), {
          content: 'Orphan vector missing from SQLite',
          summary: 'Orphan vector',
          type: 'semantic',
          tags: [],
          retention_tier: 'T2',
          created_at: new Date().toISOString(),
          last_accessed: new Date().toISOString(),
        });
        return {};
      },
      args: { mode: 'from-qdrant', dry_run: true },
    },
    {
      name: 'from-qdrant',
      setup: async ctx => {
        const id = randomUUID();
        await ctx.storage.qdrant.upsert('global', 'general', id, fakeEmbeddingVector('Orphan vector'), {
          content: 'Orphan vector missing from SQLite',
          summary: 'Orphan vector',
          type: 'semantic',
          tags: [],
          retention_tier: 'T2',
          created_at: new Date().toISOString(),
          last_accessed: new Date().toISOString(),
        });
        return {};
      },
      args: { mode: 'from-qdrant', dry_run: false },
    },
    {
      name: 're-embed-dry-run',
      setup: async ctx => {
        await seedRemember(ctx, 'Memory with a legacy embedding stamp');
        ctx.storage.sqlite.setExpectedEmbeddingIdentity('openai/text-embedding-3-large@3072');
        return {};
      },
      args: { mode: 're-embed', dry_run: true },
    },
    {
      name: 're-embed',
      setup: async ctx => {
        await seedRemember(ctx, 'Memory with a legacy embedding stamp');
        ctx.storage.sqlite.setExpectedEmbeddingIdentity('openai/text-embedding-3-large@3072');
        return {};
      },
      args: { mode: 're-embed', dry_run: false },
    },
    {
      name: 'reconcile-dry-run',
      setup: async ctx => {
        const id = await seedRemember(ctx, 'Memory whose vector sync flag is stale');
        ctx.storage.sqlite.markVectorSync(id, false);
        return {};
      },
      args: { mode: 'reconcile', dry_run: true },
    },
    {
      name: 'reconcile',
      setup: async ctx => {
        const id = await seedRemember(ctx, 'Memory whose vector sync flag is stale');
        ctx.storage.sqlite.markVectorSync(id, false);
        return {};
      },
      args: { mode: 'reconcile', dry_run: false },
    },
  ],
  consolidate: [
    {
      name: 'list',
      setup: async ctx => {
        const now = new Date().toISOString();
        const base = {
          namespace: 'global', collection: 'general', type: 'semantic' as const, category: null,
          tags: ['dedup'], source: 'cli' as const, importance: 0.5, retention_tier: 'T2' as const,
          expires_at: null, decay_eligible: true, review_due: null, access_count: 0,
          last_operation: 'ADD' as const, merged_from: null, archived: false, vector_synced: true,
          pinned: false, origin: null, confidence: 1, created_at: now, updated_at: now, last_accessed: now,
        };
        const targetText = 'The deployment pipeline runs database migrations before starting application servers';
        const sourceText = 'The deployment pipeline runs database migrations before starting the application servers';
        const targetId = randomUUID();
        await ctx.storage.writeMemory({ ...base, id: targetId, content: targetText, summary: 'Deploy runs migrations', checksum: 'chk-target' }, fakeEmbeddingVector(targetText));
        await ctx.storage.writeMemory({ ...base, id: randomUUID(), content: sourceText, summary: 'Deploy runs migrations too', checksum: 'chk-source' }, fakeEmbeddingVector(sourceText));
        return {};
      },
      args: { action: 'list' },
    },
    {
      name: 'merge',
      operation: 'merge',
      setup: async ctx => {
        const now = new Date().toISOString();
        const base = {
          namespace: 'global', collection: 'general', type: 'semantic' as const, category: null,
          tags: ['dedup'], source: 'cli' as const, importance: 0.5, retention_tier: 'T2' as const,
          expires_at: null, decay_eligible: true, review_due: null, access_count: 0,
          last_operation: 'ADD' as const, merged_from: null, archived: false, vector_synced: true,
          pinned: false, origin: null, confidence: 1, created_at: now, updated_at: now, last_accessed: now,
        };
        const targetId = randomUUID();
        const sourceId = randomUUID();
        await ctx.storage.writeMemory({ ...base, id: targetId, content: 'Canonical deployment note', summary: 'Canonical', checksum: 'chk-merge-target' }, fakeEmbeddingVector('Canonical deployment note'));
        await ctx.storage.writeMemory({ ...base, id: sourceId, content: 'Duplicate deployment note', summary: 'Duplicate', checksum: 'chk-merge-source' }, fakeEmbeddingVector('Duplicate deployment note'));
        return { targetId, sourceId };
      },
      args: state => ({ action: 'merge', target_id: state.targetId, source_ids: [state.sourceId] }),
    },
  ],
};

describe('MCP SDK client output-schema conformance (add-server-instructions-and-tool-metadata)', () => {
  const allVariants = MCP_TOOL_DEFINITIONS.flatMap(tool =>
    (TOOL_RESULT_VARIANTS[tool.name] ?? []).map(variant => ({ tool, variant })),
  );

  it('covers every registered tool and every action/mode enum value with at least one variant', () => {
    expect(Object.keys(TOOL_RESULT_VARIANTS).sort()).toEqual(MCP_TOOL_DEFINITIONS.map(t => t.name).sort());

    for (const tool of MCP_TOOL_DEFINITIONS) {
      const variants = TOOL_RESULT_VARIANTS[tool.name] ?? [];
      expect(variants.length, `${tool.name} must have at least one result variant`).toBeGreaterThan(0);

      const operations = tool.inputSchema.properties.action?.enum
        ?? (tool.name === 'repair' ? tool.inputSchema.properties.mode?.enum : undefined);
      if (!operations) continue;

      const defaultOperation = tool.name === 'repair' ? 'from-qdrant' : undefined;
      for (const operation of operations) {
        const covered = variants.some(v => {
          if (typeof v.args === 'function') return v.operation === operation;
          const actual = tool.name === 'repair'
            ? (v.args.mode ?? defaultOperation)
            : v.args.action;
          return actual === operation;
        });
        expect(covered, `${tool.name} has no variant exercising "${operation}"`).toBe(true);
      }
    }
  });

  it.each(allVariants.map(({ tool, variant }) => [`${tool.name} :: ${variant.name}`, tool.name, variant] as const))(
    'SDK client accepts %s',
    async (_label, toolName, variant) => {
      const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-conformance-'));
      const { ctx, sqlite } = await createConformanceHarness(tempDir);
      const server = buildMcpServer(ctx, { handle: vi.fn() } as unknown as ResourceHandler);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'conformance-client', version: '0.0.0' });

      try {
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
        const listed = await client.listTools();
        const listedTool = listed.tools.find(t => t.name === toolName)!;
        expect(listedTool.outputSchema).toBeDefined();

        const state = (await variant.setup?.(ctx)) ?? {};
        const args = typeof variant.args === 'function' ? variant.args(state) : variant.args;

        // The SDK client's own AJV validator runs inside callTool and throws
        // on any mismatch between structuredContent and the declared schema.
        const result = await client.callTool({ name: toolName, arguments: args });
        expect(result.isError, `${toolName} (${variant.name}) returned a tool error: ${JSON.stringify(result.content)}`).not.toBe(true);
        expect(result.structuredContent, `${toolName} (${variant.name}) must return structuredContent`).toBeDefined();
      } finally {
        await client.close();
        await server.close();
        sqlite.close();
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it('a failing call returns isError: true with no structuredContent and no client schema error', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bhgbrain-conformance-err-'));
    const { ctx, sqlite } = await createConformanceHarness(tempDir);
    const server = buildMcpServer(ctx, { handle: vi.fn() } as unknown as ResourceHandler);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'conformance-client', version: '0.0.0' });

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      await client.listTools();

      const missingId = randomUUID();
      const result = await client.callTool({ name: 'forget', arguments: { id: missingId } });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      const blocks: unknown[] = Array.isArray(result.content) ? result.content : [];
      const [block] = blocks;
      const text = block !== null && typeof block === 'object' && 'text' in block && typeof block.text === 'string'
        ? block.text
        : '{}';
      const payload = JSON.parse(text) as { error?: { code?: string; message?: string } };
      expect(payload.error?.code).toBe('NOT_FOUND');
      expect(payload.error?.message).toContain(missingId);
    } finally {
      await client.close();
      await server.close();
      sqlite.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
