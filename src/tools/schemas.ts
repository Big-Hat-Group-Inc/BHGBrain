// Shared JSON-schema fragments for outputSchema declarations
// (add-server-instructions-and-tool-metadata): mirror `src/domain/types.ts`
// and handler return objects so `structuredContent` on every tool is
// validatable by clients. Branches leave `additionalProperties` open and use
// `anyOf` (never `oneOf`) because result shapes overlap (e.g. `collections`
// delete is a superset of create). Fields never emitted on these paths
// (e.g. `SearchResult.vector`) are intentionally omitted.
const MEMORY_TYPE_SCHEMA = { type: 'string', enum: ['episodic', 'semantic', 'procedural'] };
const RETENTION_TIER_SCHEMA = { type: 'string', enum: ['T0', 'T1', 'T2', 'T3'] };
const CATEGORY_SLOT_SCHEMA = { type: 'string', enum: ['company-values', 'architecture', 'coding-requirements', 'custom'] };
const LINK_RELATION_SCHEMA = { type: 'string', enum: ['refines', 'contradicts', 'derived_from', 'about_same_entity', 'follows'] };
const LINK_DIRECTION_SCHEMA = { type: 'string', enum: ['outgoing', 'incoming'] };
const HEALTH_STATUS_SCHEMA = { type: 'string', enum: ['healthy', 'degraded', 'unhealthy'] };
const VECTOR_RECONCILIATION_STATE_SCHEMA = {
  type: 'string',
  enum: ['reconciled', 'reconciling', 'pending', 'surplus_suspected'],
};

const MEMORY_ORIGIN_SCHEMA = {
  type: ['object', 'null'],
  properties: {
    session_id: { type: 'string' },
    tool: { type: 'string' },
    repo: { type: 'string' },
    branch: { type: 'string' },
  },
};

const SEARCH_RESULT_SCHEMA = {
  type: 'object' as const,
  properties: {
    id: { type: 'string' },
    content: { type: 'string' },
    summary: { type: 'string' },
    type: MEMORY_TYPE_SCHEMA,
    tags: { type: 'array', items: { type: 'string' } },
    score: { type: 'number' },
    semantic_score: { type: 'number' },
    fulltext_score: { type: 'number' },
    rerank_score: { type: 'number' },
    retention_tier: RETENTION_TIER_SCHEMA,
    expires_at: { type: ['string', 'null'] },
    expiring_soon: { type: 'boolean' },
    device_id: { type: ['string', 'null'] },
    created_at: { type: 'string' },
    last_accessed: { type: 'string' },
    archived: { type: 'boolean' },
    linked_from: { type: 'string' },
    link_relation: LINK_RELATION_SCHEMA,
    link_direction: LINK_DIRECTION_SCHEMA,
    origin: MEMORY_ORIGIN_SCHEMA,
    confidence: { type: 'number' },
  },
  required: ['id', 'content', 'summary', 'type', 'tags', 'score', 'retention_tier', 'created_at', 'last_accessed'],
};

const WRITE_RESULT_SCHEMA = {
  type: 'object' as const,
  properties: {
    id: { type: 'string' },
    summary: { type: 'string' },
    type: MEMORY_TYPE_SCHEMA,
    operation: { type: 'string', enum: ['ADD', 'UPDATE', 'DELETE', 'NOOP'] },
    merged_with_id: { type: 'string' },
    created_at: { type: 'string' },
  },
  required: ['id', 'summary', 'type', 'operation', 'created_at'],
};

const COLLECTION_INFO_SCHEMA = {
  type: 'object' as const,
  properties: {
    name: { type: 'string' },
    count: { type: 'number' },
  },
  required: ['name', 'count'],
};

const CATEGORY_RECORD_SCHEMA = {
  type: 'object' as const,
  properties: {
    name: { type: 'string' },
    slot: CATEGORY_SLOT_SCHEMA,
    content: { type: 'string' },
    revision: { type: 'number' },
    updated_at: { type: 'string' },
  },
  required: ['name', 'slot', 'content', 'revision', 'updated_at'],
};

const CATEGORY_PREVIEW_SCHEMA = {
  type: 'object' as const,
  properties: {
    name: { type: 'string' },
    slot: CATEGORY_SLOT_SCHEMA,
    preview: { type: 'string' },
    revision: { type: 'number' },
    updated_at: { type: 'string' },
  },
  required: ['name', 'slot', 'preview', 'revision', 'updated_at'],
};

const BACKUP_INFO_SCHEMA = {
  type: 'object' as const,
  properties: {
    path: { type: 'string' },
    size_bytes: { type: 'number' },
    memory_count: { type: 'number' },
    created_at: { type: 'string' },
    missing: { type: 'boolean' },
  },
  required: ['path', 'size_bytes', 'memory_count', 'created_at', 'missing'],
};

const VECTOR_RECONCILIATION_SCHEMA = {
  type: 'object' as const,
  properties: {
    status: HEALTH_STATUS_SCHEMA,
    message: { type: 'string' },
    state: VECTOR_RECONCILIATION_STATE_SCHEMA,
    unsynced_vectors: { type: 'number' },
    drift_cause: { type: ['string', 'null'], enum: ['full-rebuild', 'inspection-failed', 'partial-drift', null] },
    qdrant_points_total: { type: 'number' },
    sqlite_memory_count: { type: 'number' },
    checked_at: { type: 'string' },
  },
  required: ['status', 'state', 'unsynced_vectors'],
};

