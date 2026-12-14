/**
 * Server-level usage instructions returned in the MCP `initialize` result on
 * both transports (stdio and Streamable HTTP), built once by `buildMcpServer`.
 * Clients commonly place this text in the model's context so it can choose
 * the right tool and namespace without per-client configuration.
 * See `openspec/changes/add-server-instructions-and-tool-metadata`.
 */
export const SERVER_INSTRUCTIONS = [
  'BHGBrain is long-term memory shared across sessions and clients.',
  'Before answering a question that depends on earlier sessions, stated preferences, or project decisions, call `recall` with a short natural-language query.',
  'Use `search` when you need keyword/fulltext matching, a specific search mode (semantic, fulltext, or hybrid), or archived memories (`include_archived: true`).',
  'Call `remember` for durable facts, decisions, and preferences the user would want in a later session; do not store transient chatter or secrets.',
  'A `remember` that corrects or contradicts an earlier memory can replace it.',
  '`remember`, `recall`, `search`, `collections`, `collections_list`, `review_list`, and `consolidate` use the `global` namespace unless you pass another.',
  'The `bootstrap` interview and `import` store to `profile`, so pass `namespace: "profile"` to `recall` or `search` to find what they stored.',
  '`forget`, `tag`, `revisions`, `revisions_list`, `review`, `feedback`, `relate`, and `relate_list` look up memories by `id` with no namespace argument; `category`, `category_get`, `backup`, and `repair` are not namespace-scoped.',
  'Deleting memories or collections, archiving, restoring a backup, reverting, merging, or resetting changes stored data; do those only when the user asks.',
].join(' ');

export const SERVER_INSTRUCTIONS_MAX_CHARS = 1500;
