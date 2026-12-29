#!/usr/bin/env node

import { Command } from 'commander';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { loadFileConfig, deriveRuntimeConfig, ensureDataDir } from '../config/index.js';
import { RetentionService } from '../backup/retention.js';
import { DistillationService } from '../pipeline/distillation.js';
import { DistillationLLMClient } from '../pipeline/distillation-llm.js';
import { createLogger } from '../health/logger.js';
import { PACKAGE_VERSION } from '../version.js';
import { handleTool, type ToolContext } from '../tools/index.js';
import { isErrorEnvelope } from '../errors/index.js';
import { buildToolContext } from '../context.js';

/**
 * `handleTool` never throws — a classified failure comes back as an
 * `{ error: {...} }` envelope, same as the REST/MCP paths (see
 * src/tools/index.ts) — so every CLI command built on it must check for
 * that shape itself; otherwise a failed operation (a missing id, a bad
 * path, ...) prints the error body and still exits 0, indistinguishable
 * from success to a calling script
 * (align-runtime-entrypoint-contracts task 2.2: "CLI sets a non-zero exit
 * code after printing the envelope"). Pretty-prints `result` exactly as
 * every command already did, and additionally sets `process.exitCode = 1`
 * when it is an error envelope — `process.exitCode` (not `process.exit()`)
 * so any pending stdout write still flushes before the process exits.
 */
function printToolResult(result: unknown): void {
  console.log(JSON.stringify(result, null, 2));
  if (isErrorEnvelope(result)) {
    process.exitCode = 1;
  }
}

async function createContext(): Promise<ToolContext> {
  // Same split as src/index.ts's main(): persist device-id resolution only
  // to the raw file config, never to the environment-overlaid runtime
  // config the rest of the CLI uses (align-runtime-entrypoint-contracts
  // task 1.2).
  const fileConfig = loadFileConfig();
  ensureDataDir(fileConfig);
  const config = deriveRuntimeConfig(fileConfig);
  // strengthen-operational-observability task 1.3: every CLI command prints
  // its actual result as JSON on stdout (see `printToolResult` above) so a
  // calling script can pipe/parse it — structured log lines interleaved on
  // the same stream would corrupt that output. Routed to stderr, mirroring
  // src/index.ts's stdio-transport branch, which reserves stdout for MCP
  // JSON-RPC for the identical reason.
  const logger = createLogger(config, process.stderr);

  // Built through the same composition root the MCP server uses
  // (align-runtime-entrypoint-contracts task 2.1) — see src/context.ts.
  // Before this, the CLI hand-built a structurally different, narrower
  // graph: no metrics on QdrantStore, no query-expansion/rerank providers,
  // WritePipeline/SearchService built with fewer arguments (silently
  // dropping contradiction detection and reranking regardless of
  // configuration), the default SQLite busy-timeout instead of
  // `storage.sqlite_busy_timeout_ms`, and no Qdrant hydration bootstrap at
  // all — so `bhgbrain search`/`bhgbrain list`/etc. could silently behave
  // differently, and see different data, than the same tool invoked over
  // MCP.
  // schedulersManaged: false — the CLI is a one-shot process that never
  // calls .start() on the returned schedulers, so HealthService must not
  // report their unarmed state as degraded (see BuildToolContextOptions).
  const { ctx } = await buildToolContext(config, logger, { schedulersManaged: false });
  return ctx;
}