const MEMORY_REVISION_SCHEMA = {
  type: 'object' as const,
  properties: {
    id: { type: 'number' },
    memory_id: { type: 'string' },
    revision: { type: 'number' },
    content: { type: 'string' },
    updated_at: { type: 'string' },
    updated_by: { type: ['string', 'null'] },
  },
  required: ['id', 'memory_id', 'revision', 'content', 'updated_at', 'updated_by'],
};

const MEMORY_LINK_SCHEMA = {
  type: 'object' as const,
  properties: {
    id: { type: 'number' },
    from_id: { type: 'string' },
    to_id: { type: 'string' },
    relation: LINK_RELATION_SCHEMA,
    direction: LINK_DIRECTION_SCHEMA,
    created_at: { type: 'string' },
    created_by: { type: ['string', 'null'] },
  },
  required: ['id', 'from_id', 'to_id', 'relation', 'direction', 'created_at', 'created_by'],
};

const BOOTSTRAP_PROGRESS_SCHEMA = {
  type: 'object' as const,
  properties: {
    complete: { type: 'number' },
    total: { type: 'number' },
  },
  required: ['complete', 'total'],
};

const BOOTSTRAP_SECTION_STATUS_SCHEMA = {
  type: 'object' as const,
  properties: {
    section: { type: 'number' },
    status: { type: 'string', enum: ['pending', 'complete'] },
    memory_count: { type: 'number' },
  },
  required: ['section', 'status', 'memory_count'],
};

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

