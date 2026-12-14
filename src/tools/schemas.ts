// Shared JSON-schema fragments for outputSchema declarations (task 2.2/2.3):
// mirror `src/domain/types.ts` `SearchResult` and `WriteResult` so
// `structuredContent` on `recall`/`search`/`remember` is validatable by
// clients. Fields never emitted on these paths (e.g. `SearchResult.vector`)
// are intentionally omitted.
const SEARCH_RESULT_SCHEMA = {
  type: 'object' as const,
  properties: {
    id: { type: 'string' },
    content: { type: 'string' },
    summary: { type: 'string' },
    type: { type: 'string', enum: ['episodic', 'semantic', 'procedural'] },
    tags: { type: 'array', items: { type: 'string' } },
    score: { type: 'number' },
    semantic_score: { type: 'number' },
    fulltext_score: { type: 'number' },
    retention_tier: { type: 'string', enum: ['T0', 'T1', 'T2', 'T3'] },
    expires_at: { type: ['string', 'null'] },
    expiring_soon: { type: 'boolean' },
    device_id: { type: ['string', 'null'] },
    created_at: { type: 'string' },
    last_accessed: { type: 'string' },
    archived: { type: 'boolean' },
    linked_from: { type: 'string' },
    link_relation: { type: 'string', enum: ['refines', 'contradicts', 'derived_from', 'about_same_entity', 'follows'] },
    link_direction: { type: 'string', enum: ['outgoing', 'incoming'] },
  },
  required: ['id', 'content', 'summary', 'type', 'tags', 'score', 'retention_tier', 'created_at', 'last_accessed'],
};