export function createProgram(createContextImpl: typeof createContext = createContext): Command {
  const program = new Command()
    .name('bhgbrain')
    .description('BHGBrain companion CLI for managing persistent memory')
    // Read from package.json via src/version.ts rather than hardcoded: the
    // literal here had drifted to '1.4.1' while the package was at 1.34.4,
    // so `bhgbrain --version` reported a version 30 minors stale. Same fix
    // task 1.1/1.2 of `complete-mcp-protocol-surface` applied to the MCP
    // `serverInfo.version`; this call site was missed at the time.
    .version(PACKAGE_VERSION);

  program
    .command('list')
    .description('List recent memories')
    .option('-l, --limit <n>', 'Max memories to show', '20')
    .option('-n, --namespace <ns>', 'Namespace', 'global')
    .action(async (opts) => {
      const ctx = await createContextImpl();
      const memories = ctx.storage.sqlite.listMemories(opts.namespace, parseInt(opts.limit));
      for (const m of memories) {
        console.log(`[${m.id.substring(0, 8)}] (${m.type}) ${m.summary}`);
        console.log(`  tags: ${m.tags.join(', ') || 'none'}  importance: ${m.importance}  created: ${m.created_at}`);
      }
      if (memories.length === 0) console.log('No memories found.');
      ctx.storage.sqlite.close();
    });

  program
    .command('search <query>')
    .description('Search memories')
    .option('-m, --mode <mode>', 'Search mode (semantic|fulltext|hybrid)', 'hybrid')
    .option('-l, --limit <n>', 'Max results', '10')
    .option('-n, --namespace <ns>', 'Namespace', 'global')
    .action(async (query, opts) => {
      const ctx = await createContextImpl();
      const result = await handleTool(ctx, 'search', { query, mode: opts.mode, limit: parseInt(opts.limit), namespace: opts.namespace }, 'unknown', undefined, { caller: 'cli' });
      const data = result as { results: Array<{ id: string; score: number; summary: string }> };
      if (data.results) {
        for (const r of data.results) {
          console.log(`[${r.id.substring(0, 8)}] score: ${r.score.toFixed(3)}  ${r.summary}`);
        }
        if (data.results.length === 0) console.log('No results.');
      } else {
        printToolResult(result);
      }
      ctx.storage.sqlite.close();
    });

  program
    .command('show <id>')
    .description('Show full memory details')
    .action(async (id) => {
      const ctx = await createContextImpl();
      const mem = ctx.storage.sqlite.getMemoryById(id);
      if (!mem) {
        console.error(`Memory ${id} not found.`);
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify(mem, null, 2));
      }
      ctx.storage.sqlite.close();
    });

  program
    .command('forget <id>')
    .description('Delete a memory')
    .action(async (id) => {
      const ctx = await createContextImpl();
      const result = await handleTool(ctx, 'forget', { id }, 'unknown', undefined, { caller: 'cli' });
      printToolResult(result);
      ctx.storage.sqlite.close();
    });

  const categoryCmd = program.command('category').description('Manage persistent categories');

  categoryCmd
    .command('list')
    .description('List all categories')
    .action(async () => {
      const ctx = await createContextImpl();
      const result = await handleTool(ctx, 'category_get', {}, 'unknown', undefined, { caller: 'cli' });
      printToolResult(result);
      ctx.storage.sqlite.close();
    });

  categoryCmd
    .command('get <name>')
    .description('Get category content')
    .action(async (name) => {
      const ctx = await createContextImpl();
      const result = await handleTool(ctx, 'category_get', { name }, 'unknown', undefined, { caller: 'cli' });
      printToolResult(result);
      ctx.storage.sqlite.close();
    });

  categoryCmd
    .command('set <name>')
    .description('Set category content')
    .option('-s, --slot <slot>', 'Category slot', 'custom')
    .option('-c, --content <text>', 'Content text')
    .option('-f, --file <path>', 'Read content from file')
    .action(async (name, opts) => {
      const ctx = await createContextImpl();
      let content = opts.content;
      if (opts.file) {
        const { readFileSync } = await import('node:fs');
        content = readFileSync(opts.file, 'utf-8');
      }
      if (!content) {
        console.error('Provide --content or --file');
        process.exit(1);
        return;
      }
      const result = await handleTool(ctx, 'category', { action: 'set', name, slot: opts.slot, content }, 'unknown', undefined, { caller: 'cli' });
      printToolResult(result);
      ctx.storage.sqlite.close();
    });

  const backupCmd = program.command('backup').description('Manage backups');

  backupCmd
    .command('create')
    .description('Create a backup')
    .action(async () => {
      const ctx = await createContextImpl();
      const result = await handleTool(ctx, 'backup', { action: 'create' }, 'unknown', undefined, { caller: 'cli' });
      printToolResult(result);
      ctx.storage.sqlite.close();
    });

  backupCmd
    .command('list')
    .description('List backups')
    .action(async () => {
      const ctx = await createContextImpl();
      const result = await handleTool(ctx, 'backup', { action: 'list' }, 'unknown', undefined, { caller: 'cli' });
      printToolResult(result);
      ctx.storage.sqlite.close();
    });

  backupCmd
    .command('restore <path>')
    .description('Restore from backup')
    .action(async (path) => {
      const ctx = await createContextImpl();
      const result = await handleTool(ctx, 'backup', { action: 'restore', path }, 'unknown', undefined, { caller: 'cli' });
      printToolResult(result);
      ctx.storage.sqlite.close();
    });

  const serverCmd = program.command('server').description('Server management');

  serverCmd
    .command('start')
    .description('Start the BHGBrain server')
    .option('--stdio', 'Use stdio transport')
    .action(async (opts) => {
      const args = opts.stdio ? ['--stdio'] : [];
      const { execFileSync } = await import('node:child_process');
      // fileURLToPath, not `.pathname` (align-runtime-entrypoint-contracts
      // task 3.4): a file: URL's `.pathname` is URL-encoded and, on Windows,
      // keeps a leading slash before the drive letter (e.g. `/C:/...`) — a
      // path Node's own child_process/fs calls do not accept. fileURLToPath
      // applies the platform-correct decode (percent-escaped spaces, `%23`,
      // etc.) and drive-letter handling, matching the conversion isMainModule
      // below already uses for the same reason.
      const entryPath = fileURLToPath(new URL('../index.js', import.meta.url));
      execFileSync(process.execPath, [entryPath, ...args], { stdio: 'inherit' });
    });

  serverCmd
    .command('status')
    .description('Check server health')
    .action(async () => {
      const ctx = await createContextImpl();
      const health = await ctx.health.check();
      console.log(JSON.stringify(health, null, 2));
      ctx.storage.sqlite.close();
    });

  serverCmd
    .command('token')
    .description('Rotate bearer token')
    .action(async () => {
      const { randomBytes } = await import('node:crypto');
      const token = randomBytes(32).toString('hex');
      console.log(`New token: ${token}`);
      console.log(`Set BHGBRAIN_TOKEN=${token} in your environment.`);
    });

  program
    .command('gc')
    .description('Run retention cleanup')
    .option('--dry-run', 'Report candidates without deleting')
    .option('--tier <tier>', 'Limit cleanup to a single tier (T1|T2|T3)')
    .action(async (opts) => {
      const ctx = await createContextImpl();
      const retention = new RetentionService(ctx.config, ctx.storage, ctx.logger, ctx.metrics);
      const result = await retention.runGc({ dryRun: Boolean(opts.dryRun), tier: opts.tier });
      console.log(JSON.stringify(result, null, 2));
      ctx.storage.sqlite.close();
    });

  program
    .command('distill')
    .description('Run memory distillation (clusters T2/T3 episodic memories into T1 semantic memories)')
    .option('--dry-run', 'Report candidate clusters without calling the LLM or writing/archiving anything')
    .action(async (opts) => {
      const ctx = await createContextImpl();
      const llmClient = new DistillationLLMClient(ctx.config, undefined, ctx.metrics);
      const distillation = new DistillationService(ctx.config, ctx.storage, ctx.pipeline, llmClient, ctx.logger, ctx.metrics);
      const result = await distillation.runOnce({ dryRun: Boolean(opts.dryRun) });
      console.log(JSON.stringify(result, null, 2));
      ctx.storage.sqlite.close();
    });

  program
    .command('stats')
    .description('Show memory statistics')
    .option('--by-tier', 'Include tier breakdown')
    .option('--expiring', 'Show memories expiring soon')
    .action(async (opts) => {
      const ctx = await createContextImpl();
      const retention = new RetentionService(ctx.config, ctx.storage, ctx.logger, ctx.metrics);
      const total = ctx.storage.sqlite.countMemories();
      const collections = ctx.storage.sqlite.listCollections();
      const categories = ctx.storage.sqlite.listCategories();
      const dbSize = ctx.storage.sqlite.getDbSizeBytes();

      console.log(`Total memories: ${total}`);
      console.log(`Collections: ${collections.length}`);
      for (const c of collections) {
        console.log(`  ${c.name}: ${c.count} memories`);
      }
      console.log(`Categories: ${categories.length}`);
      for (const c of categories) {
        console.log(`  ${c.name} (${c.slot}) rev ${c.revision}`);
      }
      console.log(`DB size: ${(dbSize / 1024).toFixed(1)} KB`);
      const tierStats = retention.getTierStats();
      console.log(`Archived memories: ${tierStats.archived}`);
      console.log(`Unsynced vectors: ${tierStats.unsynced_vectors}`);
      if (opts.byTier) {
        for (const [tier, count] of Object.entries(tierStats.counts)) {
          console.log(`  ${tier}: ${count}`);
        }
      }
      if (opts.expiring) {
        const expiring = retention.listExpiringSoon(20);
        for (const mem of expiring) {
          console.log(`  ${mem.id.substring(0, 8)} ${mem.retention_tier} expires ${mem.expires_at} ${mem.summary}`);
        }
      }
      ctx.storage.sqlite.close();
    });

  const tierCmd = program.command('tier').description('Inspect and manage retention tiers');

  tierCmd
    .command('show <id>')
    .description('Show retention details for a memory')
    .action(async (id) => {
      const ctx = await createContextImpl();
      const memory = ctx.storage.sqlite.getMemoryById(id);
      if (!memory) {
        console.error(`Memory ${id} not found.`);
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify({
          id: memory.id,
          retention_tier: memory.retention_tier,
          expires_at: memory.expires_at,
          decay_eligible: memory.decay_eligible,
          review_due: memory.review_due,
        }, null, 2));
      }
      ctx.storage.sqlite.close();
    });

  tierCmd
    .command('set <id> <tier>')
    .description('Set retention tier for a memory')
    .action(async (id, tier) => {
      const ctx = await createContextImpl();
      const memory = ctx.storage.sqlite.getMemoryById(id);
      if (!memory) {
        console.error(`Memory ${id} not found.`);
        process.exitCode = 1;
      } else {
        const retention = new RetentionService(ctx.config, ctx.storage, ctx.logger, ctx.metrics);
        const metadata = retention.buildMetadataForTier(tier);
        ctx.storage.sqlite.updateMemory(id, {
          retention_tier: tier,
          expires_at: metadata.expires_at,
          decay_eligible: metadata.decay_eligible,
          review_due: metadata.review_due,
          updated_at: new Date().toISOString(),
        });
        ctx.storage.sqlite.flushIfDirty();
        console.log(JSON.stringify({ ok: true, id, tier }, null, 2));
      }
      ctx.storage.sqlite.close();
    });

  tierCmd
    .command('list')
    .description('List memories by retention tier')
    .requiredOption('--tier <tier>', 'Tier to list')
    .action(async (opts) => {
      const ctx = await createContextImpl();
      const memories = ctx.storage.sqlite.listMemories('global', 200).filter(mem => mem.retention_tier === opts.tier);
      console.log(JSON.stringify(memories.map(mem => ({
        id: mem.id,
        tier: mem.retention_tier,
        expires_at: mem.expires_at,
        summary: mem.summary,
      })), null, 2));
      ctx.storage.sqlite.close();
    });

  const archiveCmd = program.command('archive').description('Inspect and restore archived memories');

  archiveCmd
    .command('list')
    .description('List archived memory summaries')
    .action(async () => {
      const ctx = await createContextImpl();
      const retention = new RetentionService(ctx.config, ctx.storage, ctx.logger, ctx.metrics);
      console.log(JSON.stringify(retention.listArchive(), null, 2));
      ctx.storage.sqlite.close();
    });

  archiveCmd
    .command('search <query>')
    .description('Search archived memory summaries')
    .action(async (query) => {
      const ctx = await createContextImpl();
      const retention = new RetentionService(ctx.config, ctx.storage, ctx.logger, ctx.metrics);
      console.log(JSON.stringify(retention.searchArchive(query), null, 2));
      ctx.storage.sqlite.close();
    });

  archiveCmd
    .command('restore <id>')
    .description('Restore an archived summary into active memory')
    .action(async (id) => {
      const ctx = await createContextImpl();
      const retention = new RetentionService(ctx.config, ctx.storage, ctx.logger, ctx.metrics);
      console.log(JSON.stringify(await retention.restoreArchive(id), null, 2));
      ctx.storage.sqlite.close();
    });

  program
    .command('repair')
    .description('Repair local state from external sources')
    .option('--from-qdrant', 'Hydrate local SQLite from Qdrant Cloud payloads')
    .option('--all-devices', 'Hydrate memories from every device, not just the current one (default: current device only)')
    .option('--re-embed', 'Migrate memories whose embedding stamp differs from the active embedding.provider/model to the active identity')
    .option('--reconcile', 'Verify memories flagged unsynced against Qdrant: confirmed vectors flip the flag without re-embedding, missing ones are re-embedded')
    .option('--include-legacy', 'With --re-embed, also re-embed legacy rows that predate provenance stamping (no stamp at all)')
    .option('--batch-size <n>', 'With --re-embed/--reconcile, memories processed per batch', '50')
    .option('--dry-run', 'With --re-embed/--reconcile, report what would change without making changes')
    .action(async (opts) => {
      if (opts.reEmbed) {
        const ctx = await createContextImpl();
        console.log('[repair] re-embed: scanning for stale embedding stamps...');
        const result = await handleTool(ctx, 'repair', {
          mode: 're-embed',
          include_legacy: Boolean(opts.includeLegacy),
          batch_size: parseInt(opts.batchSize, 10),
          dry_run: Boolean(opts.dryRun),
        }, 'unknown', undefined, { caller: 'cli' });
        printToolResult(result);
        ctx.storage.sqlite.close();
        return;
      }

      if (opts.reconcile) {
        const ctx = await createContextImpl();
        console.log('[repair] reconcile: verifying unsynced vector flags against Qdrant...');
        const result = await handleTool(ctx, 'repair', {
          mode: 'reconcile',
          batch_size: parseInt(opts.batchSize, 10),
          dry_run: Boolean(opts.dryRun),
        }, 'unknown', undefined, { caller: 'cli' });
        printToolResult(result);
        ctx.storage.sqlite.close();
        return;
      }

      if (!opts.fromQdrant) {
        console.error('Please specify a repair source. Available: --from-qdrant, --re-embed, --reconcile');
        process.exitCode = 1;
        return;
      }
      const ctx = await createContextImpl();
      console.log('[repair] scanning Qdrant collections...');
      const deviceId = ctx.config.device?.id ?? null;
      const allDevices = Boolean(opts.allDevices);
      if (allDevices) {
        console.log('[repair] scope: all devices');
      } else if (deviceId) {
        console.log(`[repair] scope: current device only (device_id=${deviceId}); use --all-devices to hydrate every device`);
      }
      const hydrated = await ctx.storage.bootstrapFromQdrant(undefined, { deviceId, allDevices });
      console.log(`[repair] hydrated ${hydrated} memories from Qdrant`);
      ctx.storage.sqlite.close();
    });

  program
    .command('health')
    .description('Check system health')
    .action(async () => {
      const ctx = await createContextImpl();
      const health = await ctx.health.check();
      console.log(JSON.stringify(health, null, 2));
      ctx.storage.sqlite.close();
    });

  program
    .command('audit')
    .description('Show audit log')
    .option('-l, --limit <n>', 'Max entries', '50')
    .action(async (opts) => {
      const ctx = await createContextImpl();
      const entries = ctx.storage.sqlite.listAudit(parseInt(opts.limit));
      for (const e of entries) {
        console.log(`[${e.timestamp}] ${e.operation} ${e.memory_id ?? ''} ns:${e.namespace} client:${e.client_id}`);
      }
      if (entries.length === 0) console.log('No audit entries.');
      ctx.storage.sqlite.close();
    });

  return program;
}

export async function runCli(argv = process.argv): Promise<void> {
  try {
    await createProgram().parseAsync(argv);
  } catch (err) {
    console.error('Fatal error:', err);
    process.exit(1);
  }
}

function isMainModule(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  const here = fileURLToPath(import.meta.url);
  // Resolve through symlinks/junctions so a linked or globally-installed bin
  // (which may be reached via a junction on Windows) still matches.
  const resolve = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return resolve(here) === resolve(invoked);
}

if (isMainModule()) {
  void runCli();
}
