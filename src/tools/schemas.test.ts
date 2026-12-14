import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOL_DEFINITIONS, MCP_TOOL_NAMES } from './schemas.js';
import { handleTool, type ToolContext } from './index.js';
import { buildMcpServer } from '../transport/mcp-server.js';
import type { ResourceHandler } from '../resources/index.js';
import type { StorageManager } from '../storage/index.js';
import type { EmbeddingProvider } from '../embedding/index.js';
import type { WritePipeline } from '../pipeline/index.js';
import type { SearchService } from '../search/index.js';
import type { BackupService } from '../backup/index.js';
import type { HealthService } from '../health/index.js';
import type { MetricsCollector } from '../health/metrics.js';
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

  it('recall, search, remember, and the five read-only tools declare an outputSchema; other tools do not', () => {
    const withOutputSchema = [
      'recall', 'search', 'remember',
      'collections_list', 'category_get', 'revisions_list', 'review_list', 'relate_list',
    ];
    for (const name of withOutputSchema) {
      const tool = MCP_TOOL_DEFINITIONS.find(t => t.name === name)!;
      expect(tool.outputSchema, `${name} should declare outputSchema`).toBeDefined();
    }
    for (const tool of MCP_TOOL_DEFINITIONS) {
      if (withOutputSchema.includes(tool.name)) continue;
      expect((tool as { outputSchema?: unknown }).outputSchema).toBeUndefined();
    }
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
      refs: ['src/tools/index.ts:1295-1296', 'src/backup/index.ts:93-177', 'src/backup/index.ts:212-269'],
      reason: 'Writes a new SQLite snapshot file; retention pruning removes only redundant backup copies, never live memories.',
    },
    restore: {
      class: 'destructive',
      refs: ['src/tools/index.ts:1301-1303', 'src/backup/index.ts:271-402'],
      reason: 'Replaces both stores with an older snapshot, discarding all writes since that backup with no server-tool undo.',
    },
    list: {
      class: 'read',
      refs: ['src/tools/index.ts:1298-1299', 'src/backup/index.ts:188-199'],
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