const WRITE_RESULT_SCHEMA = {
  type: 'object' as const,
  properties: {
    id: { type: 'string' },
    summary: { type: 'string' },
    type: { type: 'string', enum: ['episodic', 'semantic', 'procedural'] },
    operation: { type: 'string', enum: ['ADD', 'UPDATE', 'DELETE', 'NOOP'] },
    merged_with_id: { type: 'string' },
    created_at: { type: 'string' },
  },
  required: ['id', 'summary', 'type', 'operation', 'created_at'],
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
    description: 'Store a memory for long-term recall. Supports deduplication and automatic classification.',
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
    description: 'Retrieve relevant memories by semantic similarity to a query.',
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
    description: 'Delete a specific memory by ID.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', format: 'uuid', description: 'The memory ID to delete' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    // Hard delete; repeat delete of the same id adds nothing beyond the
    // first (idempotent), and is inherently destructive.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'search',
    title: 'Search',
    description: 'Search memories using semantic, fulltext, or hybrid search modes.',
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
      required: ['results', 'truncated'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'tag',
    title: 'Tag',
    description: 'Add or remove tags from a memory.',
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
    // Reversible metadata edit: tags/pin state can always be added/removed back.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'collections',
    title: 'Collections',
    description: 'Create or delete memory collections. action: "create" registers a collection in a namespace; "delete" removes it (pass force: true to permanently delete all memories in a non-empty collection). Returns { ok, namespace, name } (plus deleted_memory_count on delete). To list collections and their memory counts, use the read-only collections_list tool.',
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
    // `delete` with `force: true` cascades memory deletion.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'collections_list',
    title: 'List Collections',
    description: 'List memory collections in a namespace (default: global) with their active memory counts. Read-only; use before creating a collection, or to choose a collection filter for recall, search, or remember. Returns { collections: [{ name, count }], truncated }, bounded by defaults.max_response_chars.',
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
        collections: {
          type: 'array',
          items: {
            type: 'object' as const,
            properties: {
              name: { type: 'string' },
              count: { type: 'number' },
            },
            required: ['name', 'count'],
          },
        },
        truncated: { type: 'boolean' },
      },
      required: ['collections', 'truncated'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'category',
    title: 'Category',
    description: 'Set or delete persistent policy categories (company-values, architecture, coding-requirements, custom). action: "set" creates or overwrites a category\'s content; "delete" permanently removes it. Returns the saved category record on set, or { ok, name } on delete. To read one category or list all categories with previews, use the read-only category_get tool.',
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
    // `delete` removes policy context; `set` overwrites existing content with
    // no prior-content snapshot (src/storage/sqlite.ts:2752-2768).
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'category_get',
    title: 'Get Category',
    description: 'Read persistent policy categories without changing them. Pass name to fetch one category\'s full content, or omit name to list all categories with 200-character previews. Use before applying or updating a policy category. Returns { name, slot, content, revision, updated_at } for a named category, or { categories: [...] } when listing all.',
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
        {
          title: 'get',
          properties: {
            name: { type: 'string' },
            slot: { type: 'string', enum: ['company-values', 'architecture', 'coding-requirements', 'custom'] },
            content: { type: 'string' },
            revision: { type: 'number' },
            updated_at: { type: 'string' },
          },
          required: ['name', 'slot', 'content', 'revision', 'updated_at'],
        },
        {
          title: 'list',
          properties: {
            categories: {
              type: 'array',
              items: {
                type: 'object' as const,
                properties: {
                  name: { type: 'string' },
                  slot: { type: 'string', enum: ['company-values', 'architecture', 'coding-requirements', 'custom'] },
                  preview: { type: 'string' },
                  revision: { type: 'number' },
                  updated_at: { type: 'string' },
                },
                required: ['name', 'slot', 'preview', 'revision', 'updated_at'],
              },
            },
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
    description: 'Create, list, or restore memory backups.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['create', 'restore', 'list'] },
        path: { type: 'string', description: 'Backup file path (required for restore)' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    // `restore` overwrites both stores.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'bootstrap',
    title: 'Bootstrap Interview',
    description: 'Interactive bootstrap interview for building your profile. Drives a stateful 10-section interview, storing memories as you go. Supports pause/resume across sessions. action: "reset" permanently deletes the section\'s memories and requires confirm: "RESET".',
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
    description: 'Import a structured profile or freeform document as discrete memories. Supports the 10-section bootstrap format and arbitrary markdown text.',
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
    // Destructive: each chunk runs through WritePipeline.process
    // (src/tools/import.ts:191), which can DELETE or overwrite an existing
    // memory on invalidation/contradiction just like `remember`.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'revisions',
    title: 'Revisions',
    description: 'Revert a memory\'s content to a prior revision number. Re-embeds the chosen revision and overwrites current content; for T1/T2/T3 memories the overwritten content is not kept as a revision. Returns { id, revision, content }. To read a memory\'s revision history, use the read-only revisions_list tool.',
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
    // Destructive: `revert` overwrites current content via `updateMemory`,
    // which only snapshots prior content for T0 memories
    // (src/storage/index.ts:218-234,299-331); non-T0 content cannot be recovered.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'revisions_list',
    title: 'List Revisions',
    description: 'List a memory\'s revision history, newest first, with full historical content for each revision. Read-only; call before `revisions` revert to pick a revision number. Returns { id, revisions: [{ id, memory_id, revision, content, updated_at, updated_by }], truncated }, bounded by defaults.max_response_chars.',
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
        revisions: {
          type: 'array',
          items: {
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
          },
        },
        truncated: { type: 'boolean' },
      },
      required: ['id', 'revisions', 'truncated'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'review',
    title: 'Review Queue',
    description: 'Disposition T1 review-queue memories and restore archived records. action: "keep" confirms a memory and re-extends its review date/expiry; "archive" removes a memory from active storage, keeping only its summary, tags, and tier in the archive; "restore" creates a new active stub from an archived summary (original full content is not recovered). To list memories due for review, use the read-only review_list tool.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        action: { type: 'string', enum: ['keep', 'archive', 'restore'], description: 'The action to perform' },
        id: { type: 'string', format: 'uuid', description: 'Memory ID (for restore, the original memory ID looked up in the archive)' },
      },
      required: ['action'],
      additionalProperties: false,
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
    description: 'List T1 memories due for review in a namespace (default: global), oldest first, with an optional look-ahead window in days (default 0 = due now) and cursor pagination. Read-only; use to find memories to keep or archive with the review tool. Returns { items: [{ id, namespace, collection, summary, tags, retention_tier, review_due, expires_at }], cursor }.',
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
              retention_tier: { type: 'string', enum: ['T0', 'T1', 'T2', 'T3'] },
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
    description: 'Record whether a previously recalled/searched memory was useful. Purely additive — has no effect on ranking, lifecycle, or future recall results in this version.',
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
    // Records an event; does not mutate the referenced memory itself.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'relate',
    title: 'Relate',
    description: 'Connect memories with typed, directed edges (refines, contradicts, derived_from, about_same_entity, follows). action: "add" creates an edge (idempotent: re-adding returns the existing edge); "remove" deletes a specific edge, which can be re-added. Returns the edge record on add, or { removed, from_id, to_id, relation } on remove. To list a memory\'s links, use the read-only relate_list tool.',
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
    // `add` is idempotent (re-adding returns the existing edge); `remove` is
    // a targeted, reversible-by-re-adding edge deletion, not a memory delete.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'relate_list',
    title: 'List Memory Links',
    description: 'List the typed edges connected to a memory, in both directions by default, optionally filtered by relation or direction (from, to, both). Read-only; works for active and archived memories. Returns { id, links: [{ id, from_id, to_id, relation, direction, created_at, created_by }] }.',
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
        links: {
          type: 'array',
          items: {
            type: 'object' as const,
            properties: {
              id: { type: 'number' },
              from_id: { type: 'string' },
              to_id: { type: 'string' },
              relation: { type: 'string', enum: ['refines', 'contradicts', 'derived_from', 'about_same_entity', 'follows'] },
              direction: { type: 'string', enum: ['outgoing', 'incoming'] },
              created_at: { type: 'string' },
              created_by: { type: ['string', 'null'] },
            },
            required: ['id', 'from_id', 'to_id', 'relation', 'direction', 'created_at', 'created_by'],
          },
        },
      },
      required: ['id', 'links'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'repair',
    title: 'Repair',
    description: 'Repair local state from external sources. mode: "from-qdrant" (default) recovers memories from Qdrant that are missing in SQLite. mode: "re-embed" migrates memories whose embedding stamp differs from the active embedding model/provider (run after changing embedding.provider or embedding.model).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        mode: { type: 'string', enum: ['from-qdrant', 're-embed'], description: 'Repair mode. "from-qdrant" recovers missing SQLite rows from Qdrant payloads; "re-embed" migrates vectors stamped with a stale embedding identity to the active one.', default: 'from-qdrant' },
        dry_run: { type: 'boolean', description: 'If true, only report what would change without making changes', default: false },
        device_id: { type: 'string', description: '(from-qdrant only) Filter recovery to only points matching this device_id. Mutually exclusive with all_devices.', pattern: '^[a-zA-Z0-9._-]{1,64}$' },
        all_devices: { type: 'boolean', description: '(from-qdrant only) Explicitly recover points from all devices. Mutually exclusive with device_id. This is also the default behavior when neither field is provided.', default: false },
        include_legacy: { type: 'boolean', description: '(re-embed only) Also re-embed legacy rows with no embedding stamp at all, not just rows stamped with a different model.', default: false },
        batch_size: { type: 'number', description: '(re-embed only) Memories re-embedded per batch.', minimum: 1, maximum: 500, default: 50 },
      },
      additionalProperties: false,
    },
    // Reconstructive; safe to repeat (re-scans and only recovers what's missing).
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'consolidate',
    title: 'Consolidate Duplicates',
    description: 'Discover and merge near-duplicate existing memories. action: "list" scans a namespace/collection for clusters of near-duplicate memories (bounded, paginated, no full pairwise scan) and returns each with a suggested merge target (a hint only). action: "merge" merges explicitly named source memories into an explicitly named target: unions tags, raises importance to the cluster max, and archives each source, keeping only source summaries/tags (full source content is not recoverable). Always requires an explicit target_id/source_ids — there is no automatic or scheduled merge.',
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
        description: 'Create or list memory backups. Restoring a backup is an operator action available only from the command line (bhgbrain backup restore).',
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
