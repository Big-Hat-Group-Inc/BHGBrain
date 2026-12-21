import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  readFileSync, writeFileSync, existsSync, renameSync, statSync, unlinkSync, openSync, closeSync, fsyncSync,
  chmodSync, createWriteStream,
} from 'node:fs';
import type { WriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  MemoryRecord,
  MemoryOrigin,
  CategoryRecord,
  AuditEntry,
  ArchiveRecord,
  RecallFeedbackEntry,
  MemoryRevisionRecord,
  MemoryLinkRecord,
  MemoryLinkRelation,
  RetentionTier,
  TierStats,
  RecallFilter,
  VectorDriftCause,
} from '../domain/types.js';
import { mapQdrantPayloadToMemoryFields } from './payload-mapper.js';

type SqlValue = string | number | null | Uint8Array;
export type SqlParams = SqlValue[];

type SqlRow = Record<string, SqlValue | undefined>;

type MemoryRecordWithoutEmbedding = Omit<MemoryRecord, 'embedding'>;

// Fields `insertMemory` fills in with a store-level default (via `??`) when the
// caller omits them, so the write-time shape is legitimately narrower than the
// fully-populated row every read path returns. Modeling this explicitly (rather
// than requiring every caller/test fixture to restate the defaults) keeps the
// type honest about what insertMemory actually accepts without widening the
// read-side `MemoryRecordWithoutEmbedding` contract other methods rely on.
type MemoryInsertDefaultableField =
  | 'retention_tier'
  | 'expires_at'
  | 'decay_eligible'
  | 'review_due'
  | 'archived'
  | 'vector_synced'
  | 'pinned'
  | 'origin'
  | 'confidence';
type NewMemoryRecord =
  Omit<MemoryRecordWithoutEmbedding, MemoryInsertDefaultableField>
  & Partial<Pick<MemoryRecordWithoutEmbedding, MemoryInsertDefaultableField>>;

// The symbol is deliberately module-private: callers can hold a token that
// `beginLifecycleOperation` returned, but cannot manufacture one accepted by
// the store. The runtime identity check in `assertMutableAllowed` is the
// authority boundary; the brand makes accidental misuse visible to TypeScript.
declare const lifecycleOperationTokenBrand: unique symbol;
export type LifecycleOperationToken = {
  readonly [lifecycleOperationTokenBrand]: true;
};

export interface AccessUpdate {
  id: string;
  access_count: number;
  last_accessed: string;
  expires_at?: string | null;
  retention_tier?: RetentionTier;
  review_due?: string | null;
}

export interface CategoryHeader {
  name: string;
  slot: string;
  updated_at: string;
  revision: number;
  content_length: number;
}

export interface CategoryContentSlice {
  content: string;
  // Character length of `content` as counted by SQLite's LENGTH(), i.e. the same
  // unit as CategoryHeader.content_length. Deliberately NOT the JS UTF-16
  // `content.length` — those disagree for astral-plane characters, which is the
  // mismatch this type exists to avoid at the call site.
  length: number;
}

export interface CollectionRecord {
  name: string;
  namespace: string;
  embedding_model: string;
  embedding_dimensions: number;
}

export interface BootstrapSectionRow {
  namespace: string;
  section_number: number;
  status: 'pending' | 'complete';
  memory_ids: string[];
  updated_at: string;
}

export interface ActivateDatabaseImageOptions {
  // When set, the candidate image's `memories` row count is checked, once
  // pre-activation in a scratch copy and once more post-activation against
  // the live reopened database, against this value. A mismatch at either
  // point rolls back to the preserved pre-restore image instead of leaving
  // a partially-activated or unverifiable database live.
  expectedMemoryCount?: number;
}

export interface SqliteStorage {
  init(): Promise<void>;
  reloadFromDisk(): Promise<void>;
  activateDatabaseImage(image: Buffer, options?: ActivateDatabaseImageOptions): Promise<void>;
  flush(): void;
  flushIfDirty(): void;
  scheduleDeferredFlush(): void;
  cancelDeferredFlush(): void;
  insertMemory(mem: NewMemoryRecord): void;
  updateMemory(id: string, fields: Partial<MemoryRecordWithoutEmbedding>): void;
  updateMemoryWithHistory(
    id: string,
    fields: Partial<MemoryRecordWithoutEmbedding>,
    history?: { priorContent: string; revisedAt: string; audit: AuditEntry },
  ): void;
  deleteMemory(id: string): boolean;
  deleteMemoriesByIds(ids: string[], lifecycleToken?: LifecycleOperationToken): number;
  stageDeletionIntent(ids: string[], options?: { lifecycleToken?: LifecycleOperationToken }): void;
  clearDeletionIntent(ids: string[], options?: { lifecycleToken?: LifecycleOperationToken; vectorSynced?: boolean }): void;
  getMemoryById(id: string, includeArchived?: boolean): MemoryRecordWithoutEmbedding | null;
  getMemoryByChecksum(namespace: string, checksum: string, collection?: string): MemoryRecordWithoutEmbedding | null;
  listMemories(namespace: string, limit: number, cursor?: string, nowIso?: string): MemoryRecordWithoutEmbedding[];
  listMemoriesInCollection(namespace: string, collection: string, limit: number, cursor?: string, nowIso?: string): MemoryRecordWithoutEmbedding[];
  listPinnedMemories(namespace: string): MemoryRecordWithoutEmbedding[];
  countPinnedMemories(namespace: string): number;
  countMemories(namespace?: string, nowIso?: string): number;
  countMemoriesInCollection(namespace: string, collection: string, nowIso?: string): number;
  fullTextSearch(namespace: string, query: string, limit: number, collection?: string, filter?: RecallFilter, nowIso?: string): Array<{ id: string; rank: number }>;
  markStale(memoryId: string): void;
  getStaleMemories(importanceBelow: number, limit: number): MemoryRecordWithoutEmbedding[];
  listStaleCandidateIds(cutoffIso: string): string[];
  touchMemory(id: string): void;
  recordAccess(
    id: string,
    accessCount: number,
    lastAccessed: string,
    expiresAt?: string | null,
    retentionTier?: RetentionTier,
    reviewDue?: string | null,
  ): void;
  markVectorSync(
    id: string, synced: boolean,
    options?: { lifecycleToken?: LifecycleOperationToken; embeddingModel?: string | null },
  ): void;
  markVectorSyncFailure(
    id: string, error: string, permanent: boolean,
    options?: { lifecycleToken?: LifecycleOperationToken },
  ): void;
  markVectorsSyncBatch(ids: string[], synced: boolean, options?: { lifecycleToken?: LifecycleOperationToken }): void;
  markAllVectorsSyncState(synced: boolean, options?: { lifecycleToken?: LifecycleOperationToken }): number;
  recordAccessBatch(updates: AccessUpdate[]): void;
  listStalePayloads(limit: number, afterId?: string): MemoryRecordWithoutEmbedding[];
  markPayloadsRefreshed(ids: string[]): void;
  markPayloadsDrifted(ids: string[]): void;
  listExpiredMemories(nowIso: string, tier?: RetentionTier): MemoryRecordWithoutEmbedding[];
  listExpiredMemoriesPage(
    nowIso: string, limit: number, cursor?: string, tier?: RetentionTier,
  ): MemoryRecordWithoutEmbedding[];
  countExpiredDeletableMemories(nowIso: string, tier?: RetentionTier): number;
  listReviewCandidates(nowIso: string, limit?: number): MemoryRecordWithoutEmbedding[];
  listReviewDue(namespace: string, before: string, limit: number, cursor?: string): MemoryRecordWithoutEmbedding[];
  listExpiringMemories(nowIso: string, untilIso: string, limit: number): MemoryRecordWithoutEmbedding[];
  countExpiringMemories(nowIso: string, untilIso: string): number;
  countByTier(): Record<RetentionTier, number>;
  getTierStats(): TierStats[];
  setRetentionDegraded(
    degraded: boolean, message?: string | null, completedAt?: string, lifecycleToken?: LifecycleOperationToken,
  ): void;
  getRetentionDegraded(): { degraded: boolean; message: string | null; last_success_at: string | null };
  recordDistillationRun(result: { distilled: number; skipped: number; degraded: boolean }, completedAt?: string): void;
  getDistillationState(): {
    last_run_at: string | null; last_run_degraded: boolean; distilled_total: number; skipped_total: number;
  };
  listDistillationCollections(): Array<{ namespace: string; collection: string }>;
  getDistillationCursor(namespace: string, collection: string): number;
  setDistillationCursor(namespace: string, collection: string, offset: number): void;
  countArchivedMemories(): number;
  countUnsyncedVectors(): number;
  listMemoriesNeedingVectorSync(limit: number, cursor?: string): MemoryRecordWithoutEmbedding[];
  getExpectedEmbeddingIdentity(): string | null;
  adoptEmbeddingIdentityIfAbsent(identity: string): void;
  setExpectedEmbeddingIdentity(identity: string): void;
  getVectorDriftState(): { cause: VectorDriftCause | null; message: string | null; updated_at: string | null };
  setVectorDriftState(cause: VectorDriftCause | null, message?: string | null): void;
  countMemoriesWithStaleEmbeddingStamp(activeIdentity: string, includeLegacy: boolean): number;
  listMemoriesWithStaleEmbeddingStamp(
    activeIdentity: string, includeLegacy: boolean, limit: number, cursor?: string,
  ): MemoryRecordWithoutEmbedding[];
  listMemoryChecksums(): Array<{ id: string; checksum: string }>;
  archiveMemory(memory: MemoryRecordWithoutEmbedding, expiredAt: string, lifecycleToken?: LifecycleOperationToken): void;
  listArchive(limit: number): ArchiveRecord[];
  searchArchive(query: string, limit: number): ArchiveRecord[];
  searchArchived(namespace: string, query: string, limit: number): ArchiveRecord[];
  getArchiveByMemoryId(memoryId: string): ArchiveRecord | null;
  deleteArchive(memoryId: string): void;
  insertRevision(memoryId: string, revision: number, content: string, updatedAt: string, updatedBy?: string): void;
  insertNextRevision(memoryId: string, content: string, updatedAt: string, updatedBy?: string): number;
  listRevisions(memoryId: string): MemoryRevisionRecord[];
  pruneAuditLog(maxEntries: number, lifecycleToken?: LifecycleOperationToken): number;
  pruneRevisions(maxPerMemory: number, lifecycleToken?: LifecycleOperationToken): number;
  addMemoryLink(
    namespace: string, fromId: string, toId: string, relation: MemoryLinkRelation, createdBy: string | null,
  ): { record: MemoryLinkRecord; created: boolean };
  listMemoryLinks(
    memoryId: string, options?: { relation?: MemoryLinkRelation },
  ): Array<MemoryLinkRecord & { direction: 'outgoing' | 'incoming' }>;
  removeMemoryLink(fromId: string, toId: string, relation: MemoryLinkRelation): boolean;
  getDbSizeBytes(): number;
  isFts5Available(): boolean;
  setCategory(name: string, slot: string, content: string): CategoryRecord;
  getCategory(name: string): CategoryRecord | null;
  listCategories(): CategoryRecord[];
  deleteCategory(name: string): boolean;
  createCollection(namespace: string, name: string, embeddingModel: string, embeddingDimensions: number): void;
  updateAllCollectionEmbeddingIdentity(embeddingModel: string, embeddingDimensions: number): void;
  getCollection(namespace: string, name: string): CollectionRecord | null;
  listCollections(namespace?: string): Array<{ name: string; count: number }>;
  deleteCollection(namespace: string, name: string): boolean;
  deleteMemoriesInCollection(namespace: string, collection: string): { deleted: number; ids: string[] };
  insertAudit(entry: AuditEntry, lifecycleToken?: LifecycleOperationToken): void;
  listAudit(limit: number): AuditEntry[];
  recordFeedback(entry: RecallFeedbackEntry): void;
  insertBackupMeta(path: string, sizeBytes: number, memoryCount: number, checksum: string): void;
  listBackups(): Array<{ path: string; size_bytes: number; memory_count: number; created_at: string }>;
  deleteBackupMeta(path: string): void;
  exportData(): Buffer;
  exportDataToFile(): { path: string; sizeBytes: number };
  getDatabasePath(): string;
  healthCheck(): boolean;
  close(): void;
  beginLifecycleOperation(reason: string): LifecycleOperationToken;
  endLifecycleOperation(lifecycleToken: LifecycleOperationToken, reason?: string): void;
  isLifecycleOperationInProgress(): boolean;
  getLifecycleOperation(): string | null;
  getMemoriesByIds(ids: string[]): MemoryRecordWithoutEmbedding[];
  listMemoryIdsInCollection(namespace: string, collection: string): string[];
  listMemoryIds(): Set<string>;
  upsertMemoryFromPayload(id: string, payload: Record<string, unknown>): boolean;
  hydrateBatch(
    points: Array<{ id: string; payload: Record<string, unknown> }>,
    existingIds: Set<string>,
  ): { hydrated: number; failures: Array<{ id: string; error: string }> };
  listCategoryHeaders(): CategoryHeader[];
  getCategoryContentSlice(name: string, maxChars: number): CategoryContentSlice | null;