export interface McpToolInputProperty {
  type?: string | string[];
  enum?: string[];
  description?: string;
  [key: string]: unknown;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, McpToolInputProperty>;
    required?: string[];
    additionalProperties?: boolean;
  };
  outputSchema?: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'remember',
    title: 'Remember',
    description: 'Store a durable fact, decision, or preference for later sessions, deduplicating or updating close matches (a correction can replace an earlier memory). Use for lasting user or project knowledge, not transient chatter or secrets. Defaults to namespace `global` and collection `general`. Returns `{ results: [{ id, summary, type, operation, merged_with_id?, created_at }] }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        content: { type: 'string', description: 'The content to remember', maxLength: 100000 },
        namespace: { type: 'string', description: 'Namespace scope (default: global)', pattern: '^[a-zA-Z0-9/-]{1,200}$' },
        collection: { type: 'string', description: 'Collection name (default: general)', pattern: '^[a-zA-Z0-9-]{1,100}$' },
        type: { type: 'string', enum: ['episodic', 'semantic', 'procedural'], description: 'Memory type' },
        tags: { type: 'array', items: { type: 'string', pattern: '^[a-zA-Z0-9-]+$', maxLength: 100 }, maxItems: 20 },
        category: { type: 'string', description: 'Category name for persistent policy context', maxLength: 100 },
        importance: { type: 'number', minimum: 0, maximum: 1, description: 'Importance score 0-1' },
        source: { type: 'string', enum: ['cli', 'api', 'agent', 'import'], description: 'Memory source' },
        retention_tier: { type: 'string', enum: ['T0', 'T1', 'T2', 'T3'], description: 'Optional explicit retention tier' },
        pinned: { type: 'boolean', description: 'Pin this memory so it is always included in memory://inject payloads, bounded by defaults.pin_limit_per_namespace. On ADD, defaults to false when omitted; on UPDATE (dedup merge), omitting preserves the existing memory\'s pin state — pass explicitly to change it.' },
        origin: {
          type: 'object' as const,
          description: 'Caller-supplied content provenance: which session/tool/repo/branch produced this memory. All fields optional free-form strings.',
          properties: {
            session_id: { type: 'string', maxLength: 200 },
            tool: { type: 'string', maxLength: 100 },
            repo: { type: 'string', maxLength: 200 },
            branch: { type: 'string', maxLength: 200 },
          },
          additionalProperties: false,
        },
        confidence: { type: 'number', minimum: 0, maximum: 1, description: 'How much to trust this memory\'s content, 0-1. Defaults per-source from pipeline.default_confidence when omitted.' },
      },
      required: ['content'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        results: { type: 'array', items: WRITE_RESULT_SCHEMA },
      },
      required: ['results'],
    },
    // Destructive: when new content invalidates or contradicts a close match,
    // the write pipeline returns DELETE and permanently deletes that memory
    // with no archive (src/pipeline/index.ts:366-376,487-497 via
    // src/storage/index.ts:335-358 deleteMemory); UPDATE also overwrites
    // non-T0 content without a revision snapshot (src/storage/index.ts:218).
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'recall',
    title: 'Recall',
    description: 'Retrieve active memories by semantic similarity to a natural-language query, optionally filtered by collection, type, tags, date range, or one-hop links (`follow_links`). Prefer `recall` before answering questions that depend on earlier sessions; use `search` instead when you need keywords, fulltext/hybrid modes, or archived memories. Defaults to namespace `global`. Returns `{ results: [...], truncated }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'The recall query', maxLength: 500 },
        namespace: { type: 'string', pattern: '^[a-zA-Z0-9/-]{1,200}$' },
        collection: { type: 'string', pattern: '^[a-zA-Z0-9-]{1,100}$' },
        type: { type: 'string', enum: ['episodic', 'semantic', 'procedural'] },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 20 },
        limit: { type: 'number', minimum: 1, maximum: 20, default: 5 },
        min_score: { type: 'number', minimum: 0, maximum: 1, default: 0.6, description: 'Cosine-similarity threshold applied to the semantic score, not the fused/adjusted score' },
        after: { type: 'string', format: 'date-time', description: 'Only include memories with created_at >= this ISO 8601 timestamp (inclusive)' },
        before: { type: 'string', format: 'date-time', description: 'Only include memories with created_at <= this ISO 8601 timestamp (inclusive)' },
        follow_links: { type: 'boolean', description: 'Also return each result\'s one-hop linked memories (relate tool edges, both directions, all relations), marked with linked_from/link_relation/link_direction. Default false.', default: false },
      },
      required: ['query'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        results: { type: 'array', items: SEARCH_RESULT_SCHEMA },
        truncated: {
          type: 'boolean',
          description: 'True when trailing results were left out to keep the response within defaults.max_response_chars (see bound-corpus-scale-workflows).',
        },
      },
      required: ['results', 'truncated'],
    },
    // Pure read: destructiveHint/idempotentHint are meaningless per spec when
    // readOnlyHint is true, so only readOnlyHint/openWorldHint are declared.
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'forget',
    title: 'Forget',
    description: 'Permanently delete one memory and its vector by ID, with no archive. Use only when the user asks to remove a specific memory; to remove a whole collection use `collections` with `action: "delete"`. Finds the memory by ID across namespaces. Returns `{ deleted, id }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', format: 'uuid', description: 'The memory ID to delete' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        deleted: { type: 'boolean' },
        id: { type: 'string' },
      },
      required: ['deleted', 'id'],
    },
    // Hard delete; repeat delete of the same id adds nothing beyond the
    // first (idempotent), and is inherently destructive.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'search',
    title: 'Search',
    description: 'Search memories in `semantic`, `fulltext` (keyword/BM25), or `hybrid` (default) mode, optionally setting `include_archived: true` to append archived summary matches. Prefer `search` for exact terms, a chosen mode, or archived memories; use `recall` instead for semantic lookup with type/tag filters or linked neighbors. Defaults to namespace `global`. Returns `{ results: [...], degraded, truncated }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', maxLength: 500 },
        namespace: { type: 'string', pattern: '^[a-zA-Z0-9/-]{1,200}$' },
        collection: { type: 'string', pattern: '^[a-zA-Z0-9-]{1,100}$' },
        mode: { type: 'string', enum: ['semantic', 'fulltext', 'hybrid'], default: 'hybrid' },
        limit: { type: 'number', minimum: 1, maximum: 50, default: 10 },
        include_archived: { type: 'boolean', description: 'Also search archived memories (retained summary/tags only), appended and marked archived: true. Default false.', default: false },
        after: { type: 'string', format: 'date-time', description: 'Only include memories with created_at >= this ISO 8601 timestamp (inclusive)' },
        before: { type: 'string', format: 'date-time', description: 'Only include memories with created_at <= this ISO 8601 timestamp (inclusive)' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        results: { type: 'array', items: SEARCH_RESULT_SCHEMA },
        degraded: { type: 'boolean' },
        truncated: {
          type: 'boolean',
          description: 'True when trailing results were left out to keep the response within defaults.max_response_chars (see bound-corpus-scale-workflows).',
        },
      },
      required: ['results', 'degraded', 'truncated'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'tag',
    title: 'Tag',
    description: 'Add or remove tags on an existing memory, or pin/unpin it for `memory://inject` without changing its content. Use to organize or curate memories after storing them; changes are reversible. Finds the memory by ID across namespaces. Returns `{ id, tags }` with the updated tag list.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', format: 'uuid' },
        add: { type: 'array', items: { type: 'string', pattern: '^[a-zA-Z0-9-]+$', maxLength: 100 }, maxItems: 20 },
        remove: { type: 'array', items: { type: 'string', pattern: '^[a-zA-Z0-9-]+$', maxLength: 100 }, maxItems: 20 },
        pinned: { type: 'boolean', description: 'Pin or unpin this memory without touching its content or tags, bounded by defaults.pin_limit_per_namespace. Omit to leave pin state unchanged.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['id', 'tags'],
    },
    // Reversible metadata edit: tags/pin state can always be added/removed back.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'collections',
    title: 'Collections',
    description: 'Manage memory collections in a namespace (default: `global`). `action: "create"` registers a collection for `remember` or `import`; `action: "delete"` removes a collection (pass `force: true` to permanently delete its memories too). Returns `{ ok, namespace, name }` for create, plus `deleted_memory_count` for delete. To list collections and counts, use `collections_list`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['create', 'delete'] },
        namespace: { type: 'string', pattern: '^[a-zA-Z0-9/-]{1,200}$', description: 'Namespace scope (default: global)' },
        name: { type: 'string', pattern: '^[a-zA-Z0-9-]{1,100}$' },
        force: { type: 'boolean', description: 'Required to delete non-empty collections' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        {
          title: 'create',
          properties: {
            ok: { type: 'boolean', enum: [true] },
            namespace: { type: 'string' },
            name: { type: 'string' },
          },
          required: ['ok', 'namespace', 'name'],
        },
        {
          title: 'delete',
          properties: {
            ok: { type: 'boolean', enum: [true] },
            namespace: { type: 'string' },
            name: { type: 'string' },
            deleted_memory_count: { type: 'number' },
          },
          required: ['ok', 'namespace', 'name', 'deleted_memory_count'],
        },
      ],
    },
    // `delete` with `force: true` cascades memory deletion.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'collections_list',
    title: 'List Collections',
    description: 'List collections in a namespace (default: `global`) with their active memory counts. Read-only; use before creating a collection or choosing a `collection` filter for `remember`, `recall`, or `search`. Returns `{ collections: [{ name, count }], truncated }`, bounded by `defaults.max_response_chars`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        namespace: { type: 'string', pattern: '^[a-zA-Z0-9/-]{1,200}$', description: 'Namespace scope (default: global)' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        collections: { type: 'array', items: COLLECTION_INFO_SCHEMA },
        truncated: { type: 'boolean' },
      },
      required: ['collections', 'truncated'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'category',
    title: 'Category',
    description: 'Write persistent policy categories shared across memories (slots: company-values, architecture, coding-requirements, custom). `action: "set"` creates or overwrites a category\'s content; `action: "delete"` permanently removes it. Use to maintain standing rules or preferences. Returns the category record `{ name, slot, content, revision, updated_at }` on set, or `{ ok, name }` on delete. To read categories, use `category_get`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['set', 'delete'] },
        name: { type: 'string', pattern: '^[a-zA-Z0-9-]{1,100}$' },
        slot: { type: 'string', enum: ['company-values', 'architecture', 'coding-requirements', 'custom'] },
        content: { type: 'string', maxLength: 100000 },
      },
      required: ['action'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        { title: 'set', ...CATEGORY_RECORD_SCHEMA },
        {
          title: 'delete',
          properties: {
            ok: { type: 'boolean', enum: [true] },
            name: { type: 'string' },
          },
          required: ['ok', 'name'],
        },
      ],
    },
    // `delete` removes policy context; `set` overwrites existing content with
    // no prior-content snapshot (src/storage/sqlite.ts:2752-2768).
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'category_get',
    title: 'Get Category',
    description: 'Read persistent policy categories without changing them. Pass `name` to fetch one category\'s full content, or omit `name` to list all categories with 200-character previews. Use to check standing rules before applying or updating them with `category`. Returns `{ name, slot, content, revision, updated_at }` for one category, or `{ categories: [{ name, slot, preview, revision, updated_at }] }` for all.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', pattern: '^[a-zA-Z0-9-]{1,100}$', description: 'Category name to read; omit to list all categories' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        { title: 'get', ...CATEGORY_RECORD_SCHEMA },
        {
          title: 'list',
          properties: {
            categories: { type: 'array', items: CATEGORY_PREVIEW_SCHEMA },
          },
          required: ['categories'],
        },
      ],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'backup',
    title: 'Backup',
    description: 'Manage SQLite memory backups. `action: "create"` writes a timestamped `.bhgb` snapshot (pruning old backups per retention policy); `action: "list"` shows recorded backups; `action: "restore"` overwrites both stores from a backup file (`path`), discarding newer writes — use only when the user asks. Returns `{ path, size_bytes, memory_count, created_at, missing }` (create), `{ backups: [...] }` (list), or `{ memory_count, metadata_activated, vector_reconciliation }` (restore).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['create', 'restore', 'list'] },
        path: { type: 'string', description: "Backup file to restore: a file name from `backup list`, or its full path. Must be inside the server's backups directory (required for restore)." },
      },
      required: ['action'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        { title: 'create', ...BACKUP_INFO_SCHEMA },
        {
          title: 'list',
          properties: {
            backups: { type: 'array', items: BACKUP_INFO_SCHEMA },
          },
          required: ['backups'],
        },
        {
          title: 'restore',
          properties: {
            memory_count: { type: 'number' },
            metadata_activated: { type: 'boolean' },
            vector_reconciliation: VECTOR_RECONCILIATION_SCHEMA,
          },
          required: ['memory_count', 'metadata_activated', 'vector_reconciliation'],
        },
      ],
    },
    // `restore` overwrites both stores.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'bootstrap',
    title: 'Bootstrap Interview',
    description: 'Run the stateful 10-section onboarding interview that stores profile memories (namespace default: `profile`). `action: "start"` begins or resumes; `action: "submit"` stores a section\'s answers; `action: "status"` checks progress; `action: "reset"` deletes a section\'s memories (requires `confirm: "RESET"`). Returns the current/next section with questions, completion status, or `{ section, message, memories_removed }` for reset. Pass `namespace: "profile"` to `recall` to read stored answers.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['start', 'submit', 'status', 'reset'], description: 'The action to perform' },
        section: { type: 'number', minimum: 1, maximum: 10, description: 'Section number (required for submit and reset)' },
        answers: { type: 'string', description: 'Your answers for the section (required for submit)', maxLength: 500000 },
        namespace: { type: 'string', description: 'Namespace scope (default: profile)', pattern: '^[a-zA-Z0-9/-]{1,200}$' },
        confirm: { type: 'string', description: 'Required for action: "reset" only — must be exactly "RESET". Omitted or wrong values leave storage unchanged.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        {
          title: 'start',
          properties: {
            complete: { type: 'boolean', enum: [false] },
            current_section: { type: 'number' },
            title: { type: 'string' },
            questions: { type: 'array', items: { type: 'string' } },
            instructions: { type: 'string' },
            progress: BOOTSTRAP_PROGRESS_SCHEMA,
          },
          required: ['complete', 'current_section', 'title', 'questions', 'instructions', 'progress'],
        },
        {
          title: 'start-complete',
          properties: {
            complete: { type: 'boolean', enum: [true] },
            message: { type: 'string' },
            total_memories: { type: 'number' },
            sections: { type: 'array', items: BOOTSTRAP_SECTION_STATUS_SCHEMA },
          },
          required: ['complete', 'message', 'total_memories', 'sections'],
        },
        {
          title: 'submit',
          properties: {
            submitted: { type: 'number' },
            memories_stored: { type: 'number' },
            complete: { type: 'boolean', enum: [false] },
            next_section: { type: 'number' },
            title: { type: 'string' },
            questions: { type: 'array', items: { type: 'string' } },
            progress: BOOTSTRAP_PROGRESS_SCHEMA,
          },
          required: ['submitted', 'memories_stored', 'complete', 'next_section', 'title', 'questions', 'progress'],
        },
        {
          title: 'submit-complete',
          properties: {
            submitted: { type: 'number' },
            memories_stored: { type: 'number' },
            complete: { type: 'boolean', enum: [true] },
            message: { type: 'string' },
            total_memories: { type: 'number' },
          },
          required: ['submitted', 'memories_stored', 'complete', 'message', 'total_memories'],
        },
        {
          title: 'status-empty',
          properties: {
            exists: { type: 'boolean', enum: [false] },
            message: { type: 'string' },
          },
          required: ['exists', 'message'],
        },
        {
          title: 'status',
          properties: {
            exists: { type: 'boolean', enum: [true] },
            namespace: { type: 'string' },
            complete_sections: { type: 'number' },
            total_sections: { type: 'number' },
            total_memories: { type: 'number' },
            last_updated: { type: ['string', 'null'] },
            sections: {
              type: 'array',
              items: {
                type: 'object' as const,
                properties: {
                  ...BOOTSTRAP_SECTION_STATUS_SCHEMA.properties,
                  title: { type: 'string' },
                },
                required: ['section', 'title', 'status', 'memory_count'],
              },
            },
          },
          required: ['exists', 'namespace', 'complete_sections', 'total_sections', 'total_memories', 'last_updated', 'sections'],
        },
        {
          title: 'reset',
          properties: {
            section: { type: 'number' },
            message: { type: 'string' },
            memories_removed: { type: 'number' },
          },
          required: ['section', 'message', 'memories_removed'],
        },
      ],
    },
    // `start`/`submit`/`status` are additive/non-destructive, but the MCP SDK
    // cannot express a per-action annotation — `reset` permanently deletes
    // the section's memories, so the whole tool is marked destructive (see
    // design.md decision 6) and `reset` additionally requires an exact
    // confirm: "RESET" value (align-runtime-entrypoint-contracts task 2.4).
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'import',
    title: 'Import',
    description: 'Import a 10-section `profile` or `freeform` document as discrete memories, chunking long text. Defaults to namespace `profile` (pass `namespace: "profile"` to `recall` to find them). Set `dry_run: true` to preview without writing; real writes deduplicate like `remember` and may replace close memories. Returns `{ dry_run, format, memories_created, duplicates_skipped, collections, sections_processed?, sections_ignored?, previews? (dry run), failed?, failures? }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        format: { type: 'string', enum: ['profile', 'freeform'], description: 'Input format: "profile" for 10-section bootstrap output, "freeform" for arbitrary text' },
        content: { type: 'string', description: 'The document text to import', maxLength: 500000 },
        namespace: { type: 'string', description: 'Namespace scope (default: profile)', pattern: '^[a-zA-Z0-9/-]{1,200}$' },
        dry_run: { type: 'boolean', description: 'If true, returns a preview of what would be stored without writing', default: false },
      },
      required: ['format', 'content'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        {
          title: 'dry-run',
          properties: {
            dry_run: { type: 'boolean', enum: [true] },
            format: { type: 'string', enum: ['profile', 'freeform'] },
            memories_created: { type: 'number' },
            duplicates_skipped: { type: 'number' },
            collections: { type: 'array', items: { type: 'string' } },
            sections_processed: { type: 'number' },
            sections_ignored: { type: 'array', items: { type: 'number' } },
            previews: {
              type: 'array',
              items: {
                type: 'object' as const,
                properties: {
                  content_snippet: { type: 'string' },
                  collection: { type: 'string' },
                  type: MEMORY_TYPE_SCHEMA,
                  retention_tier: RETENTION_TIER_SCHEMA,
                  tags: { type: 'array', items: { type: 'string' } },
                  section: { type: 'number' },
                },
                required: ['content_snippet', 'collection', 'type', 'retention_tier', 'tags'],
              },
            },
          },
          required: ['dry_run', 'format', 'memories_created', 'duplicates_skipped', 'collections', 'previews'],
        },
        {
          title: 'import',
          properties: {
            dry_run: { type: 'boolean', enum: [false] },
            format: { type: 'string', enum: ['profile', 'freeform'] },
            memories_created: { type: 'number' },
            duplicates_skipped: { type: 'number' },
            collections: { type: 'array', items: { type: 'string' } },
            sections_processed: { type: 'number' },
            sections_ignored: { type: 'array', items: { type: 'number' } },
            failed: { type: 'number' },
            failures: {
              type: 'array',
              items: {
                type: 'object' as const,
                properties: {
                  chunk_index: { type: 'number' },
                  error: { type: 'string' },
                },
                required: ['chunk_index', 'error'],
              },
            },
          },
          required: ['dry_run', 'format', 'memories_created', 'duplicates_skipped', 'collections'],
        },
      ],
    },
    // Destructive: each chunk runs through WritePipeline.process
    // (src/tools/import.ts:191), which can DELETE or overwrite an existing
    // memory on invalidation/contradiction just like `remember`.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'revisions',
    title: 'Revisions',
    description: '`action: "revert"` restores a memory\'s content to an earlier stored revision number and re-embeds it. Use after inspecting history with `revisions_list` when the user asks to undo a content change; overwrites current content (prior content is kept as a revision only for T0 memories). Finds the memory by ID across namespaces. Returns `{ id, revision, content }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['revert'] },
        id: { type: 'string', format: 'uuid', description: 'The memory ID' },
        revision: { type: 'number', description: 'Revision number to revert to (required for revert)' },
      },
      required: ['action', 'id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string' },
        revision: { type: 'number' },
        content: { type: 'string' },
      },
      required: ['id', 'revision', 'content'],
    },
    // Destructive: `revert` overwrites current content via `updateMemory`,
    // which only snapshots prior content for T0 memories
    // (src/storage/index.ts:218-234,299-331); non-T0 content cannot be recovered.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'revisions_list',
    title: 'List Revisions',
    description: 'List a memory\'s revision history, newest first, with full historical content for each revision. Read-only; call before `revisions` with `action: "revert"` to pick a revision number. Finds the memory by ID across namespaces. Returns `{ id, revisions: [{ id, memory_id, revision, content, updated_at, updated_by }], truncated }`, bounded by `defaults.max_response_chars`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', format: 'uuid', description: 'The memory ID whose revisions to list' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string' },
        revisions: { type: 'array', items: MEMORY_REVISION_SCHEMA },
        truncated: { type: 'boolean' },
      },
      required: ['id', 'revisions', 'truncated'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'review',
    title: 'Review Queue',
    description: 'Disposition T1 review-queue memories by ID. `action: "keep"` confirms a memory and re-extends its review/expiry dates; `action: "archive"` removes active content/vector, keeping only summary/tags/tier; `action: "restore"` creates a new active stub from an archived summary (full content is not recovered). Returns `{ id, review_due, expires_at }` (keep), `{ id, archived }` (archive), or `{ id, restored_from, archive_id, restored }` (restore). To list due memories, use `review_list`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['keep', 'archive', 'restore'], description: 'The action to perform' },
        id: { type: 'string', format: 'uuid', description: 'Memory ID (for restore, the original memory ID looked up in the archive)' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        {
          title: 'keep',
          properties: {
            id: { type: 'string' },
            review_due: { type: ['string', 'null'] },
            expires_at: { type: ['string', 'null'] },
          },
          required: ['id', 'review_due', 'expires_at'],
        },
        {
          title: 'archive',
          properties: {
            id: { type: 'string' },
            archived: { type: 'boolean', enum: [true] },
          },
          required: ['id', 'archived'],
        },
        {
          title: 'restore',
          properties: {
            id: { type: 'string' },
            restored_from: { type: 'string' },
            archive_id: { type: 'number' },
            restored: { type: 'boolean', enum: [true] },
          },
          required: ['id', 'restored_from', 'archive_id', 'restored'],
        },
      ],
    },
    // Destructive: `archive` keeps only summary/tags/tier in memory_archive
    // (src/storage/sqlite.ts:2544-2568) then hard-deletes content/vector/links;
    // `restore` rebuilds only a summary stub under a new id
    // (src/domain/archive-restore.ts:35-50), so full content is unrecoverable.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'review_list',
    title: 'List Review Queue',
    description: 'List T1 memories due for review in a namespace (default: `global`), oldest first, with an optional `days` look-ahead (default 0 = due now) and cursor pagination. Read-only; use to find memories to `keep` or `archive` with `review`. Returns `{ items: [{ id, namespace, collection, summary, tags, retention_tier, review_due, expires_at }], cursor }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        days: { type: 'number', minimum: 0, maximum: 3650, default: 0, description: 'Look-ahead window in days beyond "due now"' },
        namespace: { type: 'string', description: 'Namespace scope (default: global)', pattern: '^[a-zA-Z0-9/-]{1,200}$' },
        limit: { type: 'number', minimum: 1, maximum: 100, default: 20, description: 'Page size' },
        cursor: { type: 'string', description: 'Pagination cursor from a prior review_list call' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object' as const,
            properties: {
              id: { type: 'string' },
              namespace: { type: 'string' },
              collection: { type: 'string' },
              summary: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              retention_tier: RETENTION_TIER_SCHEMA,
              review_due: { type: ['string', 'null'] },
              expires_at: { type: ['string', 'null'] },
            },
            required: ['id', 'namespace', 'collection', 'summary', 'tags', 'retention_tier', 'review_due', 'expires_at'],
          },
        },
        cursor: { type: ['string', 'null'] },
      },
      required: ['items', 'cursor'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'feedback',
    title: 'Feedback',
    description: 'Record whether a previously recalled or searched memory was useful, as an append-only event for later analysis. Purely additive: has no effect on ranking, lifecycle, or future results in this version. Use after a `recall` or `search` result helped (or failed to help) answer the user. Finds the memory by ID. Returns `{ id, useful, recorded_at }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', format: 'uuid', description: 'The memory ID from a prior recall/search result' },
        useful: { type: 'boolean', description: 'Whether the result was useful' },
        query: { type: 'string', maxLength: 500, description: 'The query that produced this result, for later analysis (not validated against any prior call)' },
        score: { type: 'number', minimum: 0, maximum: 1, description: 'The score the caller observed for this result, for later analysis' },
      },
      required: ['id', 'useful'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string' },
        useful: { type: 'boolean' },
        recorded_at: { type: 'string' },
      },
      required: ['id', 'useful', 'recorded_at'],
    },
    // Records an event; does not mutate the referenced memory itself.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'relate',
    title: 'Relate',
    description: 'Connect memories in the same namespace with typed, directed edges (`refines`, `contradicts`, `derived_from`, `about_same_entity`, `follows`). `action: "add"` creates an edge (idempotent: re-adding returns the existing edge); `action: "remove"` deletes a specific edge, which can be re-added. Returns the edge `{ id, namespace, from_id, to_id, relation, created_at, created }` on add, or `{ removed, from_id, to_id, relation }` on remove. To list links, use `relate_list`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['add', 'remove'], description: 'The action to perform' },
        from_id: { type: 'string', format: 'uuid', description: 'Source memory ID (required for add/remove)' },
        to_id: { type: 'string', format: 'uuid', description: 'Target memory ID (required for add/remove)' },
        relation: { type: 'string', enum: ['refines', 'contradicts', 'derived_from', 'about_same_entity', 'follows'], description: 'Edge type (required for add/remove)' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        {
          title: 'add',
          properties: {
            id: { type: 'number' },
            namespace: { type: 'string' },
            from_id: { type: 'string' },
            to_id: { type: 'string' },
            relation: LINK_RELATION_SCHEMA,
            created_at: { type: 'string' },
            created: { type: 'boolean' },
          },
          required: ['id', 'namespace', 'from_id', 'to_id', 'relation', 'created_at', 'created'],
        },
        {
          title: 'remove',
          properties: {
            removed: { type: 'boolean', enum: [true] },
            from_id: { type: 'string' },
            to_id: { type: 'string' },
            relation: LINK_RELATION_SCHEMA,
          },
          required: ['removed', 'from_id', 'to_id', 'relation'],
        },
      ],
    },
    // `add` is idempotent (re-adding returns the existing edge); `remove` is
    // a targeted, reversible-by-re-adding edge deletion, not a memory delete.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'relate_list',
    title: 'List Memory Links',
    description: 'List typed edges connected to a memory, in both directions by default, optionally filtered by `relation` or `direction` (`from`, `to`, `both`). Read-only; works for active and archived memories and finds the memory by ID across namespaces. Use to inspect links before `relate` or `recall` with `follow_links`. Returns `{ id, links: [{ id, from_id, to_id, relation, direction, created_at, created_by }] }`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', format: 'uuid', description: 'The memory whose links to list' },
        relation: { type: 'string', enum: ['refines', 'contradicts', 'derived_from', 'about_same_entity', 'follows'], description: 'Optional edge-type filter' },
        direction: { type: 'string', enum: ['from', 'to', 'both'], default: 'both', description: 'Filter edges by direction relative to id' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string' },
        links: { type: 'array', items: MEMORY_LINK_SCHEMA },
      },
      required: ['id', 'links'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'repair',
    title: 'Repair',
    description: 'Repair local state from external sources (CLI-only unless `security.expose_admin_tools` is true). `mode: "from-qdrant"` (default) recovers SQLite rows missing from Qdrant payloads; `mode: "re-embed"` migrates vectors stamped with a stale embedding model; `mode: "reconcile"` verifies memories flagged unsynced against Qdrant — confirmed vectors flip the flag without re-embedding, missing ones are re-embedded. `dry_run: true` previews without writing. Returns scan and recovery counts (from-qdrant), identity migration counts (re-embed), or verify/re-embed counts (reconcile).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        mode: { type: 'string', enum: ['from-qdrant', 're-embed', 'reconcile'], description: 'Repair mode. "from-qdrant" recovers missing SQLite rows from Qdrant payloads; "re-embed" migrates vectors stamped with a stale embedding identity to the active one; "reconcile" re-checks unsynced rows against Qdrant and flips stale flags (re-embedding only what is genuinely missing).', default: 'from-qdrant' },
        dry_run: { type: 'boolean', description: 'If true, only report what would change without making changes', default: false },
        device_id: { type: 'string', description: '(from-qdrant only) Filter recovery to only points matching this device_id. Mutually exclusive with all_devices.', pattern: '^[a-zA-Z0-9._-]{1,64}$' },
        all_devices: { type: 'boolean', description: '(from-qdrant only) Explicitly recover points from all devices. Mutually exclusive with device_id. This is also the default behavior when neither field is provided.', default: false },
        include_legacy: { type: 'boolean', description: '(re-embed only) Also re-embed legacy rows with no embedding stamp at all, not just rows stamped with a different model.', default: false },
        batch_size: { type: 'number', description: '(re-embed, reconcile) Memories processed per batch.', minimum: 1, maximum: 500, default: 50 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        {
          title: 'from-qdrant',
          properties: {
            dry_run: { type: 'boolean' },
            all_devices: { type: 'boolean' },
            device_id_filter: { type: ['string', 'null'] },
            collections_scanned: { type: 'number' },
            points_scanned: { type: 'number' },
            already_in_sqlite: { type: 'number' },
            skipped_no_content: { type: 'number' },
            skipped_device_filter: { type: 'number' },
            recovered: { type: 'number' },
            errors: { type: 'array', items: { type: 'string' } },
          },
          required: ['dry_run', 'all_devices', 'device_id_filter', 'collections_scanned', 'points_scanned', 'already_in_sqlite', 'skipped_no_content', 'recovered'],
        },
        {
          title: 're-embed-dry-run',
          properties: {
            mode: { type: 'string', enum: ['re-embed'] },
            dry_run: { type: 'boolean', enum: [true] },
            active_identity: { type: 'string' },
            expected_identity: { type: ['string', 'null'] },
            include_legacy: { type: 'boolean' },
            would_re_embed: { type: 'number' },
          },
          required: ['mode', 'dry_run', 'active_identity', 'expected_identity', 'include_legacy', 'would_re_embed'],
        },
        {
          title: 're-embed',
          properties: {
            mode: { type: 'string', enum: ['re-embed'] },
            dry_run: { type: 'boolean', enum: [false] },
            active_identity: { type: 'string' },
            include_legacy: { type: 'boolean' },
            updated: { type: 'number' },
            failed: { type: 'number' },
            remaining: { type: 'number' },
            bound_reached: { type: 'boolean' },
            converged: { type: 'boolean' },
          },
          required: ['mode', 'dry_run', 'active_identity', 'include_legacy', 'updated', 'failed', 'remaining', 'bound_reached', 'converged'],
        },
        {
          title: 'reconcile-dry-run',
          properties: {
            mode: { type: 'string', enum: ['reconcile'] },
            dry_run: { type: 'boolean', enum: [true] },
            unsynced_vectors: { type: 'number' },
          },
          required: ['mode', 'dry_run', 'unsynced_vectors'],
        },
        {
          title: 'reconcile',
          properties: {
            mode: { type: 'string', enum: ['reconcile'] },
            dry_run: { type: 'boolean', enum: [false] },
            verified: { type: 'number' },
            re_embedded: { type: 'number' },
            failed: { type: 'number' },
            remaining: { type: 'number' },
            bound_reached: { type: 'boolean' },
          },
          required: ['mode', 'dry_run', 'verified', 're_embedded', 'failed', 'remaining', 'bound_reached'],
        },
      ],
    },
    // Reconstructive; safe to repeat (re-scans and only recovers what's missing).
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'consolidate',
    title: 'Consolidate Duplicates',
    description: 'Discover or merge near-duplicate memories (namespace default: `global`, collection `general`). `action: "list"` scans a bounded page for clusters and returns `{ clusters: [{ members, suggested_target }], cursor }` (`suggested_target` is a hint only). `action: "merge"` merges explicit `source_ids` into `target_id`: unions tags, raises importance to the max, and archives sources (keeping only summary/tags/tier; full content is unrecoverable), returning `{ target_id, merged, failed, failures }`. Always requires explicit `target_id`/`source_ids`; no automatic merge.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['list', 'merge'], description: 'The action to perform' },
        namespace: { type: 'string', description: 'Namespace scope (default: global)', pattern: '^[a-zA-Z0-9/-]{1,200}$' },
        collection: { type: 'string', description: 'Collection name (default: general)', pattern: '^[a-zA-Z0-9-]{1,100}$' },
        cursor: { type: 'string', description: '(list only) Pagination cursor from a prior list call' },
        min_cluster_size: { type: 'number', minimum: 2, default: 2, description: '(list only) Minimum members for a cluster to be reported' },
        target_id: { type: 'string', format: 'uuid', description: '(merge only) The memory id every source is merged into' },
        source_ids: { type: 'array', items: { type: 'string', format: 'uuid' }, minItems: 1, description: '(merge only) Memory ids to merge into target_id and archive' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object' as const,
      anyOf: [
        {
          title: 'list',
          properties: {
            clusters: {
              type: 'array',
              items: {
                type: 'object' as const,
                properties: {
                  members: {
                    type: 'array',
                    items: {
                      type: 'object' as const,
                      properties: {
                        id: { type: 'string' },
                        summary: { type: 'string' },
                        tags: { type: 'array', items: { type: 'string' } },
                        importance: { type: 'number' },
                        access_count: { type: 'number' },
                        updated_at: { type: 'string' },
                      },
                      required: ['id', 'summary', 'tags', 'importance', 'access_count', 'updated_at'],
                    },
                  },
                  suggested_target: { type: 'string' },
                },
                required: ['members', 'suggested_target'],
              },
            },
            cursor: { type: ['string', 'null'] },
          },
          required: ['clusters', 'cursor'],
        },
        {
          title: 'merge',
          properties: {
            target_id: { type: 'string' },
            merged: { type: 'array', items: { type: 'string' } },
            failed: { type: 'array', items: { type: 'string' } },
            failures: {
              type: 'array',
              items: {
                type: 'object' as const,
                properties: {
                  id: { type: 'string' },
                  stage: { type: 'string', enum: ['lookup', 'archive', 'delete'] },
                  code: { type: 'string', enum: ['NOT_FOUND', 'LIFECYCLE_LOCKED', 'ARCHIVE_FAILED', 'DELETE_FAILED'] },
                  message: { type: 'string' },
                },
                required: ['id', 'stage', 'code', 'message'],
              },
            },
          },
          required: ['target_id', 'merged', 'failed', 'failures'],
        },
      ],
    },
    // Destructive: `merge` archives sources (summary/tags/tier only) and
    // hard-deletes them (src/tools/index.ts:1116-1122), and overwrites the
    // target's tags/importance/merged_from without a metadata undo (:1163-1168).
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
];

/** Task 2.4: single source of truth for "is this a known MCP tool name",
 * kept in lockstep with `dispatch`'s switch in `src/tools/index.ts` by a
 * unit test (`schemas.test.ts`). */
export const MCP_TOOL_NAMES: ReadonlySet<string> = new Set(MCP_TOOL_DEFINITIONS.map(t => t.name));

/**
 * Returns the tool list exposed to MCP callers for `config`. When
 * `security.expose_admin_tools` is off (the default), `repair` is omitted and
 * `backup` is narrowed to `create` and `list` (`restore` is CLI-only).
 * `buildMcpServer` uses this same list both for `tools/list` and for
 * recognizing tool names in `tools/call`, so a withheld tool gets the exact
 * unknown-tool protocol error.
 */
export function getToolsForConfig(config?: {
  security?: { expose_admin_tools?: boolean };
}): McpToolDefinition[] {
  if (config?.security?.expose_admin_tools) {
    return [...MCP_TOOL_DEFINITIONS];
  }
  return MCP_TOOL_DEFINITIONS
    .filter(tool => tool.name !== 'repair')
    .map((tool): McpToolDefinition => {
      if (tool.name !== 'backup') return tool;
      return {
        ...tool,
        description: 'Create or list SQLite memory backups. `action: "create"` writes a `.bhgb` snapshot (pruning old backups per retention policy); `action: "list"` shows recorded backups. Returns `{ path, size_bytes, memory_count, created_at, missing }` for create, or `{ backups: [...] }` for list. Restoring a backup is an operator action available only from the command line (bhgbrain backup restore).',
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            action: { ...tool.inputSchema.properties.action, enum: ['create', 'list'] },
          },
        },
      };
    });
}