  // Bootstrap session methods
  createBootstrapSession(namespace: string, totalSections: number): void;
  getBootstrapSession(namespace: string): BootstrapSectionRow[];
  updateBootstrapSection(namespace: string, sectionNumber: number, status: 'pending' | 'complete', memoryIds: string[]): void;
  resetBootstrapSection(namespace: string, sectionNumber: number): string[];
  getBootstrapSectionMemoryIds(namespace: string, sectionNumber: number): string[];
  clearBootstrapSection(namespace: string, sectionNumber: number): void;
  bootstrapSessionExists(namespace: string): boolean;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL DEFAULT 'global',
  collection TEXT NOT NULL DEFAULT 'general',
  type TEXT NOT NULL CHECK(type IN ('episodic','semantic','procedural')),
  category TEXT,
  content TEXT NOT NULL,
  summary TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'cli',
  checksum TEXT NOT NULL,
  importance REAL NOT NULL DEFAULT 0.5,
  retention_tier TEXT NOT NULL DEFAULT 'T2',
  expires_at TEXT,
  decay_eligible INTEGER NOT NULL DEFAULT 1,
  review_due TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_operation TEXT NOT NULL DEFAULT 'ADD',
  merged_from TEXT,
  derived_from TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  vector_synced INTEGER NOT NULL DEFAULT 1,
  vector_sync_error TEXT,
  payload_synced INTEGER NOT NULL DEFAULT 1,
  deletion_pending INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  device_id TEXT,
  embedding_model TEXT,
  origin TEXT,
  confidence REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_accessed TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_checksum ON memories(namespace, checksum);
CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(namespace, type);
CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
CREATE INDEX IF NOT EXISTS idx_memories_stale ON memories(stale, importance);
CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_tier ON memories(namespace, collection, retention_tier);
CREATE INDEX IF NOT EXISTS idx_memories_expiry ON memories(decay_eligible, expires_at);
CREATE INDEX IF NOT EXISTS idx_memories_archived ON memories(archived);
CREATE INDEX IF NOT EXISTS idx_memories_vector_synced ON memories(vector_synced);
CREATE INDEX IF NOT EXISTS idx_memories_deletion_pending ON memories(deletion_pending);

-- trim-sqlite-query-and-health-overhead task 1.1: covering indexes for the
-- hot list/sweep predicates so SQLite can satisfy ORDER BY from the index
-- (no temp B-tree sort) and the staleness/vector-sync sweeps can index-seek
-- instead of full-scanning. idx_memories_ns_created and
-- idx_memories_ns_coll_created subsume the leftmost prefixes of the
-- dropped idx_memories_namespace / idx_memories_collection above, so
-- those two are dropped here rather than kept alongside (net +4/-2 indexes).
CREATE INDEX IF NOT EXISTS idx_memories_ns_created ON memories(namespace, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_memories_ns_coll_created ON memories(namespace, collection, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_memories_stale_accessed ON memories(stale, last_accessed);
CREATE INDEX IF NOT EXISTS idx_memories_unsynced_created ON memories(vector_synced, created_at, id);
-- refresh-vector-payload-after-reads: partial, so the once-a-minute "is
-- anything stale?" question costs nothing on a store where nothing is.
CREATE INDEX IF NOT EXISTS idx_memories_payload_stale ON memories(id) WHERE payload_synced = 0;
DROP INDEX IF EXISTS idx_memories_namespace;
DROP INDEX IF EXISTS idx_memories_collection;

-- bound-corpus-scale-workflows task 2.4: covering indexes for the
-- expiry/pinned selectors, verified against EXPLAIN QUERY PLAN (at a
-- realistic multi-namespace row count, since SQLite's planner falls back to
-- coarse heuristics without ANALYZE/sqlite_stat1, which this codebase never
-- runs) to eliminate both a corpus-wide SCAN and a "USE TEMP B-TREE FOR
-- ORDER BY". idx_memories_tier_review_due and idx_memories_pinned_updated
-- replace idx_memories_review_due/idx_memories_pinned (now dropped below)
-- by appending the ORDER BY's tie-break/sort column so the index alone
-- satisfies the query's ordering; idx_memories_archived_expiry is new,
-- covering a selector that previously matched no index's leading column at
-- all (a full SCAN memories before this).
--
-- A fourth candidate, idx_memories_archived_created (archived, created_at,
-- id), covers the re-embed migration's listMemoriesWithStaleEmbeddingStamp
-- selector (embedding_model != ? is never seekable by any index, but
-- archived = 0 plus its ORDER BY created_at ASC, id ASC both are). It IS
-- added below, but only alongside explicit INDEXED BY hints on the three
-- other hot queries that also filter archived = 0 and order by created_at
-- (listMemories, listMemoriesInCollection, listMemoriesNeedingVectorSync):
-- measured at 20k rows across 5 namespaces with no ANALYZE stats (this
-- codebase's actual runtime condition), the planner preferred this new
-- index over each of their own narrower, hotter-path indexes
-- (idx_memories_ns_created, idx_memories_ns_coll_created,
-- idx_memories_unsynced_created) once it existed -- trading a narrow seek
-- for a corpus-wide archived=0 scan filtered post-hoc, a real regression.
-- The INDEXED BY hints in those three query strings pin them back to their
-- original indexes regardless of what the cost-based planner would guess
-- without ANALYZE stats, so the new index only ever helps the selector it
-- was built for. See the EXPLAIN QUERY PLAN tests in sqlite.test.ts
-- ("composite index EXPLAIN QUERY PLAN") for both halves of this: the new
-- index winning for listMemoriesWithStaleEmbeddingStamp, and the pinned
-- three still winning their own indexes with the new one present.
CREATE INDEX IF NOT EXISTS idx_memories_tier_review_due ON memories(retention_tier, review_due, id);
CREATE INDEX IF NOT EXISTS idx_memories_pinned_updated ON memories(namespace, pinned, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_archived_expiry ON memories(archived, expires_at);
CREATE INDEX IF NOT EXISTS idx_memories_archived_created ON memories(archived, created_at, id);
DROP INDEX IF EXISTS idx_memories_review_due;
DROP INDEX IF EXISTS idx_memories_pinned;

-- memories_fts is intentionally NOT created here. It is derived data
-- (rebuildable from memories at any time) whose *shape* depends on runtime
-- FTS5 capability: an FTS5 virtual table (porter/unicode61 tokenizer, BM25
-- ranking) when this SQLite build supports it, or the legacy plain LIKE-
-- matched table otherwise. ensureFtsSchema() (called from openDatabase(),
-- after the FTS5 capability probe) creates/migrates it to the right shape on
-- every startup, idempotently. See openspec/changes/upgrade-fulltext-to-fts5.

CREATE TABLE IF NOT EXISTS categories (
  name TEXT NOT NULL,
  slot TEXT NOT NULL CHECK(slot IN ('company-values','architecture','coding-requirements','custom')),
  content TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (name)
);

CREATE TABLE IF NOT EXISTS collections (
  name TEXT NOT NULL,
  namespace TEXT NOT NULL DEFAULT 'global',
  embedding_model TEXT,
  embedding_dimensions INTEGER,
  created_at TEXT NOT NULL,
  PRIMARY KEY (namespace, name)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  namespace TEXT NOT NULL,
  operation TEXT NOT NULL,
  memory_id TEXT,
  client_id TEXT NOT NULL DEFAULT 'unknown',
  details TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp DESC);

CREATE TABLE IF NOT EXISTS backup_metadata (
  path TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  memory_count INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  UNIQUE(memory_id, revision)
);

CREATE TABLE IF NOT EXISTS memory_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  tier TEXT NOT NULL,
  namespace TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expired_at TEXT NOT NULL,
  access_count INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_memory_archive_memory_id ON memory_archive(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_archive_expired_at ON memory_archive(expired_at DESC);

-- Append-only usefulness-feedback events (add-recall-feedback-signal). Each
-- feedback tool call inserts one row; never mutated or collapsed into a
-- running total on memories. Purely additive and otherwise inert in this
-- version - no ranking, lifecycle, or search-behavior effect reads this
-- table yet. See openspec/changes/add-recall-feedback-signal.
CREATE TABLE IF NOT EXISTS recall_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  query TEXT,
  score REAL,
  useful INTEGER NOT NULL CHECK(useful IN (0,1)),
  client_id TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recall_feedback_memory_id ON recall_feedback(memory_id);
CREATE INDEX IF NOT EXISTS idx_recall_feedback_created_at ON recall_feedback(created_at DESC);

CREATE TABLE IF NOT EXISTS bootstrap_sessions (
  namespace TEXT NOT NULL,
  section_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','complete')),
  memory_ids TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, section_number)
);

-- Single-row state for the most recent cleanup (GC) run, so HealthService can
-- surface a degraded retention signal and cleanup lag (time since the last
-- clean run) without holding that state only in the in-memory
-- RetentionService (which does not survive a restart or run inside a
-- different process than the one polling health).
CREATE TABLE IF NOT EXISTS retention_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  degraded INTEGER NOT NULL DEFAULT 0,
  message TEXT,
  last_success_at TEXT,
  updated_at TEXT NOT NULL
);

-- Single-row state for the most recent distillation job run, so
-- HealthService can surface a retention.distillation rollup (last-run
-- timestamp, last-run degraded flag, cumulative counts) that survives a
-- restart and works across processes, mirroring retention_state above.
-- See add-memory-distillation.
CREATE TABLE IF NOT EXISTS distillation_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_run_at TEXT,
  last_run_degraded INTEGER NOT NULL DEFAULT 0,
  distilled_total INTEGER NOT NULL DEFAULT 0,
  skipped_total INTEGER NOT NULL DEFAULT 0
);

-- Per-namespace/collection deterministic rotation cursor for distillation's
-- candidate cap (retention.distillation.max_candidates_per_collection):
-- when a collection has more eligible T2/T3 episodic candidates than the
-- cap, one run clusters only a cap-sized window of them (in stable id
-- order) starting at cursor_offset, and advances the cursor by the window
-- size so the next run covers the following slice — eventually rotating
-- through the whole candidate pool instead of always reprocessing the same
-- prefix and starving the rest. See bound-corpus-scale-workflows task 2.1.
CREATE TABLE IF NOT EXISTS distillation_collection_state (
  namespace TEXT NOT NULL,
  collection TEXT NOT NULL,
  cursor_offset INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, collection)
);

-- Single-row record of the store's expected embedding identity
-- (<provider>/<model>@<dimensions>), adopted on the first vector-producing
-- write after this table is empty and updated only when a re-embed
-- migration completes. Independent of Qdrant availability so startup/health
-- mismatch detection works even when Qdrant is unreachable. See
-- openspec/changes/stamp-embedding-provenance.
CREATE TABLE IF NOT EXISTS embedding_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  identity TEXT NOT NULL,
  adopted_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- strengthen-operational-observability task 3.3: persists the most recent
-- restore/reconcile vector-drift cause (see VectorDriftCause /
-- StorageManager.detectAndMarkVectorDrift's 'mode') past the one-shot
-- restore response that originally discovered it, so a LATER /health poll —
-- while background reconciliation is still catching up, or after it gave up
-- retrying — can still distinguish "the embedding model changed" from "a
-- transient Qdrant read failure" from "an ordinary checksum mismatch"
-- instead of collapsing all three into one generic "reconciling" message.
-- Singleton row (id=1), same shape as embedding_state above. cause IS NULL
-- means no drift is on record (a fresh install, or the last one fully
-- resolved) — see SqliteStore.getVectorDriftState/setVectorDriftState.
CREATE TABLE IF NOT EXISTS vector_drift_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cause TEXT,
  message TEXT,
  updated_at TEXT NOT NULL
);

-- Per-Qdrant-collection durable progress for bootstrapFromQdrant's
-- vector-to-SQLite hydration (align-runtime-entrypoint-contracts task 3.1):
-- previously hydration tracked no state at all, so one collection's scroll
-- failing mid-run aborted every remaining collection for that pass, and the
-- automatic startup hook only ever ran while countMemories() === 0 — a
-- non-zero local row count (even from just one successfully-hydrated
-- collection) permanently suppressed retrying the rest. Recording status
-- per collection lets bootstrapFromQdrant skip already-'complete'
-- collections on a later call (cheap: it still lists collections, just
-- doesn't rescroll ones already done) while resuming exactly the
-- 'failed'/never-attempted ones — on a later process startup or an explicit
-- repair --from-qdrant call, until every discovered collection converges
-- to 'complete'. See design.md decision 2.
CREATE TABLE IF NOT EXISTS bootstrap_hydration_state (
  collection_name TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('complete', 'failed')),
  hydrated_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

-- Directed, typed edges between memories (add-memory-links). A brand-new
-- table, not a column on memories, so a plain CREATE TABLE IF NOT EXISTS
-- covers existing databases on next startup with no ALTER TABLE step.
-- namespace is denormalized onto the row (redundant with the memories it
-- points at) following the memory_archive precedent above, so link
-- listing/scoping never needs a join.
CREATE TABLE IF NOT EXISTS memory_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK(relation IN ('refines','contradicts','derived_from','about_same_entity','follows')),
  created_at TEXT NOT NULL,
  created_by TEXT,
  UNIQUE(from_id, to_id, relation)
);

CREATE INDEX IF NOT EXISTS idx_memory_links_from ON memory_links(from_id);
CREATE INDEX IF NOT EXISTS idx_memory_links_to ON memory_links(to_id);
CREATE INDEX IF NOT EXISTS idx_memory_links_namespace ON memory_links(namespace);
`;

// SQLite-lock retry/backoff (audit follow-up 2026-06-05, task 4.2; revisited by
// migrate-sqlite-to-native-engine): this store runs on `node:sqlite`'s
// `DatabaseSync`, a single, synchronous, in-process native SQLite connection —
// still no separate database server and no OS-level file lock contended by
// concurrent connections, since every read/write goes through this one
// `DatabaseSync` instance in this one Node.js process. There is therefore no
// "SQLite is locked by another writer" condition for a retry-with-backoff
// wrapper to recover from; the closest real failure (a native exception from a
// malformed statement or constraint violation) is not a transient
// lock-contention error and should not be retried. Per the
// `retention-and-degradation` spec's "In-process store documents retry as
// no-op" scenario, this is intentionally not implemented rather than
// asserting an unimplemented contract — see
// `openspec/changes/add-operations-security-reliability/specs/
// retention-and-degradation/spec.md`.
export class SqliteStore implements SqliteStorage {
  private db!: DatabaseSync;
  private dbPath: string;
  private lifecycleOperation: string | null = null;
  private lifecycleToken: LifecycleOperationToken | null = null;
  // Startup FTS5 capability probe result (openspec/changes/upgrade-fulltext-to-fts5,
  // task 1.1; migrate-sqlite-to-native-engine task 1.7). `node:sqlite`'s bundled
  // SQLite build compiles in the `fts5` virtual table module, so this probes
  // (rather than assumes) availability and is expected to report `true` here —
  // the probe itself stays engine-agnostic and authoritative, per design.md, so
  // it also correctly reports `false` again if ever run against a build that
  // omits fts5. Drives `ensureFtsSchema()`'s choice of table shape and
  // `fullTextSearch`'s choice of query strategy, and is consumed by
  // HealthService to surface a legacy-fulltext fallback condition visibly
  // rather than silently, per the "Missing FTS5 support SHALL degrade
  // gracefully and visibly" requirement.
  private ftsAvailable = false;

  // Prepared-statement cache (trim-sqlite-query-and-health-overhead task 3.1):
  // fixed-SQL hot-path queries (getMemoryById, countMemories, countByTier,
  // countUnsyncedVectors, countArchivedMemories, listAudit) are compiled once
  // per database handle and reused via `preparedStatement()`/`queryOneCached()`/
  // `queryAllCached()` below, instead of `db.prepare()` recompiling the same
  // SQL text on every call. Keyed by exact SQL string — the key space is the
  // fixed set of literals at those call sites, so no size bound is needed.
  // Dynamically assembled SQL (cursor/filter variants elsewhere in this file)
  // keeps using the prepare-per-call `execSql`/`queryAll`/`queryOne` path.
  private preparedStatements = new Map<string, StatementSync>();
  private savepointSequence = 0;

  constructor(private dataDir: string, private options: { busyTimeoutMs?: number } = {}) {
    this.dbPath = join(dataDir, 'brain.db');
  }

  /**
   * Executes a single SQL statement with no result rows (INSERT/UPDATE/DELETE/
   * single-statement DDL). One of three private helpers
   * (`execSql`/`queryAll`/`queryOne`) that encapsulate `DatabaseSync`'s
   * `prepare()`/`run()`/`all()`/`get()` idiom so the ~80 call sites below never
   * touch the engine directly (migrate-sqlite-to-native-engine task 1.1).
   */
  private execSql(sql: string, params: SqlParams = []): void {
    this.db.prepare(sql).run(...params);
  }

  /** Runs `sql` and returns every result row. */
  private queryAll(sql: string, params: SqlParams = []): SqlRow[] {
    return this.db.prepare(sql).all(...params).map(row => this.getRow(row));
  }

  /** Runs `sql` and returns the first result row, or `null` if there is none. */
  private queryOne(sql: string, params: SqlParams = []): SqlRow | null {
    const row = this.db.prepare(sql).get(...params);
    return row === undefined ? null : this.getRow(row);
  }

  /**
   * Returns a cached `StatementSync` for `sql`, compiling it once per
   * database handle and reusing it thereafter (task 3.1). Only for
   * fixed-SQL call sites; the caller re-binds params on every `get()`/
   * `all()` call, which `node:sqlite`'s `StatementSync` supports directly
   * (no explicit `reset()` step exists on this API).
   */
  private preparedStatement(sql: string): StatementSync {
    let stmt = this.preparedStatements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.preparedStatements.set(sql, stmt);
    }
    return stmt;
  }

  /** Cached-statement counterpart to `queryOne`, for fixed-SQL call sites. */
  private queryOneCached(sql: string, params: SqlParams = []): SqlRow | null {
    const row = this.preparedStatement(sql).get(...params);
    return row === undefined ? null : this.getRow(row);
  }

  /** Cached-statement counterpart to `queryAll`, for fixed-SQL call sites. */
  private queryAllCached(sql: string, params: SqlParams = []): SqlRow[] {
    return this.preparedStatement(sql).all(...params).map(row => this.getRow(row));
  }

  /**
   * Runs a local projection mutation inside a savepoint. Savepoints compose
   * with callers that already own a transaction, unlike unconditional BEGIN.
   * If cleanup itself fails, preserve the originating error and attach the
   * cleanup failure for structured callers/tests instead of masking it.
   */
  private withSavepoint<T>(operation: string, work: () => T): T {
    const name = `sp_${operation.replace(/[^a-z0-9_]/gi, '_')}_${++this.savepointSequence}`;
    this.execSql(`SAVEPOINT ${name}`);
    try {
      const value = work();
      this.execSql(`RELEASE ${name}`);
      return value;
    } catch (primary) {
      let cleanupError: unknown;
      try {
        this.execSql(`ROLLBACK TO ${name}`);
        this.execSql(`RELEASE ${name}`);
      } catch (err) {
        cleanupError = err;
      }
      if (cleanupError && primary instanceof Error) {
        Object.defineProperty(primary, 'rollbackError', {
          value: cleanupError,
          enumerable: false,
          configurable: true,
        });
      }
      throw primary;
    }
  }

  /**
   * Opens (creating if absent) `this.dbPath` directly with `DatabaseSync` — no
   * whole-file read — applies the WAL pragmas, runs column migrations and
   * `SCHEMA_SQL`, and re-probes FTS5 support. Shared by `init()`,
   * `reloadFromDisk()`, and `activateDatabaseImage()` so all three open paths
   * stay identical.
   */
  private openDatabase(): void {
    // A cached Statement is bound to the `DatabaseSync` handle that compiled
    // it; every path that assigns a new `this.db` (init/reloadFromDisk/
    // activateDatabaseImage all funnel through here) must invalidate the
    // cache first, or a later cached-query call would run against a closed
    // handle (task 3.2 — "must never outlive its Database handle").
    this.preparedStatements.clear();
    this.db = new DatabaseSync(this.dbPath);
    // WAL: page-level journaling instead of sql.js's whole-file export/rewrite.
    // synchronous=NORMAL: durable at every commit (fsynced on WAL checkpoint
    // boundaries) without paying full-fsync cost per write; only an OS/power
    // failure (not an application crash) can lose the last few commits — see
    // design.md "Pragmas at open".
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    const busyTimeoutMs = this.options.busyTimeoutMs ?? 5_000;
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.min(60_000, Math.trunc(busyTimeoutMs)))}`);
    // Run column migrations BEFORE SCHEMA_SQL so new indexes (e.g. idx_memories_tier)
    // that reference retention_tier don't fail on an existing DB that predates the column.
    this.ensureMemoryColumns();
    this.db.exec(SCHEMA_SQL);
    this.ensureArchiveIdentityConstraint();
    this.ftsAvailable = this.probeFts5Support();
    this.ensureFtsSchema();
  }

  async init(): Promise<void> {
    this.openDatabase();
  }

  async reloadFromDisk(): Promise<void> {
    this.cancelDeferredFlush();
    if (this.db) {
      this.db.close();
    }
    if (!existsSync(this.dbPath)) {
      throw new Error(`Database file not found: ${this.dbPath}`);
    }
    this.removeStaleSidecarFiles();
    this.openDatabase();
  }

  /**
   * Activates a full replacement database image (a restored backup) as a
   * validated, rollback-capable swap:
   *
   *   1. Write `image` to a unique scratch file and validate it (openable,
   *      `PRAGMA integrity_check`, schema readable, record count matches
   *      `options.expectedMemoryCount` if given) *before* touching the live
   *      database at all — a corrupt or incompatible candidate never
   *      destroys the recoverable prior store.
   *   2. Checkpoint and close the live connection (required on Windows,
   *      where renaming onto a file with an open native handle fails EPERM —
   *      harmless under the old memory-only sql.js engine, but required
   *      here; see design.md "Restore must close-before-overwrite" and
   *      migrate-sqlite-to-native-engine task 2.1), then rename it *aside*
   *      to a unique pre-restore path instead of overwriting it directly.
   *   3. Rename the validated candidate into place and reopen.
   *   4. Re-verify the reopened live database's record count. Any failure
   *      from step 2 onward rolls back: the pre-restore image is renamed
   *      back into place and reopened, so a failed restore always leaves a
   *      working database, never a half-swapped or corrupt one.
   *
   * See openspec/changes/make-backup-restore-transactional (tasks 2.1, 2.3).
   */
  async activateDatabaseImage(image: Buffer, options?: ActivateDatabaseImageOptions): Promise<void> {
    this.cancelDeferredFlush();
    // One "now" for both the pre-activation scratch check and the
    // post-activation live check, so a memory that expires mid-activation
    // cannot make the two checks disagree with each other.
    const nowIso = new Date().toISOString();

    const scratchPath = `${this.dbPath}.restore-scratch-${randomUUID()}`;
    atomicWriteFileSync(scratchPath, image);
    try {
      this.validateCandidateImage(scratchPath, nowIso, options?.expectedMemoryCount);
    } catch (err) {
      this.cleanupFileBestEffort(scratchPath);
      throw err;
    }

    if (this.db) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Best-effort: an unhealthy live connection still needs to close so
        // the file below can be renamed aside; the scratch image was already
        // validated independently of whatever state the live handle is in.
      }
      this.db.close();
    }
    this.removeStaleSidecarFiles();

    const preRestorePath = `${this.dbPath}.pre-restore-${randomUUID()}`;
    let liveRenamedAside = false;
    try {
      if (existsSync(this.dbPath)) {
        renameSync(this.dbPath, preRestorePath);
        liveRenamedAside = true;
      }
      renameSync(scratchPath, this.dbPath);
    } catch (err) {
      if (liveRenamedAside) {
        try {
          renameSync(preRestorePath, this.dbPath);
        } catch {
          // The original file could not be moved back; openDatabase() below
          // will surface the resulting state (missing/locked file) loudly
          // rather than silently continuing on a database that may not
          // exist at `dbPath`.
        }
      }
      this.cleanupFileBestEffort(scratchPath);
      this.openDatabase();
      throw new Error(`Database activation failed, prior database restored: ${(err as Error).message}`);
    }

    try {
      this.openDatabase();
      if (options?.expectedMemoryCount !== undefined) {
        const actual = this.countMemories(undefined, nowIso);
        if (actual !== options.expectedMemoryCount) {
          throw new Error(
            `Activated database has ${actual} memories, expected ${options.expectedMemoryCount}`,
          );
        }
      }
    } catch (err) {
      // Post-activation validation failed: roll back to the preserved
      // pre-restore image rather than leaving the unverifiable candidate live.
      if (this.db) {
        try {
          this.db.close();
        } catch {
          // Best-effort close before discarding this handle.
        }
      }
      this.removeStaleSidecarFiles();
      this.cleanupFileBestEffort(this.dbPath);
      if (liveRenamedAside) {
        renameSync(preRestorePath, this.dbPath);
      }
      this.openDatabase();
      throw new Error(`Database activation failed, prior database restored: ${(err as Error).message}`);
    }

    // Success: the pre-restore image is no longer needed.
    if (liveRenamedAside) {
      this.cleanupFileBestEffort(preRestorePath);
    }
  }

  /**
   * Opens `path` as an independent scratch `DatabaseSync` handle (never
   * touching `this.db`) and validates it is a usable candidate database:
   * openable, passes `PRAGMA integrity_check`, has a readable `memories`
   * schema, and — when `expectedMemoryCount` is given — its row count
   * matches. Throws descriptively on the first failure; always closes the
   * scratch handle.
   */
  private validateCandidateImage(path: string, nowIso: string, expectedMemoryCount?: number): void {
    let scratchDb: DatabaseSync;
    try {
      scratchDb = new DatabaseSync(path);
    } catch (err) {
      throw new Error(`Candidate database is not a valid SQLite file: ${(err as Error).message}`);
    }

    try {
      let integrityRows: SqlRow[];
      try {
        integrityRows = scratchDb.prepare('PRAGMA integrity_check').all().map(row => this.getRow(row));
      } catch (err) {
        throw new Error(`Candidate database failed integrity check: ${(err as Error).message}`);
      }
      const integrityResult = integrityRows[0]?.integrity_check;
      if (integrityResult !== 'ok') {
        const detail = integrityRows.map(row => String(row.integrity_check)).join('; ') || 'unknown error';
        throw new Error(`Candidate database failed integrity check: ${detail}`);
      }

      let countRow: SqlRow | undefined;
      try {
        // A v1-format (or otherwise older) candidate's `memories` table may
        // predate columns this build's live schema has since added, so the
        // filter clause is built from whichever of `archived`/
        // `deletion_pending`/`expires_at` actually exist here — matching
        // `countMemories()`'s current filter when the schema is current,
        // degrading gracefully to a plain row count on an older one, rather
        // than failing every legacy restore on a missing-column error.
        const columns = new Set(
          scratchDb.prepare('PRAGMA table_info(memories)').all().map(row => this.getString(this.getRow(row), 'name')),
        );
        const conditions: string[] = [];
        const params: SqlParams = [];
        if (columns.has('archived')) conditions.push('archived = 0');
        if (columns.has('deletion_pending')) conditions.push('deletion_pending = 0');
        if (columns.has('expires_at')) {
          conditions.push('(expires_at IS NULL OR expires_at >= ?)');
          params.push(nowIso);
        }
        const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
        countRow = scratchDb.prepare(`SELECT COUNT(*) as cnt FROM memories${where}`).get(...params) as SqlRow | undefined;
      } catch (err) {
        throw new Error(`Candidate database schema is not readable: ${(err as Error).message}`);
      }
      const actualCount = countRow ? this.getNumber(countRow, 'cnt') : NaN;
      if (!Number.isFinite(actualCount)) {
        throw new Error('Candidate database schema is not readable: memories table missing or malformed');
      }
      if (expectedMemoryCount !== undefined && actualCount !== expectedMemoryCount) {
        throw new Error(
          `Candidate database record count mismatch: expected ${expectedMemoryCount} memories, found ${actualCount}`,
        );
      }
    } finally {
      scratchDb.close();
      this.removeStaleSidecarFiles(path);
    }
  }

  /** Deletes `path` if present, swallowing errors — never the failure that matters. */
  private cleanupFileBestEffort(path: string): void {
    if (existsSync(path)) {
      try {
        unlinkSync(path);
      } catch {
        // Best-effort cleanup; a leftover scratch/discard file is harmless
        // and cannot be mistaken for a committed artifact.
      }
    }
  }

  /** Removes any `-wal`/`-shm`/`-journal` sidecars next to `path` (default `dbPath`), if present. */
  private removeStaleSidecarFiles(path: string = this.dbPath): void {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = `${path}${suffix}`;
      if (existsSync(sidecar)) {
        try {
          unlinkSync(sidecar);
        } catch {
          // Best-effort: a sidecar that can't be removed will simply be
          // superseded once the reopened connection re-establishes its own
          // WAL, so this never needs to fail the reload/activation.
        }
      }
    }
  }

  /**
   * Attempts to create (and immediately drop) a scratch FTS5 virtual table in the
   * temp schema, so its result never touches the persisted database image.
   * openspec/changes/upgrade-fulltext-to-fts5 task 1.1. The probe is real and
   * generic: it reports `true` on any SQLite build (this engine's included)
   * that compiles fts5 in, and `false` otherwise — `ensureFtsSchema()` and
   * `fullTextSearch` both key off the result rather than assuming it.
   */
  private probeFts5Support(): boolean {
    try {
      this.db.exec(`CREATE VIRTUAL TABLE temp.__fts5_probe USING fts5(x)`);
      this.db.exec(`DROP TABLE temp.__fts5_probe`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Idempotently ensures `memories_fts` matches the current `ftsAvailable`
   * capability (openspec/changes/upgrade-fulltext-to-fts5, tasks 1.2/2.1/3.3):
   * an FTS5 virtual table (porter/unicode61 tokenizer) when FTS5 is available,
   * migrating from the legacy plain table if one is found, or the legacy plain
   * table otherwise — rebuilding it from `memories` if a persisted FTS5 table
   * turns out to be unreadable on a build that no longer compiles fts5 in. FTS
   * data is always derived from `memories` (the source of truth), never
   * authoritative, so both branches are safe to (re)run on every startup and
   * safe to interrupt: a crash mid-migration leaves the previous, still-valid
   * table in place (see `migrateToFts5`'s transaction).
   */
  private ensureFtsSchema(): void {
    const existing = this.queryOne(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'`,
    );
    const existingIsFts5 = existing !== null && /CREATE VIRTUAL TABLE/i.test(this.getString(existing, 'sql'));

    if (this.ftsAvailable) {
      if (existingIsFts5) {
        return; // Already migrated; idempotent no-op.
      }
      this.migrateToFts5();
      return;
    }

    // FTS5 unavailable: ensure the legacy plain table exists. If a
    // previously-migrated FTS5 table is sitting there instead (this build no
    // longer compiles fts5, an unlikely downgrade), it is unreadable by this
    // engine — drop it and rebuild the plain table from `memories` rather than
    // failing closed.
    if (existingIsFts5) {
      this.db.exec('DROP TABLE IF EXISTS memories_fts');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories_fts (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        collection TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        summary TEXT NOT NULL,
        tags TEXT NOT NULL
      );
    `);
    // Upgrade path: a legacy table created before `collection` was added to
    // this schema (pre-upgrade-fulltext-to-fts5) predates the column.
    const columns = new Set(this.queryAll(`PRAGMA table_info(memories_fts)`).map(row => this.getString(row, 'name')));
    if (!columns.has('collection')) {
      this.db.exec(`ALTER TABLE memories_fts ADD COLUMN collection TEXT NOT NULL DEFAULT ''`);
    }
    if (existingIsFts5) {
      this.backfillFtsFromMemories('memories_fts', false);
    }
  }

  /**
   * Older databases permitted repeated archive rows for one active memory.
   * Keep the latest archival record deterministically before installing the
   * unique index, then make repeated archive attempts update that one record.
   */
  private ensureArchiveIdentityConstraint(): void {
    this.execSql('BEGIN TRANSACTION');
    try {
      this.execSql(
        `DELETE FROM memory_archive WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (
               PARTITION BY memory_id ORDER BY expired_at DESC, id DESC
             ) AS row_number
             FROM memory_archive
           ) WHERE row_number > 1
         )`,
      );
      this.execSql(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_archive_memory_id_unique ON memory_archive(memory_id)`,
      );
      this.execSql('COMMIT');
    } catch (err) {
      this.execSql('ROLLBACK');
      throw err;
    }
  }

  /**
   * Builds a fresh FTS5 `memories_fts` table and atomically swaps it in for
   * whatever `memories_fts` currently is (absent, or the legacy plain table),
   * backfilling from `memories` — the source of truth — inside one
   * transaction so a crash mid-migration rolls back to the pre-migration
   * state rather than leaving a half-swapped schema (task 2.1).
   *
   * No `id` column (bound-corpus-scale-workflows task 2.3): an FTS5 virtual
   * table has no secondary index on an ordinary column, so `WHERE id = ?`
   * against a prior version of this table (`id UNINDEXED`) forced a full
   * shadow-table scan on every single-memory update/delete. The table's own
   * `rowid` — which FTS5 always supports seeking on directly — is used as
   * the row identity instead, explicitly set to `memories`' native rowid
   * (`insertFtsRow`/`deleteFtsRow(s)`/`backfillFtsFromMemories` below) so a
   * maintenance write targets exactly one row via an O(1) seek, and reads
   * join back to `memories` via `m.rowid = t.rowid` (`fullTextSearchFts5`)
   * instead of a TEXT `id` comparison.
   */
  private migrateToFts5(): void {
    this.execSql('BEGIN TRANSACTION');
    try {
      this.execSql('DROP TABLE IF EXISTS memories_fts5_migrating');
      this.db.exec(`
        CREATE VIRTUAL TABLE memories_fts5_migrating USING fts5(
          namespace UNINDEXED, collection UNINDEXED,
          content, summary, tags,
          tokenize = 'porter unicode61'
        );
      `);
      this.backfillFtsFromMemories('memories_fts5_migrating', true);
      this.execSql('DROP TABLE IF EXISTS memories_fts');
      this.db.exec('ALTER TABLE memories_fts5_migrating RENAME TO memories_fts');
      this.execSql('COMMIT');
    } catch (err) {
      this.execSql('ROLLBACK');
      throw err;
    }
  }

  /**
   * Batch-copies non-archived rows from `memories` into `tableName`'s
   * (namespace, collection, content, summary, tags) columns plus either an
   * explicit `rowid` (the FTS5 shape, `useRowid: true` — `memories`' own
   * native rowid, so the copied row is seekable the same way a live write
   * makes it seekable) or an `id` column (the legacy plain-table shape,
   * `useRowid: false`, whose declared `id TEXT PRIMARY KEY` is already a
   * real index), 500 rows per JS-side batch (keyset-paginated by id, not
   * OFFSET, so no batch re-scans rows already copied), translating the
   * JSON-encoded `tags` column into the space-joined plain text both
   * fulltext table shapes index. Shared by `migrateToFts5` (populating the
   * new table before the atomic swap, `useRowid: true`) and
   * `ensureFtsSchema`'s downgrade branch (rebuilding the legacy table
   * directly, `useRowid: false`) — task 2.1, extended by
   * bound-corpus-scale-workflows task 2.3.
   */
  private backfillFtsFromMemories(tableName: string, useRowid: boolean): void {
    const memoriesExists = this.queryOne(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'`);
    if (!memoriesExists) return;
    const insertStmt = this.db.prepare(
      useRowid
        ? `INSERT INTO ${tableName} (rowid, namespace, collection, content, summary, tags) VALUES (?, ?, ?, ?, ?, ?)`
        : `INSERT INTO ${tableName} (id, namespace, collection, content, summary, tags) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const BATCH = 500;
    let cursorId = '';
    for (;;) {
      const rows = this.queryAll(
        `SELECT rowid, id, namespace, collection, content, summary, tags FROM memories
         WHERE archived = 0 AND id > ? ORDER BY id LIMIT ?`,
        [cursorId, BATCH],
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        insertStmt.run(
          useRowid ? this.getNumber(row, 'rowid') : this.getString(row, 'id'),
          this.getString(row, 'namespace'),
          this.getString(row, 'collection'),
          this.getString(row, 'content'),
          this.getString(row, 'summary'),
          SqliteStore.tagsJsonToText(this.getString(row, 'tags')),
        );
      }
      cursorId = this.getString(rows[rows.length - 1], 'id');
      if (rows.length < BATCH) break;
    }
  }

  /**
   * `memories`' own native rowid for `id` (its declared `PRIMARY KEY` is a
   * regular unique index, not a rowid alias, since it is `TEXT`) — an
   * index-backed lookup, not a scan. Used to seek the FTS5 `memories_fts`
   * table by rowid instead of an unindexed column. `null` when the row is
   * gone (already deleted, or never existed).
   */
  private getMemoryRowid(id: string): number | null {
    const row = this.queryOne(`SELECT rowid FROM memories WHERE id = ?`, [id]);
    return row ? this.getNumber(row, 'rowid') : null;
  }

  /**
   * Inserts one live row into `memories_fts`, keyed for O(1) seek (see
   * `migrateToFts5`'s doc comment): in FTS5 mode the table's rowid is set
   * explicitly to `id`'s corresponding `memories` row (which must already
   * exist — call after the `memories` insert/update, never before), so a
   * later `deleteFtsRow(s)` or `fullTextSearchFts5` join can seek it
   * directly; the legacy plain-table fallback is unaffected (its `id
   * TEXT PRIMARY KEY` was already index-backed) and keeps inserting `id`.
   * `ignoreConflict` mirrors the caller's own `INSERT` vs `INSERT OR
   * IGNORE` choice into `memories`.
   */
  private insertFtsRow(
    id: string, namespace: string, collection: string, content: string, summary: string, tagsText: string,
    ignoreConflict = false,
  ): void {
    const verb = ignoreConflict ? 'INSERT OR IGNORE' : 'INSERT';
    if (this.ftsAvailable) {
      const rowid = this.getMemoryRowid(id);
      this.execSql(
        `${verb} INTO memories_fts (rowid, namespace, collection, content, summary, tags) VALUES (?, ?, ?, ?, ?, ?)`,
        [rowid, namespace, collection, content, summary, tagsText],
      );
    } else {
      this.execSql(
        `${verb} INTO memories_fts (id, namespace, collection, content, summary, tags) VALUES (?, ?, ?, ?, ?, ?)`,
        [id, namespace, collection, content, summary, tagsText],
      );
    }
  }

  /**
   * Deletes one `memories_fts` row by seeking on rowid in FTS5 mode (see
   * `migrateToFts5`'s doc comment) — call this BEFORE deleting the
   * corresponding `memories` row, since the rowid lookup depends on it
   * still existing. A `memories` row already gone (rowid lookup misses) is
   * a harmless no-op — nothing left to seek by, consistent with the legacy
   * `id`-keyed delete's existing no-op-on-miss behavior.
   */
  private deleteFtsRow(id: string): void {
    if (this.ftsAvailable) {
      const rowid = this.getMemoryRowid(id);
      if (rowid === null) return;
      this.execSql(`DELETE FROM memories_fts WHERE rowid = ?`, [rowid]);
    } else {
      this.execSql(`DELETE FROM memories_fts WHERE id = ?`, [id]);
    }
  }

  /**
   * Batched counterpart to `deleteFtsRow` for a chunk of ids — same
   * before-the-`memories`-delete ordering requirement, same rowid-seek
   * rationale. The FTS5 branch's rowid lookup itself uses `memories`' `id`
   * primary-key index (an `IN (...)` over an indexed column, not a
   * `memories_fts` scan).
   */
  private deleteFtsRows(ids: string[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    if (this.ftsAvailable) {
      const rows = this.queryAll(`SELECT rowid FROM memories WHERE id IN (${placeholders})`, ids);
      if (rows.length === 0) return;
      const rowids = rows.map(row => this.getNumber(row, 'rowid'));
      const rowidPlaceholders = rowids.map(() => '?').join(', ');
      this.execSql(`DELETE FROM memories_fts WHERE rowid IN (${rowidPlaceholders})`, rowids);
    } else {
      this.execSql(`DELETE FROM memories_fts WHERE id IN (${placeholders})`, ids);
    }
  }

  /**
   * Parses the JSON-encoded `memories.tags` column into the space-joined
   * plain text `memories_fts.tags` indexes (mirroring the write-path hooks in
   * `insertMemory`/`updateMemory`). Malformed JSON indexes as empty tags text
   * rather than failing the whole migration over one bad row.
   */
  private static tagsJsonToText(tagsJson: string): string {
    try {
      const parsed: unknown = JSON.parse(tagsJson);
      if (Array.isArray(parsed)) {
        return parsed.filter((t): t is string => typeof t === 'string').join(' ');
      }
    } catch {
      // Malformed tags JSON: index with no tags text rather than fail.
    }
    return '';
  }

  /**
   * Whether this SQLite build supports FTS5 (openspec/changes/upgrade-fulltext-to-fts5).
   * `node:sqlite`'s bundled build ships fts5, so this reports `true` in normal
   * operation — see `ftsAvailable`. Consumed by HealthService to surface the
   * legacy-fulltext-fallback condition if it is ever `false`.
   */
  isFts5Available(): boolean {
    return this.ftsAvailable;
  }

  /**
   * Checkpoints the write-ahead log into the main database file (PASSIVE: best
   * effort, never blocks on or interrupts other readers/writers). Every commit
   * is already durable under WAL+NORMAL (see `openDatabase`'s pragmas), so this
   * is not required for correctness — it exists so `brain.db` reflects recent
   * writes for external tooling that reads the file directly, and to keep the
   * public `flush()` contract meaningful. Kept on `SqliteStorage` so the ~38
   * existing call sites need no changes (migrate-sqlite-to-native-engine task 1.4).
   */
  flush(): void {
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }

  /**
   * No-op: there is no deferred-write buffer to flush under WAL — every write
   * already persisted at commit time. Kept on the interface for call-site
   * compatibility (migrate-sqlite-to-native-engine task 1.4).
   */
  flushIfDirty(): void {
    // Intentionally empty.
  }

  /**
   * No-op: WAL+NORMAL durability makes every commit durable immediately, so
   * there is no window left to defer a flush across. Kept on the interface for
   * call-site compatibility.
   */
  scheduleDeferredFlush(): void {
    // Intentionally empty.
  }

  /** No-op counterpart to `scheduleDeferredFlush()`. */
  cancelDeferredFlush(): void {
    // Intentionally empty.
  }

  insertMemory(mem: NewMemoryRecord): void {
    this.assertMutableAllowed();
    const retentionTier = mem.retention_tier ?? 'T2';
    const expiresAt = mem.expires_at ?? null;
    const decayEligible = mem.decay_eligible ?? true;
    const reviewDue = mem.review_due ?? null;
    const archived = mem.archived ?? false;
    const vectorSynced = mem.vector_synced ?? true;
    const pinned = mem.pinned ?? false;
    const deviceId = mem.device_id ?? null;
    const embeddingModel = mem.embedding_model ?? null;
    const derivedFrom = mem.derived_from ?? null;
    const origin = mem.origin ? JSON.stringify(mem.origin) : null;
    const confidence = mem.confidence ?? 1.0;
    this.withSavepoint('insert_memory', () => {
      this.execSql(
      `INSERT INTO memories (
        id, namespace, collection, type, category, content, summary, tags, source, checksum,
        importance, retention_tier, expires_at, decay_eligible, review_due, access_count,
        last_operation, merged_from, derived_from, stale, archived, vector_synced, pinned, device_id, embedding_model, origin, confidence, created_at, updated_at, last_accessed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        mem.id,
        mem.namespace,
        mem.collection,
        mem.type,
        mem.category,
        mem.content,
        mem.summary,
        JSON.stringify(mem.tags),
        mem.source,
        mem.checksum,
        mem.importance,
        retentionTier,
        expiresAt,
        decayEligible ? 1 : 0,
        reviewDue,
        mem.access_count,
        mem.last_operation,
        mem.merged_from,
        derivedFrom ? JSON.stringify(derivedFrom) : null,
        0,
        archived ? 1 : 0,
        vectorSynced ? 1 : 0,
        pinned ? 1 : 0,
        deviceId,
        embeddingModel,
        origin,
        confidence,
        mem.created_at,
        mem.updated_at,
        mem.last_accessed,
      ],
      );
      this.insertFtsRow(mem.id, mem.namespace, mem.collection, mem.content, mem.summary, mem.tags.join(' '));
    });
  }

  upsertMemoryFromPayload(id: string, payload: Record<string, unknown>): boolean {
    this.assertMutableAllowed();
    if (this.getMemoryById(id)) {
      return false;
    }
    this.insertMemoryFromPayloadAtomic(id, payload);
    return true;
  }

  /**
   * Batched counterpart to `upsertMemoryFromPayload` (trim-sqlite-query-and-
   * health-overhead task 2.4): the whole `points` batch (one Qdrant
   * collection's worth, per `bootstrapFromQdrant`) runs inside one
   * `BEGIN`/`COMMIT`, with each point's insert wrapped in its own
   * `SAVEPOINT`/`RELEASE` (`ROLLBACK TO` on failure) so one bad point rolls
   * back only itself — the outer transaction stays committable and every
   * other point in the batch still lands, exactly matching
   * `upsertMemoryFromPayload`'s existing best-effort, per-point-atomic
   * contract. `existingIds` (preloaded once per bootstrap via
   * `listMemoryIds()`) is consulted instead of a per-point `getMemoryById`
   * query, and is mutated in place with every id this call inserts so a
   * later batch in the same bootstrap run sees it as already present.
   */
  hydrateBatch(
    points: Array<{ id: string; payload: Record<string, unknown> }>,
    existingIds: Set<string>,
  ): { hydrated: number; failures: Array<{ id: string; error: string }> } {
    this.assertMutableAllowed();
    let hydrated = 0;
    const failures: Array<{ id: string; error: string }> = [];
    if (points.length === 0) return { hydrated, failures };

    this.execSql('BEGIN TRANSACTION');
    try {
      for (const point of points) {
        if (existingIds.has(point.id)) continue;
        try {
          this.insertMemoryFromPayloadAtomic(point.id, point.payload);
          hydrated++;
          existingIds.add(point.id);
        } catch (err) {
          failures.push({ id: point.id, error: (err as Error).message });
        }
      }
      this.execSql('COMMIT');
    } catch (err) {
      this.execSql('ROLLBACK');
      throw err;
    }
    return { hydrated, failures };
  }

  /**
   * Parses a Qdrant payload into `memories`/`memories_fts` rows and inserts
   * both atomically via `SAVEPOINT`/`RELEASE` (`ROLLBACK TO` + rethrow on
   * failure) — a plain (non-`OR IGNORE`) insert into `memories` fails loudly
   * on a constraint violation instead of being swallowed, and the savepoint
   * guarantees no orphan FTS row survives a rolled-back `memories` insert.
   * A `SAVEPOINT` works whether or not an outer `BEGIN` is already active
   * (it implicitly opens one otherwise), so this is safe to call both
   * standalone (`upsertMemoryFromPayload`) and nested inside `hydrateBatch`'s
   * outer transaction.
   */
  private insertMemoryFromPayloadAtomic(id: string, payload: Record<string, unknown>): void {
    const now = new Date().toISOString();
    // Canonical narrowing (strengthen-verification-and-code-boundaries tasks
    // 3.1/3.2) — the one exception is `content`: the mapper leaves it
    // `undefined` rather than defaulting it, since a fallback consumer
    // (SearchService's cross-device path) treats a contentless payload as
    // unusable and drops it, while hydration recovers a row regardless.
    const mem = mapQdrantPayloadToMemoryFields(payload, now);
    const content = mem.content ?? '';
    const tagsJson = JSON.stringify(mem.tags);
    const originJson = mem.origin ? JSON.stringify(mem.origin) : null;
    const derivedFromJson = mem.derived_from ? JSON.stringify(mem.derived_from) : null;

    this.execSql('SAVEPOINT sp_hydrate');
    try {
      this.execSql(
        `INSERT INTO memories (
          id, namespace, collection, type, category, content, summary, tags, source, checksum,
          importance, retention_tier, expires_at, decay_eligible, review_due, access_count,
          last_operation, merged_from, derived_from, stale, archived, vector_synced, pinned, device_id, embedding_model, origin, confidence, created_at, updated_at, last_accessed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, mem.namespace, mem.collection, mem.type, mem.category, content, mem.summary,
          tagsJson, mem.source, mem.checksum, mem.importance, mem.retention_tier,
          mem.expires_at, mem.decay_eligible ? 1 : 0, mem.review_due, mem.access_count,
          mem.last_operation, null, derivedFromJson, 0, 0, 1, mem.pinned ? 1 : 0,
          mem.device_id, mem.embedding_model, originJson, mem.confidence, mem.created_at, now, mem.last_accessed,
        ],
      );
      this.insertFtsRow(id, mem.namespace, mem.collection, content, mem.summary, mem.tags.join(' '), true);
      this.execSql('RELEASE sp_hydrate');
    } catch (err) {
      this.execSql('ROLLBACK TO sp_hydrate');
      this.execSql('RELEASE sp_hydrate');
      throw err;
    }
  }

  updateMemory(id: string, fields: Partial<MemoryRecordWithoutEmbedding>): void {
    this.assertMutableAllowed();
    const sets: string[] = [];
    const vals: SqlParams = [];
    for (const key of Object.keys(fields) as Array<keyof MemoryRecordWithoutEmbedding>) {
      const val = fields[key];
      if (val === undefined) {
        continue;
      }
      if (key === 'tags') {
        sets.push('tags = ?');
        vals.push(JSON.stringify(val));
      } else if (key === 'derived_from') {
        sets.push('derived_from = ?');
        vals.push(val === null ? null : JSON.stringify(val));
      } else if (key === 'origin') {
        sets.push('origin = ?');
        vals.push(val === null ? null : JSON.stringify(val));
      } else if (key === 'decay_eligible' || key === 'archived' || key === 'vector_synced' || key === 'pinned') {
        sets.push(`${key} = ?`);
        vals.push(val ? 1 : 0);
      } else {
        // `origin` (the one non-primitive field left) is handled by the
        // dedicated branch above, so every value reaching here is one
        // `toSqlValue` already accepts.
        sets.push(`${key} = ?`);
        vals.push(this.toSqlValue(val as string | number | boolean | string[] | null, key));
      }
    }
    if (sets.length === 0) return;
    vals.push(id);
    this.withSavepoint('update_memory', () => {
      this.execSql(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`, vals);

      if ('content' in fields || 'summary' in fields || 'tags' in fields || 'archived' in fields) {
        // `memories` was just UPDATEd above (not deleted), so `id`'s rowid
        // is still resolvable for `deleteFtsRow`'s seek.
        this.deleteFtsRow(id);
        const mem = this.getMemoryById(id, true);
        if (mem && !mem.archived) {
          this.insertFtsRow(mem.id, mem.namespace, mem.collection, mem.content, mem.summary, mem.tags.join(' '));
        }
      }
    });
  }

  /**
   * Commits a T0 snapshot, its audit event, and the updated local projection
   * as one local unit. The remote vector write is deliberately outside this
   * savepoint; callers invoke this only after that write has been confirmed.
   */
  updateMemoryWithHistory(
    id: string,
    fields: Partial<MemoryRecordWithoutEmbedding>,
    history?: { priorContent: string; revisedAt: string; audit: AuditEntry },
  ): void {
    this.assertMutableAllowed();
    this.withSavepoint('update_memory_with_history', () => {
      if (history) {
        this.insertNextRevision(id, history.priorContent, history.revisedAt);
        this.insertAudit(history.audit);
      }
      this.updateMemory(id, fields);
    });
  }

  deleteMemory(id: string): boolean {
    this.assertMutableAllowed();
    const mem = this.getMemoryById(id, true);
    if (!mem) return false;
    this.withSavepoint('delete_memory', () => {
      // FTS row deleted first (bound-corpus-scale-workflows task 2.3): its
      // rowid-based seek is looked up from `memories`, so it must run while
      // that row still exists.
      this.deleteFtsRow(id);
      this.execSql(`DELETE FROM memories WHERE id = ?`, [id]);
      // Cascade-clean edges (add-memory-links) so both `forget` and `review`'s
      // `archive` action (which calls this same method after archiveMemory)
      // never leave a memory_links row pointing at a now-missing memory.
      this.execSql(`DELETE FROM memory_links WHERE from_id = ? OR to_id = ?`, [id, id]);
    });
    return true;
  }

  /**
   * Chunked `WHERE id IN (...)` delete against `memories` and `memories_fts`
   * (trim-sqlite-query-and-health-overhead task 2.1): one `BEGIN`/`COMMIT`
   * covering every chunk (chunk size 500, comfortably under any SQLite
   * bound-parameter limit) instead of a per-row existence probe plus two
   * single-row DELETEs. `id`s the caller has already confirmed (there is no
   * per-row existence check here) that don't exist are a harmless no-op —
   * the returned count only reflects rows actually removed from `memories`,
   * via `changes` on each chunk's result. Memory-links cascade cleanup
   * (mirroring `deleteMemory`) runs per chunk too, so a bulk delete never
   * leaves dangling edges the way the single-row path avoids.
   */
  deleteMemoriesByIds(ids: string[], lifecycleToken?: LifecycleOperationToken): number {
    this.assertMutableAllowed(lifecycleToken);
    if (ids.length === 0) return 0;
    const CHUNK = 500;
    let deleted = 0;
    this.withSavepoint('delete_memories', () => {
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(', ');
        // FTS rows deleted first (bound-corpus-scale-workflows task 2.3): the
        // rowid seek this chunk uses is looked up from `memories`, so it
        // must run while those rows still exist.
        this.deleteFtsRows(chunk);
        const result = this.db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...chunk);
        deleted += Number(result.changes);
        this.execSql(`DELETE FROM memory_links WHERE from_id IN (${placeholders}) OR to_id IN (${placeholders})`, [...chunk, ...chunk]);
      }
    });
    return deleted;
  }

  /**
   * Stages destructive work before any remote call. Pending rows stay in the
   * authoritative database but are hidden from normal reads and excluded from
   * vector re-upload until the operation is either finalized or cleared.
   */
  stageDeletionIntent(ids: string[], options?: { lifecycleToken?: LifecycleOperationToken }): void {
    this.assertMutableAllowed(options?.lifecycleToken);
    this.updateDeletionIntent(ids, true, false);
  }

  /** Clears a failed intent and retains vector drift for later repair. */
  clearDeletionIntent(ids: string[], options?: { lifecycleToken?: LifecycleOperationToken; vectorSynced?: boolean }): void {
    this.assertMutableAllowed(options?.lifecycleToken);
    this.updateDeletionIntent(ids, false, options?.vectorSynced ?? false);
  }

  private updateDeletionIntent(ids: string[], pending: boolean, vectorSynced: boolean): void {
    if (ids.length === 0) return;
    const chunkSize = 500;
    this.withSavepoint('deletion_intent', () => {
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        this.execSql(
          `UPDATE memories SET deletion_pending = ?, vector_synced = ? WHERE id IN (${placeholders})`,
          [pending ? 1 : 0, vectorSynced ? 1 : 0, ...chunk],
        );
      }
    });
  }

  getMemoryById(id: string, includeArchived = false): MemoryRecordWithoutEmbedding | null {
    const sql = includeArchived
      ? `SELECT * FROM memories WHERE id = ? AND deletion_pending = 0`
      : `SELECT * FROM memories WHERE id = ? AND archived = 0 AND deletion_pending = 0`;
    const row = this.queryOneCached(sql, [id]);
    return row ? this.rowToMemory(row) : null;
  }

  getMemoryByChecksum(namespace: string, checksum: string, collection?: string): MemoryRecordWithoutEmbedding | null {
    // Exact dedup is scoped to the collection when one is given, so identical
    // content in a different collection is treated as a distinct memory rather
    // than a cross-collection NOOP.
    let sql = `SELECT * FROM memories WHERE namespace = ? AND checksum = ? AND archived = 0 AND deletion_pending = 0`;
    const params: SqlParams = [namespace, checksum];
    if (collection !== undefined) {
      sql += ` AND collection = ?`;
      params.push(collection);
    }
    sql += ` LIMIT 1`;
    const row = this.queryOne(sql, params);
    return row ? this.rowToMemory(row) : null;
  }

  listMemories(namespace: string, limit: number, cursor?: string, nowIso = new Date().toISOString()): MemoryRecordWithoutEmbedding[] {
    // INDEXED BY pins this to its namespace-scoped covering index. Without
    // the hint, adding idx_memories_archived_created (task 2.4, below) gives
    // the planner an archived=0 alternative it sometimes prefers over this
    // namespace-seeking index at scale with no ANALYZE stats — trading a
    // narrow seek for a corpus-wide scan filtered post-hoc by namespace. See
    // the SCHEMA_SQL comment above idx_memories_archived_created.
    let sql = `SELECT * FROM memories INDEXED BY idx_memories_ns_created WHERE namespace = ? AND archived = 0 AND deletion_pending = 0 AND (expires_at IS NULL OR expires_at >= ?)`;
    const params: SqlParams = [namespace, nowIso];
    if (cursor) {
      const sepIdx = cursor.indexOf('|');
      if (sepIdx !== -1) {
        const cursorTime = cursor.substring(0, sepIdx);
        const cursorId = cursor.substring(sepIdx + 1);
        sql += ` AND (created_at < ? OR (created_at = ? AND id < ?))`;
        params.push(cursorTime, cursorTime, cursorId);
      } else {
        sql += ` AND created_at < ?`;
        params.push(cursor);
      }
    }
    sql += ` ORDER BY created_at DESC, id DESC LIMIT ?`;
    params.push(limit);
    return this.queryMemories(sql, params);
  }

  listMemoriesInCollection(namespace: string, collection: string, limit: number, cursor?: string, nowIso = new Date().toISOString()): MemoryRecordWithoutEmbedding[] {
    // INDEXED BY: see the comment in listMemories() above — same reasoning,
    // pinned to this query's own namespace+collection covering index.
    let sql = `SELECT * FROM memories INDEXED BY idx_memories_ns_coll_created WHERE namespace = ? AND collection = ? AND archived = 0 AND deletion_pending = 0 AND (expires_at IS NULL OR expires_at >= ?)`;
    const params: SqlParams = [namespace, collection, nowIso];
    if (cursor) {
      const sepIdx = cursor.indexOf('|');
      if (sepIdx !== -1) {
        const cursorTime = cursor.substring(0, sepIdx);
        const cursorId = cursor.substring(sepIdx + 1);
        sql += ` AND (created_at < ? OR (created_at = ? AND id < ?))`;
        params.push(cursorTime, cursorTime, cursorId);
      } else {
        sql += ` AND created_at < ?`;
        params.push(cursor);
      }
    }
    sql += ` ORDER BY created_at DESC, id DESC LIMIT ?`;
    params.push(limit);
    return this.queryMemories(sql, params);
  }

  /**
   * A namespace's pinned, non-archived memories, ordered `updated_at DESC`
   * ("most recently affirmed first") — the always-included candidate set for
   * `buildInjectPayload`'s pinned step. See add-inject-pinning.
   */
  listPinnedMemories(namespace: string): MemoryRecordWithoutEmbedding[] {
    return this.queryMemories(
      `SELECT * FROM memories WHERE namespace = ? AND archived = 0 AND deletion_pending = 0 AND pinned = 1 ORDER BY updated_at DESC`,
      [namespace],
    );
  }

  countPinnedMemories(namespace: string): number {
    const row = this.queryOne(
      `SELECT COUNT(*) as cnt FROM memories WHERE namespace = ? AND archived = 0 AND deletion_pending = 0 AND pinned = 1`,
      [namespace],
    );
    return row ? this.getNumber(row, 'cnt') : 0;
  }

  countMemories(namespace?: string, nowIso = new Date().toISOString()): number {
    const sql = namespace
      ? `SELECT COUNT(*) as cnt FROM memories WHERE namespace = ? AND archived = 0 AND deletion_pending = 0 AND (expires_at IS NULL OR expires_at >= ?)`
      : `SELECT COUNT(*) as cnt FROM memories WHERE archived = 0 AND deletion_pending = 0 AND (expires_at IS NULL OR expires_at >= ?)`;
    const params: SqlParams = namespace ? [namespace, nowIso] : [nowIso];
    const row = this.queryOneCached(sql, params);
    return row ? this.getNumber(row, 'cnt') : 0;
  }

  countMemoriesInCollection(namespace: string, collection: string, nowIso = new Date().toISOString()): number {
    const row = this.queryOne(
      `SELECT COUNT(*) as cnt FROM memories WHERE namespace = ? AND collection = ? AND archived = 0 AND deletion_pending = 0 AND (expires_at IS NULL OR expires_at >= ?)`,
      [namespace, collection, nowIso],
    );
    return row ? this.getNumber(row, 'cnt') : 0;
  }

  /**
   * Tokenizes `query` and dispatches to the FTS5/BM25 path when this SQLite
   * build supports it, or the legacy LIKE-based path otherwise (task 3.3).
   * Both paths return `Array<{ id, rank }>` ordered by descending relevance
   * with a deterministic id tie-break — the contract hybrid RRF consumes
   * (task 3.2) — so callers never need to know which path ran.
   */
  fullTextSearch(namespace: string, query: string, limit: number, collection?: string, filter?: RecallFilter, nowIso = new Date().toISOString()): Array<{ id: string; rank: number }> {
    const terms = SqliteStore.splitQueryTerms(query);
    if (terms.length === 0) return [];

    return this.ftsAvailable
      ? this.fullTextSearchFts5(namespace, terms, limit, collection, filter, nowIso)
      : this.fullTextSearchLike(namespace, terms, limit, collection, filter, nowIso);
  }

  /**
   * FTS5/BM25 fulltext search (task 3.1): `terms` are sanitized into a safe
   * MATCH expression (`buildFts5MatchExpression`) so FTS5 query syntax
   * embedded in user input can never be interpreted as an operator (task
   * 4.4), matched against the porter/unicode61-tokenized `content`/
   * `summary`/`tags` columns (stemmed, so e.g. "deploy" matches "deployed" —
   * task 4.1), and ranked with `bm25(memories_fts, 1.0, 1.0, 1.0, 2.0, 2.0)` —
   * column weights mirroring the 1×/2×/2× content/summary/tags intent the
   * legacy term-frequency ranker used (task 4.2). `bm25()`'s weight
   * arguments align positionally with *every* declared FTS5 column,
   * `UNINDEXED` ones included (verified directly against a scratch table —
   * bound-corpus-scale-workflows task 2.3), so the two leading `1.0`s cover
   * this table's `namespace`/`collection` `UNINDEXED` columns before the
   * real `content`/`summary`/`tags` weights — omitting them (as a prior
   * revision of this table, which also carried an `UNINDEXED id` column,
   * did) silently misaligns every real weight onto the wrong column instead
   * of erroring, which is exactly what made this bug easy to miss. `bm25()`
   * returns *lower is better*; negate it so the existing "higher rank
   * first" contract keeps working (task 3.2).
   */
  private fullTextSearchFts5(
    namespace: string, terms: string[], limit: number, collection?: string, filter?: RecallFilter, nowIso?: string,
  ): Array<{ id: string; rank: number }> {
    const matchExpr = SqliteStore.buildFts5MatchExpression(terms);
    const conditions = ['t.namespace = ?', 'memories_fts MATCH ?'];
    const params: SqlParams = [namespace, matchExpr];

    if (collection) {
      conditions.push('t.collection = ?');
      params.push(collection);
    }
    // Push type/tags/date predicates down so `limit` counts matching memories
    // (see `push-down-recall-filters`), mirroring the LIKE path below.
    if (filter?.type) {
      conditions.push('m.type = ?');
      params.push(filter.type);
    }
    if (filter?.tags && filter.tags.length > 0) {
      conditions.push(`(${filter.tags.map(() => 'm.tags LIKE ?').join(' OR ')})`);
      for (const tag of filter.tags) {
        params.push(`%"${tag}"%`);
      }
    }
    if (filter?.after !== undefined) {
      conditions.push('m.created_at >= ?');
      params.push(filter.after);
    }
    if (filter?.before !== undefined) {
      conditions.push('m.created_at <= ?');
      params.push(filter.before);
    }
    conditions.push('(m.expires_at IS NULL OR m.expires_at >= ?)');
    params.push(nowIso ?? new Date().toISOString());
    params.push(limit);

    // Joined on rowid, not id (bound-corpus-scale-workflows task 2.3): both
    // sides are the table's own native integer rowid — an O(1) per-row
    // comparison — rather than a TEXT `id` equality that the old `t.id`
    // FTS5 column (now removed) required.
    const sql = `
      SELECT m.id AS id, bm25(memories_fts, 1.0, 1.0, 1.0, 2.0, 2.0) AS score
      FROM memories_fts t JOIN memories m ON m.rowid = t.rowid AND m.archived = 0 AND m.deletion_pending = 0
      WHERE ${conditions.join(' AND ')}
      ORDER BY score ASC, m.id ASC
      LIMIT ?
    `;
    const rows = this.queryAll(sql, params);
    return rows.map(row => ({ id: this.getString(row, 'id'), rank: -this.getNumber(row, 'score') }));
  }

  /**
   * Single query-tokenization contract shared by `fullTextSearch` and
   * `searchArchived`: lowercase, split on whitespace, drop empty tokens. Both
   * callers treat zero terms as "match nothing" — keep them on this one
   * definition so their tokenization can never drift apart.
   */
  private static splitQueryTerms(query: string): string[] {
    // Keep only indexable Unicode word runs. Punctuation and emoji alone must
    // not become backend syntax or wildcard patterns, while ordinary words
    // adjacent to punctuation remain searchable.
    return query.toLocaleLowerCase().match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? [];
  }

  private static escapeLike(term: string): string {
    return term.replace(/[\\%_]/g, '\\$&');
  }

  /**
   * Builds a safe FTS5 MATCH expression from already-lowercased, whitespace-
   * split `terms`: each term is wrapped as a literal phrase (an embedded `"`
   * doubled, per SQL string-escaping rules) and phrases are joined with an
   * explicit `AND`, so FTS5 operators embedded in user input — `NEAR`, `*`,
   * parens, column filters (`col:`), boolean keywords — can never be parsed
   * as syntax; they end up as inert phrase text instead (task 3.1/4.4). This
   * also implements the desired "all terms must match" semantics explicitly,
   * rather than relying on FTS5's own (different) default for adjacent
   * bareword tokens.
   */
  private static buildFts5MatchExpression(terms: string[]): string {
    return terms.map(term => `"${term.replace(/"/g, '""')}"`).join(' AND ');
  }

  /**
   * Legacy fulltext search (task 3.3's fallback path): ANDed non-sargable
   * `LIKE '%term%'` predicates over a capped candidate pool, ranked in JS by
   * a hand-rolled term-frequency count weighting summary/tags matches above
   * body matches. Unchanged from the pre-FTS5 implementation — this is what
   * runs when `ftsAvailable` is `false`.
   */
  private fullTextSearchLike(
    namespace: string, terms: string[], limit: number, collection?: string, filter?: RecallFilter, nowIso?: string,
  ): Array<{ id: string; rank: number }> {
    const conditions = terms.map(() => `(LOWER(f.content) LIKE ? ESCAPE '\\' OR LOWER(f.summary) LIKE ? ESCAPE '\\' OR LOWER(f.tags) LIKE ? ESCAPE '\\')`);
    const params: SqlParams = [];

    let collectionJoin = ' JOIN memories m ON f.id = m.id AND m.archived = 0 AND m.deletion_pending = 0';
    if (collection) {
      collectionJoin += ` AND m.collection = ?`;
      params.push(collection);
    }
    params.push(namespace);

    for (const term of terms) {
      const like = `%${SqliteStore.escapeLike(term)}%`;
      params.push(like, like, like);
    }

    // Push type/tags predicates down so `limit` counts matching memories (see
    // `push-down-recall-filters`). These are appended to `conditions` (not
    // `collectionJoin`) and their params pushed after the term LIKEs above,
    // so their `?` placeholders land in the same relative order in both the
    // SQL text and the bound params array.
    if (filter?.type) {
      conditions.push('m.type = ?');
      params.push(filter.type);
    }
    if (filter?.tags && filter.tags.length > 0) {
      // Delimiter-aware match against the JSON-serialized `m.tags` column
      // (`["foo","bar"]`): each tag is wrapped in double quotes by
      // JSON.stringify, so `%"tag"%` cannot match a differently-named tag
      // that merely shares a substring (e.g. "foo" vs. "foobar"). OR over
      // provided tags, mirroring recall's pre-existing "match any" semantics.
      conditions.push(`(${filter.tags.map(() => 'm.tags LIKE ?').join(' OR ')})`);
      for (const tag of filter.tags) {
        params.push(`%"${tag}"%`);
      }
    }
    if (filter?.after !== undefined) {
      conditions.push('m.created_at >= ?');
      params.push(filter.after);
    }
    if (filter?.before !== undefined) {
      conditions.push('m.created_at <= ?');
      params.push(filter.before);
    }
    conditions.push('(m.expires_at IS NULL OR m.expires_at >= ?)');
    params.push(nowIso ?? new Date().toISOString());

    // Over-fetch a bounded candidate pool so the relevance ranker below has rows to
    // order; the matching predicate is non-sargable LIKE, so keep the cap modest.
    const candidateLimit = Math.min(Math.max(limit * 5, 50), 500);
    params.push(candidateLimit);

    // `memories_fts` is a plain table here (not an FTS5 virtual table — this
    // is the fallback path), so there is no bm25()/rank available. Compute a
    // deterministic term-frequency relevance score per row — weighting
    // matches in the curated summary/tags above the body — and return rows
    // ordered by descending relevance. Ordering is what feeds hybrid RRF
    // (which ranks by array position), so this replaces the previous constant
    // rank that made the fulltext RRF component degenerate.
    const sql = `SELECT f.id, f.content, f.summary, f.tags FROM memories_fts f${collectionJoin} WHERE f.namespace = ? AND ${conditions.join(' AND ')} LIMIT ?`;
    const rows = this.queryAll(sql, params);
    const scored: Array<{ id: string; rank: number }> = [];
    for (const row of rows) {
      const content = this.getString(row, 'content').toLowerCase();
      const summary = this.getString(row, 'summary').toLowerCase();
      const tags = this.getString(row, 'tags').toLowerCase();
      let score = 0;
      for (const term of terms) {
        score += SqliteStore.countOccurrences(content, term)
          + SqliteStore.countOccurrences(summary, term) * 2
          + SqliteStore.countOccurrences(tags, term) * 2;
      }
      scored.push({ id: this.getString(row, 'id'), rank: score });
    }
    // Higher relevance first; break ties on id for deterministic ordering.
    scored.sort((a, b) => (b.rank - a.rank) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return scored.slice(0, limit);
  }

  /** Counts non-overlapping occurrences of `needle` within `haystack`. */
  private static countOccurrences(haystack: string, needle: string): number {
    if (!needle) return 0;
    let count = 0;
    let pos = haystack.indexOf(needle);
    while (pos !== -1) {
      count++;
      pos = haystack.indexOf(needle, pos + needle.length);
    }
    return count;
  }

  markStale(memoryId: string): void {
    this.assertMutableAllowed();
    this.execSql(`UPDATE memories SET stale = 1 WHERE id = ?`, [memoryId]);
  }

  getStaleMemories(importanceBelow: number, limit: number): MemoryRecordWithoutEmbedding[] {
    return this.queryMemories(
      `SELECT * FROM memories WHERE stale = 1 AND importance < ? AND category IS NULL AND archived = 0 ORDER BY importance ASC LIMIT ?`,
      [importanceBelow, limit],
    );
  }

  listStaleCandidateIds(cutoffIso: string): string[] {
    const rows = this.queryAll(
      `SELECT id FROM memories WHERE last_accessed < ? AND stale = 0 AND category IS NULL AND archived = 0`,
      [cutoffIso],
    );
    return rows.map(row => this.getString(row, 'id'));
  }

  touchMemory(id: string): void {
    if (this.lifecycleOperation) return;
    const now = new Date().toISOString();
    this.execSql(
      `UPDATE memories SET access_count = access_count + 1, last_accessed = ? WHERE id = ?`,
      [now, id],
    );
  }

  recordAccess(
    id: string,
    accessCount: number,
    lastAccessed: string,
    expiresAt?: string | null,
    retentionTier?: RetentionTier,
    reviewDue?: string | null,
  ): void {
    if (this.lifecycleOperation) return;
    const sets = ['access_count = ?', 'last_accessed = ?', 'payload_synced = 0'];
    const params: SqlParams = [accessCount, lastAccessed];
    if (expiresAt !== undefined) {
      sets.push('expires_at = ?');
      params.push(expiresAt);
    }
    if (retentionTier) {
      sets.push('retention_tier = ?');
      params.push(retentionTier);
    }
    if (reviewDue !== undefined) {
      sets.push('review_due = ?');
      params.push(reviewDue);
    }
    params.push(id);
    this.execSql(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`, params);
  }

  markVectorSync(
    id: string, synced: boolean,
    options?: { lifecycleToken?: LifecycleOperationToken; embeddingModel?: string | null },
  ): void {
    this.assertMutableAllowed(options?.lifecycleToken);
    // `embeddingModel` is set in the same statement so lifecycle-owned vector
    // reconciliation can stamp the new identity without widening the general
    // update API's mutation permissions.
    if (options && 'embeddingModel' in options) {
      this.execSql(
        `UPDATE memories SET vector_synced = ?, vector_sync_error = NULL, embedding_model = ? WHERE id = ?`,
        [synced ? 1 : 0, options.embeddingModel ?? null, id],
      );
    } else {
      this.execSql(
        `UPDATE memories SET vector_synced = ?, vector_sync_error = CASE WHEN ? THEN NULL ELSE vector_sync_error END WHERE id = ?`,
        [synced ? 1 : 0, synced ? 1 : 0, id],
      );
    }
  }

  markVectorSyncFailure(
    id: string, error: string, permanent: boolean,
    options?: { lifecycleToken?: LifecycleOperationToken },
  ): void {
    this.assertMutableAllowed(options?.lifecycleToken);
    this.execSql(
      `UPDATE memories SET vector_synced = 0, vector_sync_error = ? WHERE id = ?`,
      [`${permanent ? 'permanent' : 'transient'}:${error.slice(0, 500)}`, id],
    );
  }

  markVectorsSyncBatch(ids: string[], synced: boolean, options?: { lifecycleToken?: LifecycleOperationToken }): void {
    this.assertMutableAllowed(options?.lifecycleToken);
    if (ids.length === 0) return;
    const chunkSize = 500;
    this.withSavepoint('mark_vectors_sync_batch', () => {
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        this.execSql(
          `UPDATE memories SET vector_synced = ? WHERE id IN (${placeholders})`,
          [synced ? 1 : 0, ...chunk],
        );
      }
    });
  }

  markAllVectorsSyncState(synced: boolean, options?: { lifecycleToken?: LifecycleOperationToken }): number {
    this.assertMutableAllowed(options?.lifecycleToken);
    const affected = synced ? this.countUnsyncedVectors() : this.countMemories();
    if (affected === 0) {
      return 0;
    }
    this.execSql(`UPDATE memories SET vector_synced = ? WHERE archived = 0`, [synced ? 1 : 0]);
    return affected;
  }

  recordAccessBatch(
    updates: AccessUpdate[],
  ): void {
    if (this.lifecycleOperation || updates.length === 0) return;
    // A single prepared statement is reused across every row: the tri-state
    // optional fields (expires_at/retention_tier/review_due) are expressed with a
    // `CASE WHEN <changed> THEN <value> ELSE <column>` guard so an "unchanged"
    // field (update.<field> === undefined) is a no-op write in SQL, without
    // needing to know the row's current value in JS and without rebuilding/
    // re-parsing the SQL string per row (matching prior per-row SET-shape
    // behavior exactly). Reused directly (not through `execSql`) because the
    // whole point is compiling the statement once for the loop, not once per row.
    this.withSavepoint('record_access_batch', () => {
      const stmt = this.db.prepare(
        `UPDATE memories SET
          access_count = ?,
          last_accessed = ?,
          expires_at = CASE WHEN ? THEN ? ELSE expires_at END,
          retention_tier = CASE WHEN ? THEN ? ELSE retention_tier END,
          review_due = CASE WHEN ? THEN ? ELSE review_due END
        WHERE id = ?`,
      );
      for (const update of updates) {
        const expiresChanged = update.expires_at !== undefined;
        const tierChanged = !!update.retention_tier;
        const reviewChanged = update.review_due !== undefined;
        const params: SqlParams = [
          update.access_count,
          update.last_accessed,
          expiresChanged ? 1 : 0,
          expiresChanged ? (update.expires_at as string | null) : null,
          tierChanged ? 1 : 0,
          tierChanged ? (update.retention_tier as string) : null,
          reviewChanged ? 1 : 0,
          reviewChanged ? (update.review_due as string | null) : null,
          update.id,
        ];
        stmt.run(...params);
      }
      // Access-driven retention/review changes affect Qdrant filtering and
      // ranking metadata. Search uses this SQLite-only hot path, so only leave
      // a marker here; `StorageManager.refreshStalePayloads` picks it up in the
      // background. The vector itself is untouched by a read, so
      // `vector_synced` (which health reports as drift) stays as it is.
      const ids = updates.map(update => update.id);
      const placeholders = ids.map(() => '?').join(', ');
      this.execSql(`UPDATE memories SET payload_synced = 0 WHERE id IN (${placeholders})`, ids);
    });
  }

  /**
   * Memories whose vector payload lags behind this database (see
   * `recordAccessBatch`), in id order after `afterId`.
   */
  listStalePayloads(limit: number, afterId = ''): MemoryRecordWithoutEmbedding[] {
    return this.queryMemories(
      `SELECT * FROM memories INDEXED BY idx_memories_payload_stale
       WHERE payload_synced = 0 AND id > ? AND archived = 0 AND deletion_pending = 0
       ORDER BY id LIMIT ?`,
      [afterId, limit],
    );
  }

  /** The vector store holds this memory's vector and its current metadata. */
  markPayloadsRefreshed(ids: string[]): void {
    this.assertMutableAllowed();
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.execSql(
      `UPDATE memories SET payload_synced = 1, vector_synced = 1, vector_sync_error = NULL
       WHERE id IN (${placeholders})`,
      ids,
    );
  }

  /**
   * The vector is missing, or was made from other content: no payload refresh
   * can mend that, so hand the memory over to vector reconciliation.
   */
  markPayloadsDrifted(ids: string[]): void {
    this.assertMutableAllowed();
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.execSql(
      `UPDATE memories SET payload_synced = 1, vector_synced = 0 WHERE id IN (${placeholders})`,
      ids,
    );
  }

  listExpiredMemories(nowIso: string, tier?: RetentionTier): MemoryRecordWithoutEmbedding[] {
    const sql = tier
      ? `SELECT * FROM memories WHERE archived = 0 AND decay_eligible = 1 AND expires_at IS NOT NULL AND expires_at < ? AND retention_tier = ? ORDER BY expires_at ASC`
      : `SELECT * FROM memories WHERE archived = 0 AND decay_eligible = 1 AND expires_at IS NOT NULL AND expires_at < ? ORDER BY expires_at ASC`;
    const params: SqlParams = tier ? [nowIso, tier] : [nowIso];
    return this.queryMemories(sql, params);
  }

  /**
   * Keyset-paged GC selection. Direct retention deletion is limited to T2/T3;
   * T1 is surfaced through the review queue and T0 is never expiration-deleted.
   */
  listExpiredMemoriesPage(
    nowIso: string, limit: number, cursor?: string, tier?: RetentionTier,
  ): MemoryRecordWithoutEmbedding[] {
    if (tier === 'T0' || tier === 'T1') return [];
    let sql = `SELECT * FROM memories
       WHERE archived = 0 AND decay_eligible = 1 AND expires_at IS NOT NULL AND expires_at < ?`;
    const params: SqlParams = [nowIso];
    if (tier) {
      sql += ` AND retention_tier = ?`;
      params.push(tier);
    } else {
      sql += ` AND retention_tier IN ('T2', 'T3')`;
    }
    if (cursor) {
      const separator = cursor.indexOf('|');
      if (separator !== -1) {
        const expiresAt = cursor.slice(0, separator);
        const id = cursor.slice(separator + 1);
        sql += ` AND (expires_at > ? OR (expires_at = ? AND id > ?))`;
        params.push(expiresAt, expiresAt, id);
      }
    }
    sql += ` ORDER BY expires_at ASC, id ASC LIMIT ?`;
    params.push(limit);
    return this.queryMemories(sql, params);
  }

  countExpiredDeletableMemories(nowIso: string, tier?: RetentionTier): number {
    if (tier === 'T0' || tier === 'T1') return 0;
    let sql = `SELECT COUNT(*) AS count FROM memories
       WHERE archived = 0 AND decay_eligible = 1 AND expires_at IS NOT NULL AND expires_at < ?`;
    const params: SqlParams = [nowIso];
    if (tier) {
      sql += ` AND retention_tier = ?`;
      params.push(tier);
    } else {
      sql += ` AND retention_tier IN ('T2', 'T3')`;
    }
    const row = this.queryOne(sql, params);
    return row ? this.getNumber(row, 'count') : 0;
  }

  /**
   * `T1` (institutional) memories whose `expires_at` or `review_due` has
   * passed. These are surfaced as review candidates, never as direct-delete
   * candidates: `listExpiredMemories` alone would miss rows whose expiry is
   * still in the future but whose `review_due` has already lapsed, so this
   * query is a separate OR condition rather than reusing that method with a
   * `T1` filter.
   */
  listReviewCandidates(nowIso: string, limit = 200): MemoryRecordWithoutEmbedding[] {
    return this.queryMemories(
      `SELECT * FROM memories WHERE archived = 0 AND retention_tier = 'T1'
       AND ((expires_at IS NOT NULL AND expires_at < ?) OR (review_due IS NOT NULL AND review_due < ?))
       ORDER BY COALESCE(review_due, expires_at) ASC LIMIT ?`,
      [nowIso, nowIso, limit],
    );
  }

  /**
   * Namespace-scoped, paginated companion to `listReviewCandidates`: the
   * review queue surfaced through the `review` MCP tool needs a bound (`due
   * now` or `due within N days`, via `before`) and cursor pagination rather
   * than the GC-oriented top-N-globally shape `listReviewCandidates` has.
   * Only T1 memories carry a `review_due`, so the tier filter mirrors that
   * invariant; ordering is oldest-due-first per the review queue contract.
   */
  listReviewDue(namespace: string, before: string, limit: number, cursor?: string): MemoryRecordWithoutEmbedding[] {
    let sql = `SELECT * FROM memories WHERE archived = 0 AND namespace = ? AND retention_tier = 'T1'
       AND review_due IS NOT NULL AND review_due <= ?`;
    const params: SqlParams = [namespace, before];
    if (cursor) {
      const sepIdx = cursor.indexOf('|');
      if (sepIdx !== -1) {
        const cursorDue = cursor.substring(0, sepIdx);
        const cursorId = cursor.substring(sepIdx + 1);
        sql += ` AND (review_due > ? OR (review_due = ? AND id > ?))`;
        params.push(cursorDue, cursorDue, cursorId);
      }
    }
    sql += ` ORDER BY review_due ASC, id ASC LIMIT ?`;
    params.push(limit);
    return this.queryMemories(sql, params);
  }

  listExpiringMemories(nowIso: string, untilIso: string, limit: number): MemoryRecordWithoutEmbedding[] {
    return this.queryMemories(
      `SELECT * FROM memories WHERE archived = 0 AND expires_at IS NOT NULL AND expires_at >= ? AND expires_at <= ? ORDER BY expires_at ASC LIMIT ?`,
      [nowIso, untilIso, limit],
    );
  }

  countExpiringMemories(nowIso: string, untilIso: string): number {
    const row = this.queryOne(
      `SELECT COUNT(*) as cnt FROM memories WHERE archived = 0 AND expires_at IS NOT NULL AND expires_at >= ? AND expires_at <= ?`,
      [nowIso, untilIso],
    );
    return row ? this.getNumber(row, 'cnt') : 0;
  }

  countByTier(): Record<RetentionTier, number> {
    const counts: Record<RetentionTier, number> = { T0: 0, T1: 0, T2: 0, T3: 0 };
    const rows = this.queryAllCached(
      `SELECT retention_tier, COUNT(*) as cnt FROM memories WHERE archived = 0 GROUP BY retention_tier`,
    );
    for (const row of rows) {
      const tier = this.getString(row, 'retention_tier') as RetentionTier;
      counts[tier] = this.getNumber(row, 'cnt');
    }
    return counts;
  }

  getTierStats(): TierStats[] {
    const counts = this.countByTier();
    return (Object.keys(counts) as RetentionTier[]).map(tier => ({ tier, count: counts[tier] }));
  }

  // `last_success_at` only advances when this call reports a clean run
  // (`degraded = false`); a degraded call leaves it untouched so it keeps
  // reflecting the last time cleanup actually completed cleanly — the basis
  // for the `cleanup_lag_seconds` health signal.
  setRetentionDegraded(
    degraded: boolean, message: string | null = null, completedAt?: string, lifecycleToken?: LifecycleOperationToken,
  ): void {
    this.assertMutableAllowed(lifecycleToken);
    const degradedInt = degraded ? 1 : 0;
    const now = completedAt ?? new Date().toISOString();
    this.execSql(
      `INSERT INTO retention_state (id, degraded, message, last_success_at, updated_at)
       VALUES (1, ?1, ?2, CASE WHEN ?1 = 0 THEN ?3 ELSE NULL END, ?3)
       ON CONFLICT(id) DO UPDATE SET
         degraded = ?1,
         message = ?2,
         last_success_at = CASE WHEN ?1 = 0 THEN ?3 ELSE retention_state.last_success_at END,
         updated_at = ?3`,
      [degradedInt, message, now],
    );
  }

  getRetentionDegraded(): { degraded: boolean; message: string | null; last_success_at: string | null } {
    const row = this.queryOne(`SELECT degraded, message, last_success_at FROM retention_state WHERE id = 1`);
    if (!row) {
      return { degraded: false, message: null, last_success_at: null };
    }
    return {
      degraded: this.getNumber(row, 'degraded') === 1,
      message: this.getNullableString(row, 'message'),
      last_success_at: this.getNullableString(row, 'last_success_at'),
    };
  }

  // Cumulative counters (`distilled_total`/`skipped_total`) accumulate across
  // every run this process (or a prior one, since it's persisted) has
  // recorded; `last_run_degraded` reflects only the most recent run. See
  // add-memory-distillation.
  recordDistillationRun(
    result: { distilled: number; skipped: number; degraded: boolean },
    completedAt?: string,
  ): void {
    this.assertMutableAllowed();
    const now = completedAt ?? new Date().toISOString();
    this.execSql(
      `INSERT INTO distillation_state (id, last_run_at, last_run_degraded, distilled_total, skipped_total)
       VALUES (1, ?1, ?2, ?3, ?4)
       ON CONFLICT(id) DO UPDATE SET
         last_run_at = ?1,
         last_run_degraded = ?2,
         distilled_total = distillation_state.distilled_total + ?3,
         skipped_total = distillation_state.skipped_total + ?4`,
      [now, result.degraded ? 1 : 0, result.distilled, result.skipped],
    );
  }

  getDistillationState(): {
    last_run_at: string | null; last_run_degraded: boolean; distilled_total: number; skipped_total: number;
  } {
    const row = this.queryOne(
      `SELECT last_run_at, last_run_degraded, distilled_total, skipped_total FROM distillation_state WHERE id = 1`,
    );
    if (!row) {
      return { last_run_at: null, last_run_degraded: false, distilled_total: 0, skipped_total: 0 };
    }
    return {
      last_run_at: this.getNullableString(row, 'last_run_at'),
      last_run_degraded: this.getNumber(row, 'last_run_degraded') === 1,
      distilled_total: this.getNumber(row, 'distilled_total'),
      skipped_total: this.getNumber(row, 'skipped_total'),
    };
  }

  /**
   * Distinct namespace/collection pairs currently holding at least one
   * non-archived T2/T3 episodic memory — the scan scope
   * `DistillationService.runOnce` iterates over. See add-memory-distillation.
   */
  listDistillationCollections(): Array<{ namespace: string; collection: string }> {
    const rows = this.queryAll(
      `SELECT DISTINCT namespace, collection FROM memories
       WHERE archived = 0 AND type = 'episodic' AND retention_tier IN ('T2', 'T3')
       ORDER BY namespace, collection`,
    );
    return rows.map(row => ({ namespace: this.getString(row, 'namespace'), collection: this.getString(row, 'collection') }));
  }

  /**
   * The deterministic rotation offset a collection's next distillation run
   * should start its candidate window at (0 for a collection never
   * capped before). See `distillation_collection_state` and
   * bound-corpus-scale-workflows task 2.1.
   */
  getDistillationCursor(namespace: string, collection: string): number {
    const row = this.queryOne(
      `SELECT cursor_offset FROM distillation_collection_state WHERE namespace = ? AND collection = ?`,
      [namespace, collection],
    );
    return row ? this.getNumber(row, 'cursor_offset') : 0;
  }

  /** Persists the next run's rotation offset for one namespace/collection. */
  setDistillationCursor(namespace: string, collection: string, offset: number): void {
    this.assertMutableAllowed();
    this.execSql(
      `INSERT INTO distillation_collection_state (namespace, collection, cursor_offset, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(namespace, collection) DO UPDATE SET
         cursor_offset = ?3,
         updated_at = ?4`,
      [namespace, collection, offset, new Date().toISOString()],
    );
  }

  /**
   * Durable per-collection bootstrap hydration progress
   * (align-runtime-entrypoint-contracts task 3.1). `getBootstrapHydrationState`
   * returns the persisted status for every Qdrant collection this device has
   * previously attempted to hydrate from — `bootstrapFromQdrant` (see
   * storage/index.ts) consults it to skip collections already recorded
   * 'complete' and to retry ones recorded 'failed' (or never attempted at
   * all) on a later call.
   */
  getBootstrapHydrationState(): Array<{
    collection_name: string;
    status: 'complete' | 'failed';
    hydrated_count: number;
    last_error: string | null;
    updated_at: string;
  }> {
    const rows = this.queryAll(`SELECT collection_name, status, hydrated_count, last_error, updated_at FROM bootstrap_hydration_state`);
    return rows.map(row => ({
      collection_name: this.getString(row, 'collection_name'),
      status: this.getString(row, 'status') as 'complete' | 'failed',
      hydrated_count: this.getNumber(row, 'hydrated_count'),
      last_error: this.getNullableString(row, 'last_error'),
      updated_at: this.getString(row, 'updated_at'),
    }));
  }

  /** Records that `collectionName` finished hydrating cleanly this pass. */
  setBootstrapCollectionComplete(collectionName: string, hydratedCount: number): void {
    this.assertMutableAllowed();
    this.execSql(
      `INSERT INTO bootstrap_hydration_state (collection_name, status, hydrated_count, last_error, updated_at)
       VALUES (?1, 'complete', ?2, NULL, ?3)
       ON CONFLICT(collection_name) DO UPDATE SET
         status = 'complete', hydrated_count = ?2, last_error = NULL, updated_at = ?3`,
      [collectionName, hydratedCount, new Date().toISOString()],
    );
  }

  /**
   * Records that `collectionName` failed to hydrate this pass — a later
   * `bootstrapFromQdrant` call (next startup, or an explicit
   * `repair --from-qdrant`) retries it instead of treating an earlier
   * unrelated collection's success as "hydration is done".
   */
  setBootstrapCollectionFailed(collectionName: string, error: string): void {
    this.assertMutableAllowed();
    this.execSql(
      `INSERT INTO bootstrap_hydration_state (collection_name, status, hydrated_count, last_error, updated_at)
       VALUES (?1, 'failed', 0, ?2, ?3)
       ON CONFLICT(collection_name) DO UPDATE SET
         status = 'failed', last_error = ?2, updated_at = ?3`,
      [collectionName, error, new Date().toISOString()],
    );
  }

  countArchivedMemories(): number {
    const row = this.queryOneCached(`SELECT COUNT(*) as cnt FROM memory_archive`);
    return row ? this.getNumber(row, 'cnt') : 0;
  }

  countUnsyncedVectors(): number {
    const row = this.queryOneCached(`SELECT COUNT(*) as cnt FROM memories WHERE archived = 0 AND vector_synced = 0`);
    return row ? this.getNumber(row, 'cnt') : 0;
  }

  listMemoriesNeedingVectorSync(limit: number, cursor?: string): MemoryRecordWithoutEmbedding[] {
    // INDEXED BY: see the comment in listMemories() above — same reasoning,
    // pinned to this query's own vector_synced-seeking covering index.
    let sql = `SELECT * FROM memories INDEXED BY idx_memories_unsynced_created WHERE archived = 0 AND deletion_pending = 0 AND vector_synced = 0`;
    const params: SqlParams = [];
    if (cursor) {
      const sepIdx = cursor.indexOf('|');
      if (sepIdx !== -1) {
        const cursorTime = cursor.substring(0, sepIdx);
        const cursorId = cursor.substring(sepIdx + 1);
        sql += ` AND (created_at > ? OR (created_at = ? AND id > ?))`;
        params.push(cursorTime, cursorTime, cursorId);
      } else {
        sql += ` AND created_at > ?`;
        params.push(cursor);
      }
    }
    sql += ` ORDER BY created_at ASC, id ASC LIMIT ?`;
    params.push(limit);
    return this.queryMemories(sql, params);
  }

  /**
   * Reads the store's persisted expected embedding identity, or null if no
   * vector-producing write has adopted one yet (a fresh store, or one that
   * hasn't written since upgrading to provenance stamping).
   */
  getExpectedEmbeddingIdentity(): string | null {
    const row = this.queryOne(`SELECT identity FROM embedding_state WHERE id = 1`);
    return row ? this.getString(row, 'identity') : null;
  }

  /**
   * Adopts `identity` as the store's expected embedding identity only if no
   * expectation has been recorded yet ("first stamped write"). A no-op when
   * a row already exists — the expected identity is only ever overwritten
   * explicitly by `setExpectedEmbeddingIdentity` (a completed re-embed), so
   * this can be called unconditionally after every compatible write without
   * risk of masking a mismatch that was already recorded.
   */
  adoptEmbeddingIdentityIfAbsent(identity: string): void {
    this.assertMutableAllowed();
    const now = new Date().toISOString();
    this.execSql(
      `INSERT OR IGNORE INTO embedding_state (id, identity, adopted_at, updated_at) VALUES (1, ?, ?, ?)`,
      [identity, now, now],
    );
  }

  /** Unconditionally overwrites the store's expected embedding identity (a completed re-embed). */
  setExpectedEmbeddingIdentity(identity: string): void {
    this.assertMutableAllowed();
    const now = new Date().toISOString();
    this.execSql(
      `INSERT INTO embedding_state (id, identity, adopted_at, updated_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET identity = ?1, updated_at = ?3`,
      [identity, now, now],
    );
  }

  /**
   * The persisted cause of the most recent restore/reconcile vector drift —
   * see `vector_drift_state`'s doc comment above. `cause: null` (no row, or
   * an explicitly cleared one) means no drift is currently on record.
   */
  getVectorDriftState(): { cause: VectorDriftCause | null; message: string | null; updated_at: string | null } {
    const row = this.queryOne(`SELECT cause, message, updated_at FROM vector_drift_state WHERE id = 1`);
    if (!row) return { cause: null, message: null, updated_at: null };
    return {
      cause: (this.getNullableString(row, 'cause') as VectorDriftCause | null),
      message: this.getNullableString(row, 'message'),
      updated_at: this.getNullableString(row, 'updated_at'),
    };
  }

  /**
   * Records (or, with `cause: null`, clears) the current restore/reconcile
   * vector-drift cause. Called by `BackupService` when a restore's drift
   * detection completes (see design.md decision 5) and again once bounded
   * background reconciliation resolves it — so a health poll mid-way
   * through reconciliation, or after auto-retry has been exhausted, still
   * reflects the real cause instead of a stale/absent one.
   */
  setVectorDriftState(cause: VectorDriftCause | null, message: string | null = null): void {
    this.assertMutableAllowed();
    const now = new Date().toISOString();
    this.execSql(
      `INSERT INTO vector_drift_state (id, cause, message, updated_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET cause = ?1, message = ?2, updated_at = ?3`,
      [cause, message, now],
    );
  }

  /**
   * Rows whose embedding stamp differs from `activeIdentity` — the re-embed
   * migration's selection set. Legacy rows (NULL stamp, predating
   * provenance) are excluded unless `includeLegacy` is set, per "Legacy
   * unstamped rows ... included in migration only when explicitly
   * requested".
   */
  countMemoriesWithStaleEmbeddingStamp(activeIdentity: string, includeLegacy: boolean): number {
    const row = this.queryOne(
      `SELECT COUNT(*) as cnt FROM memories
       WHERE archived = 0 AND (embedding_model != ?1 OR (embedding_model IS NULL AND ?2))`,
      [activeIdentity, includeLegacy ? 1 : 0],
    );
    return row ? this.getNumber(row, 'cnt') : 0;
  }

  listMemoriesWithStaleEmbeddingStamp(
    activeIdentity: string, includeLegacy: boolean, limit: number, cursor?: string,
  ): MemoryRecordWithoutEmbedding[] {
    // INDEXED BY idx_memories_archived_created (task 2.4): embedding_model
    // != ? is never seekable by any index, but archived = 0 plus the
    // ORDER BY created_at ASC, id ASC below both are — this index turns the
    // prior corpus-wide SCAN + "USE TEMP B-TREE FOR ORDER BY" into an
    // archived=0 index seek with the sort satisfied by index order, filtering
    // embedding_model post-hoc per row instead of per page.
    let sql = `SELECT * FROM memories INDEXED BY idx_memories_archived_created
       WHERE archived = 0 AND (embedding_model != ?1 OR (embedding_model IS NULL AND ?2))`;
    const params: SqlParams = [activeIdentity, includeLegacy ? 1 : 0];
    if (cursor) {
      const sepIdx = cursor.indexOf('|');
      if (sepIdx !== -1) {
        const cursorTime = cursor.substring(0, sepIdx);
        const cursorId = cursor.substring(sepIdx + 1);
        sql += ` AND (created_at > ? OR (created_at = ? AND id > ?))`;
        params.push(cursorTime, cursorTime, cursorId);
      } else {
        sql += ` AND created_at > ?`;
        params.push(cursor);
      }
    }
    sql += ` ORDER BY created_at ASC, id ASC LIMIT ?`;
    params.push(limit);
    return this.queryMemories(sql, params);
  }

  listMemoryChecksums(): Array<{ id: string; checksum: string }> {
    const rows = this.queryAll(`SELECT id, checksum FROM memories WHERE archived = 0`);
    return rows.map(row => ({ id: this.getString(row, 'id'), checksum: this.getString(row, 'checksum') }));
  }

  archiveMemory(memory: MemoryRecordWithoutEmbedding, expiredAt: string, lifecycleToken?: LifecycleOperationToken): void {
    this.assertMutableAllowed(lifecycleToken);
    this.execSql(
      `INSERT INTO memory_archive (memory_id, summary, tier, namespace, created_at, expired_at, access_count, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(memory_id) DO UPDATE SET
         summary = excluded.summary,
         tier = excluded.tier,
         namespace = excluded.namespace,
         created_at = excluded.created_at,
         expired_at = excluded.expired_at,
         access_count = excluded.access_count,
         tags = excluded.tags`,
      [
        memory.id,
        memory.summary,
        memory.retention_tier,
        memory.namespace,
        memory.created_at,
        expiredAt,
        memory.access_count,
        JSON.stringify(memory.tags),
      ],
    );
  }

  listArchive(limit: number): ArchiveRecord[] {
    const rows = this.queryAll(`SELECT * FROM memory_archive ORDER BY expired_at DESC LIMIT ?`, [limit]);
    return rows.map(row => this.rowToArchive(row));
  }

  searchArchive(query: string, limit: number): ArchiveRecord[] {
    return this.searchArchiveByTerms(null, query, limit);
  }

  /**
   * Namespace-scoped companion to `searchArchive` (which is deliberately
   * namespace-agnostic for the CLI/operator surface): the `search` tool's
   * `include_archived` results must not leak archived memories across
   * namespace boundaries the way an unscoped LIKE query would.
   */
  searchArchived(namespace: string, query: string, limit: number): ArchiveRecord[] {
    return this.searchArchiveByTerms(namespace, query, limit);
  }

  /**
   * Term-matches archived rows on their retained summary/tags (content and
   * vectors are not kept for archived rows, so this is metadata-term search,
   * not semantic search): the query is tokenized via `splitQueryTerms` (the
   * same contract `fullTextSearch` uses) and every term must independently
   * substring-match the summary or tags (ANDed conjuncts, mirroring
   * `fullTextSearchLike`'s per-term shape). A query with no terms matches
   * nothing — never the whole archive.
   */
  private searchArchiveByTerms(namespace: string | null, query: string, limit: number): ArchiveRecord[] {
    const terms = SqliteStore.splitQueryTerms(query);
    if (terms.length === 0) return [];

    const conditions: string[] = [];
    const params: SqlParams = [];
    if (namespace !== null) {
      conditions.push('namespace = ?');
      params.push(namespace);
    }
    for (const term of terms) {
      conditions.push(`(LOWER(summary) LIKE ? ESCAPE '\\' OR LOWER(tags) LIKE ? ESCAPE '\\')`);
      const like = `%${SqliteStore.escapeLike(term)}%`;
      params.push(like, like);
    }
    params.push(limit);

    const rows = this.queryAll(
      `SELECT * FROM memory_archive WHERE ${conditions.join(' AND ')} ORDER BY expired_at DESC LIMIT ?`,
      params,
    );
    return rows.map(row => this.rowToArchive(row));
  }

  getArchiveByMemoryId(memoryId: string): ArchiveRecord | null {
    const row = this.queryOne(`SELECT * FROM memory_archive WHERE memory_id = ? ORDER BY id DESC LIMIT 1`, [memoryId]);
    return row ? this.rowToArchive(row) : null;
  }

  deleteArchive(memoryId: string): void {
    this.assertMutableAllowed();
    this.execSql(`DELETE FROM memory_archive WHERE memory_id = ?`, [memoryId]);
  }

  insertRevision(memoryId: string, revision: number, content: string, updatedAt: string, updatedBy?: string): void {
    this.assertMutableAllowed();
    this.execSql(
      `INSERT INTO memory_revisions (memory_id, revision, content, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)`,
      [memoryId, revision, content, updatedAt, updatedBy ?? null],
    );
  }

  /**
   * Allocates the next history sequence from the persisted maximum, rather
   * than the retained row count. Pruning old revisions therefore cannot make
   * a later update reuse an existing revision number. This store owns one
   * synchronous SQLite handle, so the read and insert cannot interleave with
   * another local writer between these statements.
   */
  insertNextRevision(memoryId: string, content: string, updatedAt: string, updatedBy?: string): number {
    this.assertMutableAllowed();
    const row = this.queryOne(
      `SELECT COALESCE(MAX(revision), 0) + 1 AS next_revision FROM memory_revisions WHERE memory_id = ?`,
      [memoryId],
    );
    const revision = row ? this.getNumber(row, 'next_revision') : 1;
    this.execSql(
      `INSERT INTO memory_revisions (memory_id, revision, content, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)`,
      [memoryId, revision, content, updatedAt, updatedBy ?? null],
    );
    return revision;
  }

  listRevisions(memoryId: string): MemoryRevisionRecord[] {
    const rows = this.queryAll(`SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY revision DESC`, [memoryId]);
    return rows.map(row => ({
      id: this.getNumber(row, 'id'),
      memory_id: this.getString(row, 'memory_id'),
      revision: this.getNumber(row, 'revision'),
      content: this.getString(row, 'content'),
      updated_at: this.getString(row, 'updated_at'),
      updated_by: this.getNullableString(row, 'updated_by'),
    }));
  }

  private rowToMemoryLink(row: SqlRow): MemoryLinkRecord {
    return {
      id: this.getNumber(row, 'id'),
      namespace: this.getString(row, 'namespace'),
      from_id: this.getString(row, 'from_id'),
      to_id: this.getString(row, 'to_id'),
      relation: this.getString(row, 'relation') as MemoryLinkRelation,
      created_at: this.getString(row, 'created_at'),
      created_by: this.getNullableString(row, 'created_by'),
    };
  }

  addMemoryLink(
    namespace: string, fromId: string, toId: string, relation: MemoryLinkRelation, createdBy: string | null,
  ): { record: MemoryLinkRecord; created: boolean } {
    this.assertMutableAllowed();
    // Read-then-write (mirrors getArchiveByMemoryId's read-before-insert
    // shape) rather than INSERT OR IGNORE + a second query, so an existing
    // edge is returned verbatim including its original created_at/created_by.
    const existing = this.queryOne(
      `SELECT * FROM memory_links WHERE from_id = ? AND to_id = ? AND relation = ?`,
      [fromId, toId, relation],
    );
    if (existing) {
      return { record: this.rowToMemoryLink(existing), created: false };
    }

    const now = new Date().toISOString();
    this.execSql(
      `INSERT INTO memory_links (namespace, from_id, to_id, relation, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)`,
      [namespace, fromId, toId, relation, now, createdBy],
    );

    const inserted = this.queryOne(
      `SELECT * FROM memory_links WHERE from_id = ? AND to_id = ? AND relation = ?`,
      [fromId, toId, relation],
    );
    return { record: this.rowToMemoryLink(inserted as SqlRow), created: true };
  }

  listMemoryLinks(
    memoryId: string, options?: { relation?: MemoryLinkRelation },
  ): Array<MemoryLinkRecord & { direction: 'outgoing' | 'incoming' }> {
    const params: SqlParams = [memoryId, memoryId];
    let sql = `SELECT * FROM memory_links WHERE (from_id = ? OR to_id = ?)`;
    if (options?.relation) {
      sql += ` AND relation = ?`;
      params.push(options.relation);
    }
    const rows = this.queryAll(sql, params);
    return rows.map((row) => {
      const record = this.rowToMemoryLink(row);
      return { ...record, direction: record.from_id === memoryId ? ('outgoing' as const) : ('incoming' as const) };
    });
  }

  removeMemoryLink(fromId: string, toId: string, relation: MemoryLinkRelation): boolean {
    this.assertMutableAllowed();
    const existing = this.queryOne(
      `SELECT 1 FROM memory_links WHERE from_id = ? AND to_id = ? AND relation = ?`,
      [fromId, toId, relation],
    );
    if (!existing) return false;

    this.execSql(
      `DELETE FROM memory_links WHERE from_id = ? AND to_id = ? AND relation = ?`,
      [fromId, toId, relation],
    );
    return true;
  }

  getDbSizeBytes(): number {
    try {
      return statSync(this.dbPath).size;
    } catch {
      return 0;
    }
  }

  setCategory(name: string, slot: string, content: string): CategoryRecord {
    this.assertMutableAllowed();
    const now = new Date().toISOString();
    const existing = this.getCategory(name);
    if (existing) {
      this.execSql(
        `UPDATE categories SET content = ?, slot = ?, revision = revision + 1, updated_at = ? WHERE name = ?`,
        [content, slot, now, name],
      );
    } else {
      this.execSql(
        `INSERT INTO categories (name, slot, content, revision, updated_at) VALUES (?, ?, ?, 1, ?)`,
        [name, slot, content, now],
      );
    }
    return this.getCategory(name)!;
  }

  getCategory(name: string): CategoryRecord | null {
    const row = this.queryOne(`SELECT * FROM categories WHERE name = ?`, [name]);
    if (!row) return null;
    return {
      name: this.getString(row, 'name'),
      slot: this.getString(row, 'slot') as CategoryRecord['slot'],
      content: this.getString(row, 'content'),
      updated_at: this.getString(row, 'updated_at'),
      revision: this.getNumber(row, 'revision'),
    };
  }

  listCategories(): CategoryRecord[] {
    const rows = this.queryAll(`SELECT * FROM categories ORDER BY name`);
    return rows.map(row => ({
      name: this.getString(row, 'name'),
      slot: this.getString(row, 'slot') as CategoryRecord['slot'],
      content: this.getString(row, 'content'),
      updated_at: this.getString(row, 'updated_at'),
      revision: this.getNumber(row, 'revision'),
    }));
  }

  deleteCategory(name: string): boolean {
    this.assertMutableAllowed();
    const exists = this.getCategory(name);
    if (!exists) return false;
    this.execSql(`DELETE FROM categories WHERE name = ?`, [name]);
    return true;
  }

  createCollection(namespace: string, name: string, embeddingModel: string, embeddingDimensions: number): void {
    this.assertMutableAllowed();
    const now = new Date().toISOString();
    this.execSql(
      `INSERT OR IGNORE INTO collections (name, namespace, embedding_model, embedding_dimensions, created_at) VALUES (?, ?, ?, ?, ?)`,
      [name, namespace, embeddingModel, embeddingDimensions, now],
    );
  }

  /** Updates collection metadata only after a full vector migration converges. */
  updateAllCollectionEmbeddingIdentity(embeddingModel: string, embeddingDimensions: number): void {
    this.assertMutableAllowed();
    this.withSavepoint('update_collection_embedding_identity', () => {
      this.execSql(
        `UPDATE collections SET embedding_model = ?, embedding_dimensions = ?`,
        [embeddingModel, embeddingDimensions],
      );
    });
  }

  // harden-dual-store-mutations task 1.4: fixed SQL, called on every
  // vector-producing write (StorageManager.ensureCollectionCompatible) and
  // every reconciliation batch item, so it is compiled once per database
  // handle via the same `queryOneCached`/`preparedStatement` cache
  // `getMemoryById` already uses, instead of `db.prepare()` recompiling this
  // statement on every call.
  getCollection(namespace: string, name: string): CollectionRecord | null {
    const row = this.queryOneCached(
      `SELECT * FROM collections WHERE namespace = ? AND name = ?`, [namespace, name],
    );
    if (!row) return null;
    return {
      name: this.getString(row, 'name'),
      namespace: this.getString(row, 'namespace'),
      embedding_model: this.getString(row, 'embedding_model'),
      embedding_dimensions: this.getNumber(row, 'embedding_dimensions'),
    };
  }

  listCollections(namespace?: string): Array<{ name: string; count: number }> {
    const sql = namespace
      ? `SELECT c.name, COUNT(m.id) as count FROM collections c LEFT JOIN memories m ON c.name = m.collection AND c.namespace = m.namespace AND m.archived = 0 WHERE c.namespace = ? GROUP BY c.name ORDER BY c.name`
      : `SELECT c.name, COUNT(m.id) as count FROM collections c LEFT JOIN memories m ON c.name = m.collection AND c.namespace = m.namespace AND m.archived = 0 GROUP BY c.namespace, c.name ORDER BY c.name`;
    const params: SqlParams = namespace ? [namespace] : [];
    const rows = this.queryAll(sql, params);
    return rows.map(row => ({ name: this.getString(row, 'name'), count: this.getNumber(row, 'count') }));
  }

  deleteCollection(namespace: string, name: string): boolean {
    this.assertMutableAllowed();
    const exists = this.queryOne(`SELECT 1 FROM collections WHERE namespace = ? AND name = ?`, [namespace, name]);
    if (!exists) return false;
    this.execSql(`DELETE FROM collections WHERE namespace = ? AND name = ?`, [namespace, name]);
    return true;
  }

  deleteMemoriesInCollection(namespace: string, collection: string): { deleted: number; ids: string[] } {
    this.assertMutableAllowed();
    const idRows = this.queryAll(`SELECT id FROM memories WHERE namespace = ? AND collection = ? AND archived = 0`, [namespace, collection]);
    const ids = idRows.map(row => this.getString(row, 'id'));

    if (ids.length === 0) {
      return { deleted: 0, ids: [] };
    }

    this.withSavepoint('delete_collection_memories', () => {
      const placeholders = ids.map(() => '?').join(', ');
      this.deleteFtsRows(ids);
      this.execSql(`DELETE FROM memory_links WHERE from_id IN (${placeholders}) OR to_id IN (${placeholders})`, [...ids, ...ids]);
      this.execSql(`DELETE FROM memories WHERE id IN (${placeholders})`, ids);
    });

    return { deleted: ids.length, ids };
  }

  insertAudit(entry: AuditEntry, lifecycleToken?: LifecycleOperationToken): void {
    this.assertMutableAllowed(lifecycleToken);
    this.execSql(
      `INSERT INTO audit_log (id, timestamp, namespace, operation, memory_id, client_id, details) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [entry.id, entry.timestamp, entry.namespace, entry.operation, entry.memory_id, entry.client_id, entry.details ?? null],
    );
  }

  /**
   * Keeps the newest `maxEntries` rows in `audit_log` (by `timestamp`,
   * served by `idx_audit_timestamp`) and deletes the rest — the append-only
   * table's only prune path (trim-sqlite-query-and-health-overhead task
   * 4.2). `timestamp` is an ISO-8601 string, so `ORDER BY timestamp DESC`
   * sorts newest-first lexicographically the same as chronologically. `id`
   * is included as a tie-break so rows sharing a `timestamp` still resolve
   * to a stable "keep" set across repeated calls.
   */
  pruneAuditLog(maxEntries: number, lifecycleToken?: LifecycleOperationToken): number {
    this.assertMutableAllowed(lifecycleToken);
    const result = this.db.prepare(
      `DELETE FROM audit_log WHERE id NOT IN (
         SELECT id FROM audit_log ORDER BY timestamp DESC, id DESC LIMIT ?
       )`,
    ).run(maxEntries);
    return Number(result.changes);
  }

  /**
   * For every `memory_id`, keeps the `maxPerMemory` highest `revision`
   * numbers in `memory_revisions` and deletes the rest (task 4.3). A
   * per-memory `ROW_NUMBER()` window (partitioned by `memory_id`, ordered by
   * `revision DESC`) identifies the rows to keep without needing a
   * correlated subquery per memory. `listRevisions`' `ORDER BY revision
   * DESC` and the `memory://{id}/revisions` resource it backs are unaffected
   * — pruning only removes rows from the tail of that ordering.
   */
  pruneRevisions(maxPerMemory: number, lifecycleToken?: LifecycleOperationToken): number {
    this.assertMutableAllowed(lifecycleToken);
    const result = this.db.prepare(
      `DELETE FROM memory_revisions WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY memory_id ORDER BY revision DESC) AS rn
           FROM memory_revisions
         ) WHERE rn > ?
       )`,
    ).run(maxPerMemory);
    return Number(result.changes);
  }

  listAudit(limit: number): AuditEntry[] {
    const rows = this.queryAllCached(`SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT ?`, [limit]);
    return rows.map(row => ({
      id: this.getString(row, 'id'),
      timestamp: this.getString(row, 'timestamp'),
      namespace: this.getString(row, 'namespace'),
      operation: this.getString(row, 'operation') as AuditEntry['operation'],
      memory_id: this.getString(row, 'memory_id'),
      client_id: this.getString(row, 'client_id'),
      details: this.getNullableString(row, 'details') ?? undefined,
    }));
  }

  recordFeedback(entry: RecallFeedbackEntry): void {
    this.assertMutableAllowed();
    this.execSql(
      `INSERT INTO recall_feedback (memory_id, namespace, query, score, useful, client_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.memory_id,
        entry.namespace,
        entry.query,
        entry.score,
        entry.useful ? 1 : 0,
        entry.client_id,
        entry.created_at,
      ],
    );
  }

  insertBackupMeta(path: string, sizeBytes: number, memoryCount: number, checksum: string): void {
    this.assertMutableAllowed();
    this.execSql(
      `INSERT INTO backup_metadata (path, size_bytes, memory_count, checksum, created_at) VALUES (?, ?, ?, ?, ?)`,
      [path, sizeBytes, memoryCount, checksum, new Date().toISOString()],
    );
  }

  listBackups(): Array<{ path: string; size_bytes: number; memory_count: number; created_at: string }> {
    const rows = this.queryAll(`SELECT * FROM backup_metadata ORDER BY created_at DESC`);
    return rows.map(row => ({
      path: this.getString(row, 'path'),
      size_bytes: this.getNumber(row, 'size_bytes'),
      memory_count: this.getNumber(row, 'memory_count'),
      created_at: this.getString(row, 'created_at'),
    }));
  }

  deleteBackupMeta(path: string): void {
    this.assertMutableAllowed();
    this.execSql(`DELETE FROM backup_metadata WHERE path = ?`, [path]);
  }

  /**
   * `DatabaseSync` has no `serialize()`/`export()` (sql.js's whole-image dump).
   * `VACUUM INTO` writes a compacted, self-contained, checkpointed copy of the
   * live database to a unique temp file inside `dataDir`, and returns its
   * path (plus size) instead of reading it into memory — callers that need
   * to hash/copy a potentially large export (backup creation, task 1.4) can
   * stream it in bounded-memory chunks via that path rather than holding a
   * whole-database `Buffer`. The caller owns cleanup of the returned path.
   * See design.md "exportData() via VACUUM INTO".
   */
  exportDataToFile(): { path: string; sizeBytes: number } {
    const tmpPath = join(this.dataDir, `.brain-export-${randomUUID()}.sqlite`);
    this.db.prepare('VACUUM INTO ?').run(tmpPath);
    return { path: tmpPath, sizeBytes: statSync(tmpPath).size };
  }

  /**
   * Whole-buffer convenience wrapper over `exportDataToFile` for callers
   * that genuinely need the full export in memory at once (small databases,
   * tests). Backup creation uses `exportDataToFile` directly instead, to
   * stream a potentially large export rather than buffering it here.
   */
  exportData(): Buffer {
    const { path: tmpPath } = this.exportDataToFile();
    try {
      return readFileSync(tmpPath);
    } finally {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup of the scratch export file.
        }
      }
    }
  }

  getDatabasePath(): string {
    return this.dbPath;
  }

  healthCheck(): boolean {
    try {
      this.db.prepare('SELECT 1').get();
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.cancelDeferredFlush();
    // TRUNCATE checkpoint folds the WAL back into the main file and removes
    // the `-wal`/`-shm` sidecars, so a clean shutdown leaves `brain.db`
    // self-contained and readable by any whole-file reader (old sql.js
    // builds, external inspection tools) — see design.md "close() checkpoints
    // TRUNCATE first".
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.close();
    this.preparedStatements.clear();
  }

  beginLifecycleOperation(reason: string): LifecycleOperationToken {
    if (this.lifecycleOperation) {
      throw new Error(`Storage lifecycle operation already in progress: ${this.lifecycleOperation}`);
    }
    this.cancelDeferredFlush();
    this.lifecycleOperation = reason;
    const token = Object.freeze({}) as LifecycleOperationToken;
    this.lifecycleToken = token;
    return token;
  }

  endLifecycleOperation(lifecycleToken: LifecycleOperationToken, reason?: string): void {
    if (lifecycleToken !== this.lifecycleToken) {
      throw new Error('Lifecycle operation ownership token is invalid');
    }
    if (reason && this.lifecycleOperation !== reason) {
      throw new Error(`Mismatched lifecycle operation end: expected ${this.lifecycleOperation ?? 'none'}, got ${reason}`);
    }
    this.lifecycleOperation = null;
    this.lifecycleToken = null;
  }

  isLifecycleOperationInProgress(): boolean {
    return this.lifecycleOperation !== null;
  }

  getLifecycleOperation(): string | null {
    return this.lifecycleOperation;
  }

  getMemoriesByIds(ids: string[]): MemoryRecordWithoutEmbedding[] {
    if (ids.length === 0) return [];
    const chunkSize = 500;
    const byId = new Map<string, MemoryRecordWithoutEmbedding>();
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      for (const memory of this.queryMemories(
        `SELECT * FROM memories WHERE archived = 0 AND deletion_pending = 0 AND id IN (${placeholders})`,
        chunk,
      )) {
        byId.set(memory.id, memory);
      }
    }
    // Preserve caller order where it matters to a batched operation.
    return ids.flatMap(id => {
      const memory = byId.get(id);
      return memory ? [memory] : [];
    });
  }

  listMemoryIdsInCollection(namespace: string, collection: string): string[] {
    const rows = this.queryAll(`SELECT id FROM memories WHERE namespace = ? AND collection = ? AND archived = 0`, [namespace, collection]);
    return rows.map(row => this.getString(row, 'id'));
  }

  /**
   * Every memory id currently in the store (archived included — hydration
   * must recognize a point as already-present regardless of lifecycle
   * state). Used by `bootstrapFromQdrant` to preload a `Set` once per
   * bootstrap instead of a `getMemoryById` existence probe per Qdrant point
   * (trim-sqlite-query-and-health-overhead task 2.3).
   */
  listMemoryIds(): Set<string> {
    const rows = this.queryAll(`SELECT id FROM memories`);
    return new Set(rows.map(row => this.getString(row, 'id')));
  }

  listCategoryHeaders(): CategoryHeader[] {
    const rows = this.queryAll(`SELECT name, slot, updated_at, revision, LENGTH(content) as content_length FROM categories ORDER BY name`);
    return rows.map(row => ({
      name: this.getString(row, 'name'),
      slot: this.getString(row, 'slot'),
      updated_at: this.getString(row, 'updated_at'),
      revision: this.getNumber(row, 'revision'),
      content_length: this.getNumber(row, 'content_length'),
    }));
  }

  getCategoryContentSlice(name: string, maxChars: number): CategoryContentSlice | null {
    // Both `content` and `content_length` are computed by SQLite in the same
    // character-counting unit, so callers can compare `length` against a
    // SQLite-derived total (e.g. CategoryHeader.content_length) without ever
    // going through JS's UTF-16 `.length` on either side.
    const row = this.queryOne(
      `SELECT substr(content, 1, ?) as content, LENGTH(substr(content, 1, ?)) as content_length FROM categories WHERE name = ?`,
      [maxChars, maxChars, name],
    );
    if (!row) return null;
    return {
      content: this.getNullableString(row, 'content') ?? '',
      length: this.getNumber(row, 'content_length'),
    };
  }

  private queryMemories(sql: string, params: SqlParams): MemoryRecordWithoutEmbedding[] {
    return this.queryAll(sql, params).map(row => this.rowToMemory(row));
  }

  private rowToMemory(row: SqlRow): MemoryRecordWithoutEmbedding {
    return {
      id: this.getString(row, 'id'),
      namespace: this.getString(row, 'namespace'),
      collection: this.getString(row, 'collection'),
      type: this.getString(row, 'type') as MemoryRecord['type'],
      category: this.getNullableString(row, 'category'),
      content: this.getString(row, 'content'),
      summary: this.getString(row, 'summary'),
      tags: JSON.parse(this.getNullableString(row, 'tags') ?? '[]') as string[],
      source: this.getString(row, 'source') as MemoryRecord['source'],
      checksum: this.getString(row, 'checksum'),
      importance: this.getNumber(row, 'importance'),
      retention_tier: (this.getNullableString(row, 'retention_tier') ?? 'T2') as RetentionTier,
      expires_at: this.getNullableString(row, 'expires_at'),
      decay_eligible: this.getBoolean(row, 'decay_eligible'),
      review_due: this.getNullableString(row, 'review_due'),
      access_count: this.getNumber(row, 'access_count'),
      last_operation: this.getString(row, 'last_operation') as MemoryRecord['last_operation'],
      merged_from: this.getNullableString(row, 'merged_from'),
      derived_from: JSON.parse(this.getNullableString(row, 'derived_from') ?? 'null') as string[] | null,
      archived: this.getBoolean(row, 'archived'),
      vector_synced: row.vector_synced === undefined ? true : this.getBoolean(row, 'vector_synced'),
      pinned: row.pinned === undefined ? false : this.getBoolean(row, 'pinned'),
      device_id: this.getNullableString(row, 'device_id'),
      embedding_model: this.getNullableString(row, 'embedding_model'),
      origin: this.parseOrigin(this.getNullableString(row, 'origin')),
      confidence: row.confidence === undefined ? 1.0 : this.getNumber(row, 'confidence'),
      created_at: this.getString(row, 'created_at'),
      updated_at: this.getString(row, 'updated_at'),
      last_accessed: this.getString(row, 'last_accessed'),
    };
  }

  // Fail-soft on corrupt/legacy JSON: a malformed `origin` column must never
  // block a memory read, matching the project's general fail-soft-on-read
  // posture for optional metadata (see `derived_from`/`tags` parsing above).
  // See add-memory-provenance-metadata.
  private parseOrigin(raw: string | null): MemoryOrigin | null {
    if (raw === null) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as MemoryOrigin;
      }
      return null;
    } catch {
      return null;
    }
  }

  private rowToArchive(row: SqlRow): ArchiveRecord {
    return {
      id: this.getNumber(row, 'id'),
      memory_id: this.getString(row, 'memory_id'),
      summary: this.getString(row, 'summary'),
      tier: this.getString(row, 'tier') as RetentionTier,
      namespace: this.getString(row, 'namespace'),
      created_at: this.getString(row, 'created_at'),
      expired_at: this.getString(row, 'expired_at'),
      access_count: this.getNumber(row, 'access_count'),
      tags: JSON.parse(this.getNullableString(row, 'tags') ?? '[]') as string[],
    };
  }

  // -- Bootstrap session methods --

  createBootstrapSession(namespace: string, totalSections: number): void {
    const now = new Date().toISOString();
    for (let i = 1; i <= totalSections; i++) {
      this.execSql(
        `INSERT OR IGNORE INTO bootstrap_sessions (namespace, section_number, status, memory_ids, updated_at) VALUES (?, ?, 'pending', '[]', ?)`,
        [namespace, i, now],
      );
    }
  }

  getBootstrapSession(namespace: string): BootstrapSectionRow[] {
    const rows = this.queryAll(`SELECT * FROM bootstrap_sessions WHERE namespace = ? ORDER BY section_number`, [namespace]);
    return rows.map(row => ({
      namespace: this.getString(row, 'namespace'),
      section_number: this.getNumber(row, 'section_number'),
      status: this.getString(row, 'status') as 'pending' | 'complete',
      memory_ids: JSON.parse(this.getString(row, 'memory_ids')) as string[],
      updated_at: this.getString(row, 'updated_at'),
    }));
  }

  updateBootstrapSection(namespace: string, sectionNumber: number, status: 'pending' | 'complete', memoryIds: string[]): void {
    const now = new Date().toISOString();
    this.execSql(
      `UPDATE bootstrap_sessions SET status = ?, memory_ids = ?, updated_at = ? WHERE namespace = ? AND section_number = ?`,
      [status, JSON.stringify(memoryIds), now, namespace, sectionNumber],
    );
  }

  resetBootstrapSection(namespace: string, sectionNumber: number): string[] {
    const memoryIds = this.getBootstrapSectionMemoryIds(namespace, sectionNumber);
    this.clearBootstrapSection(namespace, sectionNumber);
    return memoryIds;
  }

  /**
   * Reads the memory IDs tracked for a section WITHOUT clearing them. Callers that need to
   * delete the underlying memories (including their Qdrant vectors) before the section's
   * tracking is cleared should use this together with `clearBootstrapSection`, so the
   * recovery list survives a mid-deletion failure (see `clearBootstrapSection`).
   */
  getBootstrapSectionMemoryIds(namespace: string, sectionNumber: number): string[] {
    const row = this.queryOne(`SELECT memory_ids FROM bootstrap_sessions WHERE namespace = ? AND section_number = ?`, [namespace, sectionNumber]);
    return row ? (JSON.parse(this.getString(row, 'memory_ids')) as string[]) : [];
  }

  /**
   * Clears a section's tracked memory IDs and marks it pending. Callers deleting the
   * underlying memories first (see `getBootstrapSectionMemoryIds`) should only call this
   * AFTER every deletion succeeds, so a failed deletion leaves `memory_ids` intact and the
   * section recoverable/re-resettable rather than orphaning Qdrant vectors with no tracked
   * recovery list.
   */
  clearBootstrapSection(namespace: string, sectionNumber: number): void {
    const now = new Date().toISOString();
    this.execSql(
      `UPDATE bootstrap_sessions SET status = 'pending', memory_ids = '[]', updated_at = ? WHERE namespace = ? AND section_number = ?`,
      [now, namespace, sectionNumber],
    );
  }

  bootstrapSessionExists(namespace: string): boolean {
    const row = this.queryOne(`SELECT COUNT(*) as cnt FROM bootstrap_sessions WHERE namespace = ?`, [namespace]);
    return row ? this.getNumber(row, 'cnt') > 0 : false;
  }

  private ensureMemoryColumns(): void {
    // Guard: if the memories table doesn't exist yet (fresh DB), skip migrations —
    // SCHEMA_SQL will create it with all columns present.
    const tableFound = this.queryOne(`SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`);
    if (!tableFound) {
      return;
    }

    const existingColumns = new Set<string>();
    for (const row of this.queryAll(`PRAGMA table_info(memories)`)) {
      existingColumns.add(this.getString(row, 'name'));
    }

    const requiredColumns: Array<{ name: string; sql: string }> = [
      { name: 'retention_tier', sql: `ALTER TABLE memories ADD COLUMN retention_tier TEXT NOT NULL DEFAULT 'T2'` },
      { name: 'expires_at', sql: `ALTER TABLE memories ADD COLUMN expires_at TEXT` },
      { name: 'decay_eligible', sql: `ALTER TABLE memories ADD COLUMN decay_eligible INTEGER NOT NULL DEFAULT 1` },
      { name: 'review_due', sql: `ALTER TABLE memories ADD COLUMN review_due TEXT` },
      { name: 'archived', sql: `ALTER TABLE memories ADD COLUMN archived INTEGER NOT NULL DEFAULT 0` },
      { name: 'vector_synced', sql: `ALTER TABLE memories ADD COLUMN vector_synced INTEGER NOT NULL DEFAULT 1` },
      { name: 'vector_sync_error', sql: `ALTER TABLE memories ADD COLUMN vector_sync_error TEXT` },
      { name: 'deletion_pending', sql: `ALTER TABLE memories ADD COLUMN deletion_pending INTEGER NOT NULL DEFAULT 0` },
      { name: 'device_id', sql: `ALTER TABLE memories ADD COLUMN device_id TEXT` },
      { name: 'embedding_model', sql: `ALTER TABLE memories ADD COLUMN embedding_model TEXT` },
      { name: 'pinned', sql: `ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0` },
      { name: 'derived_from', sql: `ALTER TABLE memories ADD COLUMN derived_from TEXT` },
      { name: 'origin', sql: `ALTER TABLE memories ADD COLUMN origin TEXT` },
      { name: 'confidence', sql: `ALTER TABLE memories ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0` },
      { name: 'payload_synced', sql: `ALTER TABLE memories ADD COLUMN payload_synced INTEGER NOT NULL DEFAULT 1` },
    ];

    for (const column of requiredColumns) {
      if (!existingColumns.has(column.name)) {
        this.db.exec(column.sql);
      }
    }

    // Before this column existed, every read cleared `vector_synced` instead,
    // and nothing set it again. Queue those rows once for a payload refresh,
    // which tells them apart from real vector drift by comparing checksums
    // with the vector store. Rows without an embedding stamp never had a
    // vector, so there is no payload of theirs to refresh.
    if (!existingColumns.has('payload_synced')) {
      this.db.exec(
        `UPDATE memories SET payload_synced = 0
         WHERE vector_synced = 0 AND embedding_model IS NOT NULL AND archived = 0`,
      );
    }
  }

  private assertMutableAllowed(lifecycleToken?: LifecycleOperationToken): void {
    if (this.lifecycleOperation && lifecycleToken !== this.lifecycleToken) {
      throw new Error(`Storage lifecycle operation in progress: ${this.lifecycleOperation}`);
    }
    // Cross-process guard: `this.lifecycleOperation` only reflects a restore
    // (or other lifecycle op) running in *this* process — a restore driven
    // from another CLI invocation or server process leaves it `null` here,
    // so without this check a concurrent write would silently land on a
    // database image the restoring process is about to rename away or
    // replace. `BackupService.acquireRestoreDirectoryLock` creates this file
    // (`<data_dir>/.restore.lock`) for the whole restore, including the
    // rename-aside/activation window in `activateDatabaseImage` above, so
    // its mere presence — regardless of which process holds it — is enough
    // to refuse a mutation here rather than let it race the swap. Skipped
    // whenever *this* process already knows about a lifecycle op (handled,
    // correctly, by the branch above) so a restoring process's own
    // token-authorized calls are never blocked by its own lock file.
    if (!this.lifecycleOperation && existsSync(this.restoreLockPath())) {
      throw new Error('Storage lifecycle operation in progress: restore (held by another process)');
    }
  }

  private restoreLockPath(): string {
    return join(this.dataDir, '.restore.lock');
  }

  private getRow(value: unknown): SqlRow {
    return value as SqlRow;
  }

  private getString(row: SqlRow, key: string): string {
    const value = row[key];
    if (typeof value !== 'string') {
      throw new Error(`Expected string column "${key}"`);
    }
    return value;
  }

  private getNullableString(row: SqlRow, key: string): string | null {
    const value = row[key];
    if (value == null) {
      return null;
    }
    if (typeof value !== 'string') {
      throw new Error(`Expected nullable string column "${key}"`);
    }
    return value;
  }

  private getNumber(row: SqlRow, key: string): number {
    const value = row[key];
    if (typeof value !== 'number') {
      throw new Error(`Expected number column "${key}"`);
    }
    return value;
  }

  private getBoolean(row: SqlRow, key: string): boolean {
    return Boolean(this.getNumber(row, key));
  }

  private toSqlValue(value: string | number | boolean | string[] | null, key: string): SqlValue {
    if (typeof value === 'string' || typeof value === 'number' || value === null) {
      return value;
    }
    throw new Error(`Unsupported SQL value for "${key}"`);
  }
}

/**
 * Shared durability tail for both the whole-buffer (`atomicWriteFileSync`)
 * and streamed (`atomicWriteStreamAsync`) writers below: fsyncs the
 * already-fully-written temp file, renames it into place, restricts its
 * mode, and fsyncs the containing directory where supported. `tmpPath` must
 * already be completely written and closed before this runs.
 */
function finalizeDurableTempFile(tmpPath: string, targetPath: string): void {
  const fileDescriptor = openSync(tmpPath, 'r');
  try {
    fsyncSync(fileDescriptor);
  } finally {
    closeSync(fileDescriptor);
  }
  renameSync(tmpPath, targetPath);
  chmodSync(targetPath, 0o600);

  // Filesystems that do not support syncing a directory (notably some
  // Windows filesystems) report EINVAL/EPERM; rename remains the strongest
  // available atomic guarantee there. Propagate all other failures.
  const directoryDescriptor = openSync(dirname(targetPath), 'r');
  try {
    try {
      fsyncSync(directoryDescriptor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'ENOTSUP') throw err;
    }
  } finally {
    closeSync(directoryDescriptor);
  }
}

export function atomicWriteFileSync(targetPath: string, data: Buffer | string): void {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    // An exclusive unique temp file prevents one interrupted writer from
    // deleting or replacing another writer's staged artifact. 0600 keeps
    // backups, database images, and credentials out of other local accounts.
    writeFileSync(tmpPath, data, { mode: 0o600, flag: 'wx' });
    finalizeDurableTempFile(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed && existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Preserve the original writer failure; a unique stale temp file is
        // harmless and cannot be mistaken for a committed artifact.
      }
    }
  }
}

/**
 * Streamed counterpart to `atomicWriteFileSync`: `write` is handed an
 * exclusively-created (0600) temp `WriteStream` to push chunks into —
 * incrementally, via `writeChunk` below, never requiring the caller to
 * assemble the full content as one in-memory buffer — and once it resolves,
 * the temp file is finalized (fsync, rename, dir fsync) the same durable way
 * `atomicWriteFileSync` finalizes its whole-buffer write. Used by backup
 * creation (make-backup-restore-transactional task 1.4) to stream a
 * potentially large SQLite export through hashing and disk output with
 * memory bounded by chunk size, not database size.
 */
export async function atomicWriteStreamAsync(
  targetPath: string,
  write: (dest: WriteStream) => Promise<void>,
): Promise<void> {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const dest = createWriteStream(tmpPath, { mode: 0o600, flags: 'wx' });
    await new Promise<void>((resolve, reject) => {
      dest.on('error', reject);
      write(dest).then(
        () => dest.end(),
        reject,
      );
      dest.on('finish', resolve);
    });
    finalizeDurableTempFile(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed && existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Preserve the original writer failure; a unique stale temp file is
        // harmless and cannot be mistaken for a committed artifact.
      }
    }
  }
}

/**
 * Writes one chunk to `stream` and resolves only once it has been flushed
 * (the write callback fired), rather than as soon as it is buffered. Callers
 * that `await` this before requesting their next chunk (e.g. reading the
 * next piece from a source stream via `for await`) never build up more than
 * one chunk of unflushed data in memory, regardless of total transfer size.
 */
export function writeChunk(stream: WriteStream, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (err) => (err ? reject(err) : resolve()));
  });
}
