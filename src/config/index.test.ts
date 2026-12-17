import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { loadConfig, loadFileConfig, deriveRuntimeConfig, applyEnvOverrides, resolveDeviceId, ensureDataDir, getDefaultConfigPath, getDefaultDataDir, resolveConfigPath, type BrainConfig } from './index.js';

// `node:os`.hostname and `node:fs`.writeFileSync are ESM builtin exports —
// their module namespace is non-configurable, so `vi.spyOn` cannot patch
// them directly. Partially mocking the module (falling through to the real
// implementation via `importOriginal`) gives a spy-able wrapper instead.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, hostname: vi.fn(actual.hostname) };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

describe('loadConfig Azure embedding validation', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('rejects malformed and unsatisfiable retention schedules with their exact paths', () => {
    const malformed = writeConfig({ retention: { cleanup_schedule: 'not a cron' } });
    expect(() => loadConfig(malformed)).toThrow(/"cleanup_schedule"/);

    const unsatisfiable = writeConfig({ retention: { distillation: { schedule: '0 0 31 2 *' } } });
    expect(() => loadConfig(unsatisfiable)).toThrow(/"distillation"[\s\S]*"schedule"/);
  });

  it('loads valid Azure embedding config with defaults applied', () => {
    const configPath = writeConfig({
      embedding: {
        provider: 'azure-foundry',
        model: 'text-embedding-3-small',
        dimensions: 1536,
        azure: {
          resource_name: 'test-resource',
        },
      },
    });

    const config = loadConfig(configPath);

    expect(config.embedding.provider).toBe('azure-foundry');
    expect(config.embedding.request_timeout_ms).toBe(30000);
    expect(config.embedding.max_batch_inputs).toBe(2048);
    expect(config.embedding.azure?.api_key_env).toBe('AZURE_FOUNDRY_API_KEY');
  });

  it('rejects missing Azure config when provider is azure-foundry', () => {
    const configPath = writeConfig({
      embedding: {
        provider: 'azure-foundry',
      },
    });

    try {
      loadConfig(configPath);
      throw new Error('Expected loadConfig to reject missing Azure config');
    } catch (error) {
      expect(String(error)).toContain('embedding.azure is required when embedding.provider');
    }
  });

  it('rejects invalid Azure resource names', () => {
    const configPath = writeConfig({
      embedding: {
        provider: 'azure-foundry',
        azure: {
          resource_name: 'Invalid Resource Name',
        },
      },
    });

    expect(() => loadConfig(configPath)).toThrow('resource_name must contain only lowercase letters, numbers, and hyphens');
  });

  it('rejects incompatible dimensions for text-embedding-ada-002', () => {
    const configPath = writeConfig({
      embedding: {
        provider: 'azure-foundry',
        model: 'text-embedding-ada-002',
        dimensions: 512,
        azure: {
          resource_name: 'test-resource',
        },
      },
    });

    expect(() => loadConfig(configPath)).toThrow('text-embedding-ada-002 requires dimensions = 1536');
  });

  it('rejects an unsupported/typo\'d model for azure-foundry', () => {
    const configPath = writeConfig({
      embedding: {
        provider: 'azure-foundry',
        model: 'text-embedding-4-ultra',
        azure: {
          resource_name: 'test-resource',
        },
      },
    });

    expect(() => loadConfig(configPath)).toThrow(
      "Unsupported embedding model 'text-embedding-4-ultra'. Supported models: text-embedding-ada-002, text-embedding-3-small, text-embedding-3-large",
    );
  });

  it('rejects an unsupported/typo\'d model for openai', () => {
    const configPath = writeConfig({
      embedding: {
        provider: 'openai',
        model: 'text-embbeding-3-small',
      },
    });

    expect(() => loadConfig(configPath)).toThrow("Unsupported embedding model 'text-embbeding-3-small'");
  });

  it('rejects text-embedding-3-large with dimensions above its cap for openai', () => {
    const configPath = writeConfig({
      embedding: {
        provider: 'openai',
        model: 'text-embedding-3-large',
        dimensions: 4096,
      },
    });

    expect(() => loadConfig(configPath)).toThrow('text-embedding-3-large supports at most 3072 dimensions');
  });

  it('accepts a supported model and resolves effective dimensions', () => {
    const configPath = writeConfig({
      embedding: {
        provider: 'openai',
        model: 'text-embedding-3-large',
        dimensions: 3072,
      },
    });

    const config = loadConfig(configPath);

    expect(config.embedding.model).toBe('text-embedding-3-large');
    expect(config.embedding.dimensions).toBe(3072);
  });
});

describe('llm config (unify-llm-client-boundaries)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    tempDirs.push(dir);
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(raw));
    return configPath;
  }

  it('defaults base_url and retry when omitted', () => {
    const config = loadConfig(writeConfig({}));

    expect(config.llm.base_url).toBe('https://api.openai.com/v1');
    expect(config.llm.retry).toEqual({ max_attempts: 3, backoff_ms: 200, max_backoff_ms: 2000 });
  });

  it('accepts a validated custom OpenAI-compatible base URL and retry overrides', () => {
    const config = loadConfig(writeConfig({
      llm: {
        base_url: 'https://gateway.internal.example.com/v1',
        retry: { max_attempts: 5, backoff_ms: 50, max_backoff_ms: 1000 },
      },
    }));

    expect(config.llm.base_url).toBe('https://gateway.internal.example.com/v1');
    expect(config.llm.retry).toEqual({ max_attempts: 5, backoff_ms: 50, max_backoff_ms: 1000 });
  });

  it('rejects a malformed base_url', () => {
    expect(() => loadConfig(writeConfig({ llm: { base_url: 'not-a-url' } }))).toThrow();
  });

  it('rejects a retry.max_attempts above the documented cap', () => {
    expect(() => loadConfig(writeConfig({ llm: { retry: { max_attempts: 6 } } }))).toThrow();
  });
});

describe('entra config (add-entra-auth-for-foundry)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    tempDirs.push(dir);
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(raw));
    return configPath;
  }

  it('defaults llm.auth and embedding.azure.auth to api-key and leaves existing installs unchanged', () => {
    const config = loadConfig(writeConfig({
      embedding: {
        provider: 'azure-foundry',
        azure: { resource_name: 'test-resource' },
      },
    }));

    expect(config.llm.auth).toBe('api-key');
    expect(config.embedding.azure?.auth).toBe('api-key');
    expect(config.embedding.azure?.api_key_env).toBe('AZURE_FOUNDRY_API_KEY');
  });

  it('defaults the entra section to the spike-confirmed scope and a system-assigned identity', () => {
    const config = loadConfig(writeConfig({}));

    expect(config.entra).toEqual({
      scope: 'https://cognitiveservices.azure.com/.default',
      client_id: null,
    });
  });

  it('accepts entra auth modes with explicit scope and user-assigned client ID', () => {
    const config = loadConfig(writeConfig({
      llm: {
        auth: 'entra',
        base_url: 'https://test-resource.openai.azure.com/openai/v1',
      },
      embedding: {
        provider: 'azure-foundry',
        azure: {
          resource_name: 'test-resource',
          auth: 'entra',
        },
      },
      entra: {
        scope: 'https://cognitiveservices.azure.com/.default',
        client_id: '11111111-2222-3333-4444-555555555555',
      },
    }));

    expect(config.llm.auth).toBe('entra');
    expect(config.embedding.azure?.auth).toBe('entra');
    expect(config.entra.client_id).toBe('11111111-2222-3333-4444-555555555555');
  });

  it('rejects unknown auth mode values for llm.auth and embedding.azure.auth', () => {
    expect(() => loadConfig(writeConfig({ llm: { auth: 'oidc' } }))).toThrow(/llm/);
    expect(() => loadConfig(writeConfig({
      embedding: { provider: 'azure-foundry', azure: { resource_name: 'test-resource', auth: 'token' } },
    }))).toThrow(/embedding/);
  });

  it('rejects an empty entra scope', () => {
    expect(() => loadConfig(writeConfig({ entra: { scope: '' } }))).toThrow();
  });
});

describe('retention.distillation.llm_timeout_ms config', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    tempDirs.push(dir);
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(raw));
    return configPath;
  }

  it('defaults to 10000ms when omitted', () => {
    const config = loadConfig(writeConfig({}));
    expect(config.retention.distillation.llm_timeout_ms).toBe(10_000);
  });

  it('accepts an explicit override', () => {
    const config = loadConfig(writeConfig({ retention: { distillation: { llm_timeout_ms: 20_000 } } }));
    expect(config.retention.distillation.llm_timeout_ms).toBe(20_000);
  });

  it('rejects a non-positive value', () => {
    expect(() => loadConfig(writeConfig({ retention: { distillation: { llm_timeout_ms: 0 } } }))).toThrow();
  });
});

describe('pipeline.contradiction_detection config', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults to disabled with a 5000ms timeout when omitted', () => {
    const configPath = writeConfig({});

    const config = loadConfig(configPath);

    expect(config.pipeline.contradiction_detection.enabled).toBe(false);
    expect(config.pipeline.contradiction_detection.timeout_ms).toBe(5000);
  });

  it('accepts enabled: true with a missing/invalid extraction_model_env — reachability is a runtime concern, not a config-shape one', () => {
    const configPath = writeConfig({
      pipeline: {
        contradiction_detection: { enabled: true },
        extraction_model_env: '',
      },
    });

    const config = loadConfig(configPath);

    expect(config.pipeline.contradiction_detection.enabled).toBe(true);
    expect(config.pipeline.extraction_model_env).toBe('');
  });

  it('honors an explicit timeout_ms override', () => {
    const configPath = writeConfig({
      pipeline: {
        contradiction_detection: { enabled: true, timeout_ms: 2500 },
      },
    });

    const config = loadConfig(configPath);

    expect(config.pipeline.contradiction_detection.timeout_ms).toBe(2500);
  });
});

// add-memory-provenance-metadata, task 8.2
describe('pipeline.default_confidence config', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults to cli: 1.0, api: 1.0, agent: 0.7, import: 0.5 when omitted', () => {
    const configPath = writeConfig({});

    const config = loadConfig(configPath);

    expect(config.pipeline.default_confidence).toEqual({
      cli: 1.0, api: 1.0, agent: 0.7, import: 0.5,
    });
  });

  it('honors explicit per-source overrides', () => {
    const configPath = writeConfig({
      pipeline: {
        default_confidence: { agent: 0.3 },
      },
    });

    const config = loadConfig(configPath);

    expect(config.pipeline.default_confidence.agent).toBe(0.3);
    // Unspecified sources keep their own defaults.
    expect(config.pipeline.default_confidence.cli).toBe(1.0);
  });

  it('rejects out-of-[0,1] bounds per source', () => {
    const configPath = writeConfig({
      pipeline: {
        default_confidence: { agent: 1.5 },
      },
    });

    expect(() => loadConfig(configPath)).toThrow();
  });
});

describe('search.rerank config (add-opt-in-rerank-stage)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults to disabled with the documented defaults when omitted', () => {
    const configPath = writeConfig({});

    const config = loadConfig(configPath);

    expect(config.search.rerank).toEqual({
      enabled: false,
      provider: 'openai',
      candidate_pool: 20,
      model: 'gpt-4o-mini',
      model_env: 'BHGBRAIN_RERANK_API_KEY',
      timeout_ms: 3000,
    });
  });

  it('honors explicit overrides', () => {
    const configPath = writeConfig({
      search: {
        rerank: {
          enabled: true,
          candidate_pool: 10,
          model: 'gpt-4o',
          model_env: 'MY_RERANK_KEY',
          timeout_ms: 1500,
        },
      },
    });

    const config = loadConfig(configPath);

    expect(config.search.rerank).toEqual({
      enabled: true,
      provider: 'openai',
      candidate_pool: 10,
      model: 'gpt-4o',
      model_env: 'MY_RERANK_KEY',
      timeout_ms: 1500,
    });
  });

  it('rejects candidate_pool: 0 (below the minimum)', () => {
    const configPath = writeConfig({ search: { rerank: { candidate_pool: 0 } } });
    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects candidate_pool: 51 (above the maximum)', () => {
    const configPath = writeConfig({ search: { rerank: { candidate_pool: 51 } } });
    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects an unsupported provider value', () => {
    const configPath = writeConfig({ search: { rerank: { provider: 'anthropic' } } });
    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects a non-positive timeout_ms', () => {
    const configPath = writeConfig({ search: { rerank: { timeout_ms: 0 } } });
    expect(() => loadConfig(configPath)).toThrow();
  });
});

describe('consolidation config (add-duplicate-cluster-consolidation)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults to enabled with threshold 0.9, neighbor_top_k 20, max_scan_per_call 500 when omitted', () => {
    const configPath = writeConfig({});

    const config = loadConfig(configPath);

    expect(config.consolidation.enabled).toBe(true);
    expect(config.consolidation.similarity_threshold).toBe(0.9);
    expect(config.consolidation.neighbor_top_k).toBe(20);
    expect(config.consolidation.max_scan_per_call).toBe(500);
    // bound-corpus-scale-workflows task 2.5
    expect(config.consolidation.neighbor_discovery_concurrency).toBe(8);
    expect(config.consolidation.neighbor_discovery_deadline_ms).toBe(10_000);
  });

  it('honors explicit overrides', () => {
    const configPath = writeConfig({
      consolidation: {
        enabled: false, similarity_threshold: 0.85, neighbor_top_k: 10, max_scan_per_call: 100,
        neighbor_discovery_concurrency: 3, neighbor_discovery_deadline_ms: 5000,
      },
    });

    const config = loadConfig(configPath);

    expect(config.consolidation.enabled).toBe(false);
    expect(config.consolidation.similarity_threshold).toBe(0.85);
    expect(config.consolidation.neighbor_top_k).toBe(10);
    expect(config.consolidation.max_scan_per_call).toBe(100);
    expect(config.consolidation.neighbor_discovery_concurrency).toBe(3);
    expect(config.consolidation.neighbor_discovery_deadline_ms).toBe(5000);
  });

  it('rejects a similarity_threshold outside [0,1]', () => {
    const configPath = writeConfig({ consolidation: { similarity_threshold: 1.5 } });
    expect(() => loadConfig(configPath)).toThrow();
  });
});

describe('pipeline extraction config (add-multi-candidate-extraction)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults extraction_enabled to false and the three bounded-cost fields to their documented defaults', () => {
    const configPath = writeConfig({});

    const config = loadConfig(configPath);

    expect(config.pipeline.extraction_enabled).toBe(false);
    expect(config.pipeline.extraction_min_chars).toBe(120);
    expect(config.pipeline.extraction_max_candidates).toBe(6);
    expect(config.pipeline.extraction_timeout_ms).toBe(4000);
  });

  it('accepts explicit overrides for the three bounded-cost fields', () => {
    const configPath = writeConfig({
      pipeline: {
        extraction_enabled: true,
        extraction_min_chars: 50,
        extraction_max_candidates: 3,
        extraction_timeout_ms: 8000,
      },
    });

    const config = loadConfig(configPath);

    expect(config.pipeline.extraction_enabled).toBe(true);
    expect(config.pipeline.extraction_min_chars).toBe(50);
    expect(config.pipeline.extraction_max_candidates).toBe(3);
    expect(config.pipeline.extraction_timeout_ms).toBe(8000);
  });

  it('rejects a non-positive extraction_max_candidates', () => {
    const configPath = writeConfig({
      pipeline: { extraction_max_candidates: 0 },
    });

    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects a negative extraction_min_chars', () => {
    const configPath = writeConfig({
      pipeline: { extraction_min_chars: -1 },
    });

    expect(() => loadConfig(configPath)).toThrow();
  });
});

describe('pipeline.long_content_threshold_chars config (add-long-content-chunking)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults to 8000 when omitted from config.json', () => {
    const configPath = writeConfig({});

    const config = loadConfig(configPath);

    expect(config.pipeline.long_content_threshold_chars).toBe(8000);
  });

  it('accepts an explicit override', () => {
    const configPath = writeConfig({
      pipeline: { long_content_threshold_chars: 20000 },
    });

    const config = loadConfig(configPath);

    expect(config.pipeline.long_content_threshold_chars).toBe(20000);
  });

  it('rejects zero', () => {
    const configPath = writeConfig({
      pipeline: { long_content_threshold_chars: 0 },
    });

    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects a negative value', () => {
    const configPath = writeConfig({
      pipeline: { long_content_threshold_chars: -1 },
    });

    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects a non-integer value', () => {
    const configPath = writeConfig({
      pipeline: { long_content_threshold_chars: 100.5 },
    });

    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects a value above 100000', () => {
    const configPath = writeConfig({
      pipeline: { long_content_threshold_chars: 100001 },
    });

    expect(() => loadConfig(configPath)).toThrow();
  });
});

describe('strict schema validation (align-runtime-entrypoint-contracts task 1.1)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('rejects an unknown top-level key, reporting the config file path and the field path', () => {
    const configPath = writeConfig({ totally_made_up_field: true });

    try {
      loadConfig(configPath);
      expect.unreachable('loadConfig should have thrown');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain(configPath);
      expect(message).toContain('totally_made_up_field');
    }
  });

  it('rejects an unknown nested key inside a nested schema (not just the root)', () => {
    const configPath = writeConfig({ embedding: { made_up_nested_field: 1 } });

    try {
      loadConfig(configPath);
      expect.unreachable('loadConfig should have thrown');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain(configPath);
      expect(message).toContain('made_up_nested_field');
    }
  });

  it('rejects an unknown key nested two levels deep (e.g. transport.http)', () => {
    const configPath = writeConfig({ transport: { http: { made_up: 1 } } });

    expect(() => loadConfig(configPath)).toThrow(/made_up/);
  });

  it('rejects a non-boolean value for a boolean field', () => {
    const configPath = writeConfig({ transport: { http: { enabled: 'yes' } } });

    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects a non-numeric value for a port field', () => {
    const configPath = writeConfig({ transport: { http: { port: 'not-a-port' } } });

    expect(() => loadConfig(configPath)).toThrow();
  });

  it('rejects a malformed llm.base_url with the config file path attached', () => {
    const configPath = writeConfig({ llm: { base_url: 'not a url' } });

    expect(() => loadConfig(configPath)).toThrow(new RegExp(configPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

describe('separating raw file config from the runtime environment overlay (align-runtime-entrypoint-contracts task 1.2)', () => {
  const tempDirs: string[] = [];
  const ENV_TO_CLEAR = ['BHGBRAIN_REQUIRE_LOOPBACK', 'BHGBRAIN_QDRANT_URL', 'BHGBRAIN_ALLOW_UNAUTHENTICATED', 'BHGBRAIN_DATA_DIR'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_TO_CLEAR) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_TO_CLEAR) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDataDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-overlay-'));
    tempDirs.push(dir);
    return dir;
  }

  it('deriveRuntimeConfig applies env overrides without mutating the file config it was given', () => {
    const fileConfig = loadFileConfig(join(tempDataDir(), 'config.json'));
    const originalRequireLoopback = fileConfig.security.require_loopback_http;
    process.env.BHGBRAIN_REQUIRE_LOOPBACK = 'false';

    const runtimeConfig = deriveRuntimeConfig(fileConfig);

    expect(runtimeConfig.security.require_loopback_http).toBe(false);
    expect(fileConfig.security.require_loopback_http).toBe(originalRequireLoopback);
  });

  it('never persists a temporary security override or a credential-bearing Qdrant URL to config.json', () => {
    const dir = tempDataDir();
    const configPath = join(dir, 'config.json');
    process.env.BHGBRAIN_REQUIRE_LOOPBACK = 'false';
    process.env.BHGBRAIN_QDRANT_URL = 'https://user:s3cr3t@qdrant.example.com';

    // Mirrors the real startup sequence in src/index.ts / src/cli/index.ts:
    // resolve+persist the raw file config, then derive the runtime overlay.
    const fileConfig = loadFileConfig(configPath);
    fileConfig.data_dir = dir;
    ensureDataDir(fileConfig, configPath);
    const runtimeConfig = deriveRuntimeConfig(fileConfig, configPath);

    // The runtime config a running process actually uses reflects the overrides.
    expect(runtimeConfig.security.require_loopback_http).toBe(false);
    expect(runtimeConfig.qdrant.external_url).toBe('https://user:s3cr3t@qdrant.example.com');

    // What actually landed on disk must NOT contain either override.
    const written = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(written.security?.require_loopback_http ?? true).toBe(true);
    expect(written.qdrant?.external_url ?? null).toBeNull();
  });

  it('a later start without the env override returns to the persisted file value', () => {
    const dir = tempDataDir();
    const configPath = join(dir, 'config.json');

    // First start: no override, establishes a persisted config.json.
    const firstFileConfig = loadFileConfig(configPath);
    firstFileConfig.data_dir = dir;
    ensureDataDir(firstFileConfig, configPath);

    // Second start: a temporary override is set for this run only.
    process.env.BHGBRAIN_REQUIRE_LOOPBACK = 'false';
    const secondFileConfig = loadFileConfig(configPath);
    secondFileConfig.data_dir = dir;
    ensureDataDir(secondFileConfig, configPath);
    const secondRuntime = deriveRuntimeConfig(secondFileConfig, configPath);
    expect(secondRuntime.security.require_loopback_http).toBe(false);
    delete process.env.BHGBRAIN_REQUIRE_LOOPBACK;

    // Third start: no override — must return to the file/default value, not
    // whatever the second start's runtime overlay happened to compute.
    const thirdFileConfig = loadFileConfig(configPath);
    thirdFileConfig.data_dir = dir;
    ensureDataDir(thirdFileConfig, configPath);
    const thirdRuntime = deriveRuntimeConfig(thirdFileConfig, configPath);
    expect(thirdRuntime.security.require_loopback_http).toBe(true);
  });

  it('ensureDataDir creates and persists BHGBRAIN_DATA_DIR/config.json when no --config is given', () => {
    const overriddenDir = tempDataDir();
    process.env.BHGBRAIN_DATA_DIR = overriddenDir;

    // Mirrors container startup (src/index.ts / src/cli/index.ts) with no
    // --config flag: the file read and the file written are the same one.
    const fileConfig = loadFileConfig();
    ensureDataDir(fileConfig);
    const runtimeConfig = deriveRuntimeConfig(fileConfig);

    expect(runtimeConfig.data_dir).toBe(overriddenDir);
    expect(existsSync(join(overriddenDir, 'config.json'))).toBe(true);
    expect(existsSync(join(overriddenDir, 'backups'))).toBe(true);
  });

  it('ensureDataDir never writes BHGBRAIN_DATA_DIR/config.json when an explicit --config path was read', () => {
    const dataDir = tempDataDir();
    const configDir = tempDataDir();
    const configPath = join(configDir, 'config.json');
    process.env.BHGBRAIN_DATA_DIR = dataDir;

    const fileConfig = loadFileConfig(configPath);
    ensureDataDir(fileConfig, configPath);

    expect(existsSync(join(dataDir, 'config.json'))).toBe(false);
    expect(existsSync(join(dataDir, 'backups'))).toBe(true);
  });
});

const ENV_KEYS = [
  'BHGBRAIN_DATA_DIR',
  'BHGBRAIN_HTTP_HOST',
  'BHGBRAIN_HTTP_PORT',
  'BHGBRAIN_QDRANT_MODE',
  'BHGBRAIN_QDRANT_URL',
  'BHGBRAIN_REQUIRE_LOOPBACK',
  'BHGBRAIN_ALLOW_UNAUTHENTICATED',
  'BHGBRAIN_LOG_LEVEL',
] as const;

describe('env-var config overlay', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it('overrides data_dir from BHGBRAIN_DATA_DIR', () => {
    process.env.BHGBRAIN_DATA_DIR = '/data';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.data_dir).toBe('/data');
  });

  it('overrides http host from BHGBRAIN_HTTP_HOST', () => {
    process.env.BHGBRAIN_HTTP_HOST = '0.0.0.0';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.transport.http.host).toBe('0.0.0.0');
  });

  it('overrides http port from BHGBRAIN_HTTP_PORT', () => {
    process.env.BHGBRAIN_HTTP_PORT = '8080';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.transport.http.port).toBe(8080);
  });

  it('ignores invalid BHGBRAIN_HTTP_PORT', () => {
    process.env.BHGBRAIN_HTTP_PORT = 'not-a-number';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.transport.http.port).toBe(3721);
  });

  it('overrides qdrant mode from BHGBRAIN_QDRANT_MODE', () => {
    process.env.BHGBRAIN_QDRANT_MODE = 'external';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.qdrant.mode).toBe('external');
  });

  it('ignores invalid BHGBRAIN_QDRANT_MODE', () => {
    process.env.BHGBRAIN_QDRANT_MODE = 'invalid';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.qdrant.mode).toBe('embedded');
  });

  it('overrides qdrant url from BHGBRAIN_QDRANT_URL', () => {
    process.env.BHGBRAIN_QDRANT_URL = 'http://qdrant:6333';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.qdrant.external_url).toBe('http://qdrant:6333');
  });

  it('overrides require_loopback_http from BHGBRAIN_REQUIRE_LOOPBACK', () => {
    process.env.BHGBRAIN_REQUIRE_LOOPBACK = 'false';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.security.require_loopback_http).toBe(false);
  });

  it('overrides allow_unauthenticated_http from BHGBRAIN_ALLOW_UNAUTHENTICATED', () => {
    process.env.BHGBRAIN_ALLOW_UNAUTHENTICATED = 'true';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.security.allow_unauthenticated_http).toBe(true);
  });

  it('overrides log_level from BHGBRAIN_LOG_LEVEL', () => {
    process.env.BHGBRAIN_LOG_LEVEL = 'debug';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.observability.log_level).toBe('debug');
  });

  it('ignores invalid BHGBRAIN_LOG_LEVEL', () => {
    process.env.BHGBRAIN_LOG_LEVEL = 'trace';
    const config = loadConfig('/nonexistent/config.json');
    expect(config.observability.log_level).toBe('info');
  });

  it('applies multiple env overrides simultaneously', () => {
    process.env.BHGBRAIN_DATA_DIR = '/data';
    process.env.BHGBRAIN_HTTP_HOST = '0.0.0.0';
    process.env.BHGBRAIN_HTTP_PORT = '9000';
    process.env.BHGBRAIN_QDRANT_MODE = 'external';
    process.env.BHGBRAIN_QDRANT_URL = 'http://qdrant:6333';
    process.env.BHGBRAIN_REQUIRE_LOOPBACK = 'false';
    process.env.BHGBRAIN_LOG_LEVEL = 'warn';

    const config = loadConfig('/nonexistent/config.json');

    expect(config.data_dir).toBe('/data');
    expect(config.transport.http.host).toBe('0.0.0.0');
    expect(config.transport.http.port).toBe(9000);
    expect(config.qdrant.mode).toBe('external');
    expect(config.qdrant.external_url).toBe('http://qdrant:6333');
    expect(config.security.require_loopback_http).toBe(false);
    expect(config.observability.log_level).toBe('warn');
  });

  it('does not override when env vars are not set', () => {
    const config = loadConfig('/nonexistent/config.json');
    expect(config.transport.http.host).toBe('127.0.0.1');
    expect(config.transport.http.port).toBe(3721);
    expect(config.qdrant.mode).toBe('embedded');
    expect(config.security.require_loopback_http).toBe(true);
    expect(config.observability.log_level).toBe('info');
  });
});

// harden-http-server-lifecycle tasks 1.1/1.2, 6.5 (Zod half).
describe('transport.http socket timeout config', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults to proxy-safe timeouts (65s / 66s / 300s) when unset', () => {
    const config = loadConfig('/nonexistent/config.json');
    expect(config.transport.http.keep_alive_timeout_ms).toBe(65000);
    expect(config.transport.http.headers_timeout_ms).toBe(66000);
    expect(config.transport.http.request_timeout_ms).toBe(300000);
  });

  it('accepts custom timeouts that satisfy headers_timeout_ms > keep_alive_timeout_ms', () => {
    const configPath = writeConfig({
      transport: {
        http: {
          keep_alive_timeout_ms: 10000,
          headers_timeout_ms: 11000,
          request_timeout_ms: 60000,
        },
      },
    });

    const config = loadConfig(configPath);
    expect(config.transport.http.keep_alive_timeout_ms).toBe(10000);
    expect(config.transport.http.headers_timeout_ms).toBe(11000);
    expect(config.transport.http.request_timeout_ms).toBe(60000);
  });

  it('rejects headers_timeout_ms equal to keep_alive_timeout_ms', () => {
    const configPath = writeConfig({
      transport: { http: { keep_alive_timeout_ms: 5000, headers_timeout_ms: 5000 } },
    });

    expect(() => loadConfig(configPath)).toThrow(/headers_timeout_ms.*must be greater than.*keep_alive_timeout_ms/);
  });

  it('rejects headers_timeout_ms less than keep_alive_timeout_ms', () => {
    const configPath = writeConfig({
      transport: { http: { keep_alive_timeout_ms: 5000, headers_timeout_ms: 4000 } },
    });

    expect(() => loadConfig(configPath)).toThrow(/headers_timeout_ms.*must be greater than.*keep_alive_timeout_ms/);
  });
});

// bound-qdrant-http-runtime task 2.3: security.trust_proxy narrowing.
describe('security.trust_proxy config (bound-qdrant-http-runtime)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults to false', () => {
    const config = loadConfig('/nonexistent/config.json');
    expect(config.security.trust_proxy).toBe(false);
  });

  it('accepts a positive hop count', () => {
    const configPath = writeConfig({ security: { trust_proxy: 1 } });
    const config = loadConfig(configPath);
    expect(config.security.trust_proxy).toBe(1);
  });

  it('accepts an array of trusted subnets/IPs', () => {
    const configPath = writeConfig({ security: { trust_proxy: ['10.0.0.0/8', '192.168.0.1'] } });
    const config = loadConfig(configPath);
    expect(config.security.trust_proxy).toEqual(['10.0.0.0/8', '192.168.0.1']);
  });

  it('rejects the legacy boolean true with migration guidance', () => {
    const configPath = writeConfig({ security: { trust_proxy: true } });
    expect(() => loadConfig(configPath)).toThrow(/trust_proxy.*no longer supported/);
  });

  it('rejects a zero or negative hop count', () => {
    const configPath = writeConfig({ security: { trust_proxy: 0 } });
    expect(() => loadConfig(configPath)).toThrow();
  });
});

// bound-qdrant-http-runtime task 1.1/1.4: qdrant timeout and fan-out config.
describe('qdrant timeout and fanout config (bound-qdrant-http-runtime)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults operation_timeout_ms/health_timeout_ms/fanout when unset', () => {
    const config = loadConfig('/nonexistent/config.json');
    expect(config.qdrant.operation_timeout_ms).toBe(10_000);
    expect(config.qdrant.health_timeout_ms).toBe(3_000);
    expect(config.qdrant.fanout).toEqual({ max_collections: 25, concurrency: 5, per_target_limit: 50 });
  });

  it('rejects health_timeout_ms greater than operation_timeout_ms', () => {
    const configPath = writeConfig({
      qdrant: { operation_timeout_ms: 1000, health_timeout_ms: 2000 },
    });
    expect(() => loadConfig(configPath)).toThrow(/health_timeout_ms.*should not exceed.*operation_timeout_ms/);
  });

  it('accepts health_timeout_ms equal to operation_timeout_ms', () => {
    const configPath = writeConfig({
      qdrant: { operation_timeout_ms: 1000, health_timeout_ms: 1000 },
    });
    const config = loadConfig(configPath);
    expect(config.qdrant.health_timeout_ms).toBe(1000);
  });
});

// remove-mcp-http-sessions (BIG-1268): transport.http.mcp_session left the
// schema with the HTTP MCP session machinery. A persisted block must not stop
// an installed file from loading (the server once wrote it at the defaults),
// and an operator who tuned a value gets exactly one config_deprecated log.
describe('transport.http.mcp_session deprecation (remove-mcp-http-sessions)', () => {
  const tempDirs: string[] = [];
  let warnSpy: ReturnType<typeof vi.spyOn> | undefined;

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
    warnSpy?.mockRestore();
    warnSpy = undefined;
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  function loggedDeprecationEvents(): Array<Record<string, unknown>> {
    return warnSpy!.mock.calls
      .map((call: unknown[]) => {
        try {
          return JSON.parse(call[0] as string) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((payload: Record<string, unknown> | null): payload is Record<string, unknown> =>
        typeof payload === 'object' && payload !== null && payload.event === 'config_deprecated');
  }

  it('loads a file holding the former defaults, logging nothing', () => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const configPath = writeConfig({
      transport: {
        http: {
          mcp_session: { idle_timeout_ms: 1_800_000, max_sessions: 1000, sweep_interval_ms: 60_000 },
        },
      },
    });

    const config = loadConfig(configPath);

    expect(config.transport.http.port).toBe(3721);
    expect(loggedDeprecationEvents()).toHaveLength(0);
  });

  it('loads a file with a tuned value and logs config_deprecated once', () => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const configPath = writeConfig({
      transport: {
        http: {
          mcp_session: { idle_timeout_ms: 60_000, max_sessions: 1000, sweep_interval_ms: 60_000 },
        },
      },
    });

    const config = loadConfig(configPath);

    expect(config.transport.http.port).toBe(3721);
    const events = loggedDeprecationEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: 'config_deprecated',
      key: 'transport.http.mcp_session',
      keys: ['idle_timeout_ms'],
    });
  });

  it('loads a file without the block and logs nothing', () => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const configPath = writeConfig({ transport: { http: { port: 4000 } } });

    const config = loadConfig(configPath);

    expect(config.transport.http.port).toBe(4000);
    expect(loggedDeprecationEvents()).toHaveLength(0);
  });

  // 3.2: the first-boot write serializes the parsed config, which no longer
  // contains the block — a file this version writes can never reintroduce it.
  it('writes no mcp_session block into a first-boot config.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-firstboot-'));
    tempDirs.push(dir);
    const configPath = join(dir, 'config.json');

    const fileConfig = loadFileConfig(configPath);
    fileConfig.data_dir = dir;
    ensureDataDir(fileConfig, configPath);

    const written = JSON.parse(readFileSync(configPath, 'utf-8')) as { transport?: { http?: Record<string, unknown> } };
    expect(written.transport?.http).toBeDefined();
    expect(written.transport!.http!).not.toHaveProperty('mcp_session');
  });
});

// bound-qdrant-http-runtime task 2.4: security.rate_limit_max_buckets config.
describe('security.rate_limit_max_buckets config (bound-qdrant-http-runtime)', () => {
  it('defaults to 10,000', () => {
    const config = loadConfig('/nonexistent/config.json');
    expect(config.security.rate_limit_max_buckets).toBe(10_000);
  });
});

// validate-http-origin-and-host (BIG-1262) task 1.1: security.allowed_origins
// and security.allowed_hosts config.
describe('security.allowed_origins and security.allowed_hosts config (validate-http-origin-and-host)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults both lists to empty when a config file omits them', () => {
    const configPath = writeConfig({ security: { rate_limit_rpm: 50 } });
    const config = loadConfig(configPath);
    expect(config.security.allowed_origins).toEqual([]);
    expect(config.security.allowed_hosts).toEqual([]);
  });

  it('loads configured origin and host lists', () => {
    const configPath = writeConfig({
      security: {
        allowed_origins: ['https://tools.example', 'http://localhost:5173'],
        allowed_hosts: ['brain.local', 'bhgbrain'],
      },
    });
    const config = loadConfig(configPath);
    expect(config.security.allowed_origins).toEqual(['https://tools.example', 'http://localhost:5173']);
    expect(config.security.allowed_hosts).toEqual(['brain.local', 'bhgbrain']);
  });

  it('rejects non-array values for either list', () => {
    const badOrigins = writeConfig({ security: { allowed_origins: 'https://tools.example' } });
    expect(() => loadConfig(badOrigins)).toThrow(/allowed_origins/);

    const badHosts = writeConfig({ security: { allowed_hosts: 'brain.local' } });
    expect(() => loadConfig(badHosts)).toThrow(/allowed_hosts/);

    const nonStringEntry = writeConfig({ security: { allowed_hosts: [3721] } });
    expect(() => loadConfig(nonStringEntry)).toThrow(/allowed_hosts/);
  });
});

function makeConfig(deviceId?: string): BrainConfig {
  return {
    device: { id: deviceId },
  } as unknown as BrainConfig;
}

describe('resolveDeviceId priority chain', () => {
  const savedEnv = process.env.BHGBRAIN_DEVICE_ID;

  beforeEach(() => {
    delete process.env.BHGBRAIN_DEVICE_ID;
    vi.mocked(hostname).mockReturnValue('My Host Box');
  });

  afterEach(() => {
    if (savedEnv === undefined) {
      delete process.env.BHGBRAIN_DEVICE_ID;
    } else {
      process.env.BHGBRAIN_DEVICE_ID = savedEnv;
    }
    vi.mocked(hostname).mockReset();
  });

  it('uses the persisted config.device.id when set and no env override is present', () => {
    const config = makeConfig('explicit-device');
    expect(resolveDeviceId(config)).toBe('explicit-device');
    expect(config.device.id).toBe('explicit-device');
  });

  it('falls back to a sanitized os.hostname() when neither config nor env provide an id', () => {
    const config = makeConfig(undefined);
    expect(resolveDeviceId(config)).toBe('my-host-box');
    expect(config.device.id).toBe('my-host-box');
  });

  it('BHGBRAIN_DEVICE_ID overrides a persisted config.device.id (env wins)', () => {
    process.env.BHGBRAIN_DEVICE_ID = 'env-device';
    const config = makeConfig('previously-persisted');
    expect(resolveDeviceId(config)).toBe('env-device');
    expect(config.device.id).toBe('env-device');
  });

  it('BHGBRAIN_DEVICE_ID is used even with no persisted config.device.id', () => {
    process.env.BHGBRAIN_DEVICE_ID = 'env-device-2';
    const config = makeConfig(undefined);
    expect(resolveDeviceId(config)).toBe('env-device-2');
  });

  it('ignores an env value that fails the device_id pattern, falling back to persisted config', () => {
    process.env.BHGBRAIN_DEVICE_ID = 'not a valid id!!';
    const config = makeConfig('persisted-device');
    expect(resolveDeviceId(config)).toBe('persisted-device');
  });

  it('sanitizes a hostname whose 65th character would land on a hyphen, without leaving a trailing hyphen', () => {
    // 63 'a's followed by a run of separators that collapse to a single '-'
    // right at the truncation boundary: naive strip-then-slice would already
    // have removed a *terminal* hyphen before slicing, but a slice that lands
    // exactly on a hyphen must still be cleaned up afterward.
    const raw = 'a'.repeat(63) + '-' + 'b'.repeat(10);
    vi.mocked(hostname).mockReturnValue(raw);
    const config = makeConfig(undefined);
    const id = resolveDeviceId(config);
    expect(id.length).toBeLessThanOrEqual(64);
    expect(id.endsWith('-')).toBe(false);
    expect(id.startsWith('-')).toBe(false);
  });

  it('falls back to "unknown" when the hostname sanitizes to an empty string', () => {
    vi.mocked(hostname).mockReturnValue('!!!!!');
    const config = makeConfig(undefined);
    expect(resolveDeviceId(config)).toBe('unknown');
  });
});

describe('ensureDataDir config.json write behavior', () => {
  const tempDirs: string[] = [];
  const savedEnv = process.env.BHGBRAIN_DEVICE_ID;

  beforeEach(() => {
    delete process.env.BHGBRAIN_DEVICE_ID;
  });

  afterEach(() => {
    if (savedEnv === undefined) {
      delete process.env.BHGBRAIN_DEVICE_ID;
    } else {
      process.env.BHGBRAIN_DEVICE_ID = savedEnv;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDataDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-ensuredir-'));
    tempDirs.push(dir);
    return dir;
  }

  it('writes config.json on first run when the file is missing', () => {
    const dir = tempDataDir();
    const configPath = join(dir, 'config.json');
    const config = loadConfig(configPath);
    config.data_dir = dir;

    ensureDataDir(config, configPath);

    expect(existsSync(configPath)).toBe(true);
    const written = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(written.device.id).toBe(config.device.id);
  });

  it('does not rewrite config.json on a steady-state boot with an unchanged device id', () => {
    const dir = tempDataDir();
    const configPath = join(dir, 'config.json');
    const config = loadConfig(configPath);
    config.data_dir = dir;
    ensureDataDir(config, configPath);

    // Simulate a second boot with the config already resolved/persisted.
    const secondConfig = loadConfig(configPath);
    secondConfig.data_dir = dir;
    vi.mocked(writeFileSync).mockClear();
    ensureDataDir(secondConfig, configPath);

    expect(secondConfig.device.id).toBe(config.device.id);
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it('rewrites config.json when BHGBRAIN_DEVICE_ID overrides the persisted device id', () => {
    const dir = tempDataDir();
    const configPath = join(dir, 'config.json');
    const config = loadConfig(configPath);
    config.data_dir = dir;
    ensureDataDir(config, configPath);
    expect(config.device.id).not.toBe('overridden-device');

    process.env.BHGBRAIN_DEVICE_ID = 'overridden-device';
    const secondConfig = loadConfig(configPath);
    secondConfig.data_dir = dir;
    ensureDataDir(secondConfig, configPath);

    expect(secondConfig.device.id).toBe('overridden-device');
    const written = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(written.device.id).toBe('overridden-device');
  });
});

describe('security.expose_admin_tools', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function writeConfig(raw: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'bhgbrain-config-admin-'));
    const path = join(dir, 'config.json');
    tempDirs.push(dir);
    writeFileSync(path, JSON.stringify(raw, null, 2), 'utf-8');
    return path;
  }

  it('defaults to false when security or expose_admin_tools is absent', () => {
    expect(loadConfig(writeConfig({})).security.expose_admin_tools).toBe(false);
    expect(loadConfig(writeConfig({ security: {} })).security.expose_admin_tools).toBe(false);
  });

  it('loads explicit false and true values', () => {
    expect(loadConfig(writeConfig({ security: { expose_admin_tools: false } })).security.expose_admin_tools).toBe(false);
    expect(loadConfig(writeConfig({ security: { expose_admin_tools: true } })).security.expose_admin_tools).toBe(true);
  });

  it('rejects a non-boolean expose_admin_tools', () => {
    expect(() => loadConfig(writeConfig({ security: { expose_admin_tools: 'yes' } }))).toThrow(/expose_admin_tools/);
  });
});

// fix-container-config-path (BIG-1277): the config file read on startup and
// the config file written by ensureDataDir must always be the same file.
describe('config path resolution (fix-container-config-path)', () => {
  const tempDirs: string[] = [];
  const ENV_TO_CLEAR = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'BHGBRAIN_DATA_DIR', 'BHGBRAIN_DEVICE_ID'] as const;
  const saved: Record<string, string | undefined> = {};
  const realWriteFileSync = vi.mocked(writeFileSync).getMockImplementation()!;
  let warnSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    for (const key of ENV_TO_CLEAR) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    vi.mocked(writeFileSync).mockImplementation(realWriteFileSync);
  });

  afterEach(() => {
    for (const key of ENV_TO_CLEAR) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.mocked(writeFileSync).mockImplementation(realWriteFileSync);
    vi.mocked(writeFileSync).mockClear();
    warnSpy?.mockRestore();
    warnSpy = undefined;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function setHome(home: string): string {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const localAppData = join(home, 'AppData', 'Local');
    process.env.LOCALAPPDATA = localAppData;
    return process.platform === 'win32' ? join(localAppData, 'BHGBrain') : join(home, '.bhgbrain');
  }

  it('getDefaultConfigPath uses BHGBRAIN_DATA_DIR when set and the platform default otherwise', () => {
    expect(getDefaultConfigPath()).toBe(join(getDefaultDataDir(), 'config.json'));

    const dataDir = tempDir('bhgbrain-cfgpath-data-');
    process.env.BHGBRAIN_DATA_DIR = dataDir;
    expect(getDefaultConfigPath()).toBe(join(dataDir, 'config.json'));
    expect(resolveConfigPath()).toBe(join(dataDir, 'config.json'));

    const explicit = join(tempDir('bhgbrain-cfgpath-explicit-'), 'custom.json');
    expect(resolveConfigPath(explicit)).toBe(explicit);
  });

  it('loadConfig without --config reads $BHGBRAIN_DATA_DIR/config.json, not the home-directory config.json', () => {
    const home = tempDir('bhgbrain-cfgpath-home-');
    const dataDir = tempDir('bhgbrain-cfgpath-data-');
    const homeConfigDir = setHome(home);
    process.env.BHGBRAIN_DATA_DIR = dataDir;

    mkdirSync(homeConfigDir, { recursive: true });
    writeFileSync(join(homeConfigDir, 'config.json'), JSON.stringify({ llm: { base_url: 'https://wrong-home.example/v1' } }));
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ llm: { base_url: 'https://data-dir.example/v1' } }));

    const config = loadConfig();

    expect(config.llm.base_url).toBe('https://data-dir.example/v1');
    expect(config.data_dir).toBe(dataDir);
  });

  it('loadConfig without --config or BHGBRAIN_DATA_DIR still reads the platform home-directory config.json', () => {
    const home = tempDir('bhgbrain-cfgpath-home-');
    const homeConfigDir = setHome(home);
    mkdirSync(homeConfigDir, { recursive: true });
    writeFileSync(join(homeConfigDir, 'config.json'), JSON.stringify({ llm: { base_url: 'https://home.example/v1' } }));

    const config = loadConfig();

    expect(config.llm.base_url).toBe('https://home.example/v1');
    expect(config.data_dir).toBe(homeConfigDir);
  });

  it('a container-style restart picks up file-only edits in $BHGBRAIN_DATA_DIR/config.json', () => {
    const home = tempDir('bhgbrain-cfgpath-home-');
    const dataDir = tempDir('bhgbrain-cfgpath-data-');
    const homeConfigDir = setHome(home);
    process.env.BHGBRAIN_DATA_DIR = dataDir;

    // Boot 1: first start writes the default config into the data directory.
    const firstFile = loadFileConfig();
    ensureDataDir(firstFile);
    const configPath = join(dataDir, 'config.json');
    expect(existsSync(configPath)).toBe(true);

    // Operator edits /data/config.json to select Azure AI Foundry and a gateway.
    const edited = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    edited.embedding = {
      provider: 'azure-foundry',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      azure: { resource_name: 'test-foundry' },
    };
    edited.llm = { base_url: 'https://gateway.internal.example.com/v1' };
    writeFileSync(configPath, JSON.stringify(edited, null, 2));

    // Boot 2: restart with no --config must read the edited file.
    const secondFile = loadFileConfig();
    ensureDataDir(secondFile);
    const runtime = deriveRuntimeConfig(secondFile);

    expect(runtime.embedding.provider).toBe('azure-foundry');
    expect(runtime.embedding.azure?.resource_name).toBe('test-foundry');
    expect(runtime.llm.base_url).toBe('https://gateway.internal.example.com/v1');
    expect(existsSync(join(homeConfigDir, 'config.json'))).toBe(false);
  });

  it('writes back to the loaded config file, not join(data_dir, config.json), when the file overrides data_dir', () => {
    const home = tempDir('bhgbrain-cfgpath-home-');
    const storageDir = tempDir('bhgbrain-cfgpath-storage-');
    const configDir = setHome(home);
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ data_dir: storageDir }));

    const fileConfig = loadFileConfig();
    ensureDataDir(fileConfig);

    expect(existsSync(join(storageDir, 'backups'))).toBe(true);
    expect(existsSync(join(storageDir, 'config.json'))).toBe(false);
    const written = JSON.parse(readFileSync(configPath, 'utf-8')) as { data_dir?: string; device?: { id?: string } };
    expect(written.data_dir).toBe(storageDir);
    expect(written.device?.id).toBeTruthy();
  });

  it('keeps BHGBRAIN_DATA_DIR out of an explicit --config file that omits data_dir and device.id', () => {
    const home = tempDir('bhgbrain-cfgpath-home-');
    const homeConfigDir = setHome(home);
    const envDataDir = tempDir('bhgbrain-cfgpath-env-data-');
    const configDir = tempDir('bhgbrain-cfgpath-explicit-');
    const configPath = join(configDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ llm: { base_url: 'https://gateway.internal.example.com/v1' } }));
    process.env.BHGBRAIN_DATA_DIR = envDataDir;

    const firstFile = loadFileConfig(configPath);
    expect(firstFile.data_dir).toBe(homeConfigDir);
    ensureDataDir(firstFile, configPath);
    const firstRuntime = deriveRuntimeConfig(firstFile, configPath);
    expect(firstRuntime.data_dir).toBe(envDataDir);
    expect(existsSync(join(envDataDir, 'backups'))).toBe(true);

    const written = JSON.parse(readFileSync(configPath, 'utf-8')) as { data_dir?: string; device?: { id?: string } };
    expect(written.data_dir).not.toBe(envDataDir);
    expect(written.device?.id).toBeTruthy();

    delete process.env.BHGBRAIN_DATA_DIR;
    const secondFile = loadFileConfig(configPath);
    ensureDataDir(secondFile, configPath);
    const secondRuntime = deriveRuntimeConfig(secondFile, configPath);
    expect(secondRuntime.data_dir).toBe(homeConfigDir);
    expect(existsSync(join(homeConfigDir, 'backups'))).toBe(true);
  });

  it('does not fail or write elsewhere when an explicit --config mount is read-only', () => {
    const dataDir = tempDir('bhgbrain-cfgpath-data-');
    const configDir = tempDir('bhgbrain-cfgpath-ro-');
    const configPath = join(configDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ device: { id: 'persisted-device' } }));
    process.env.BHGBRAIN_DATA_DIR = dataDir;
    process.env.BHGBRAIN_DEVICE_ID = 'env-device';
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fileConfig = loadFileConfig(configPath);
    vi.mocked(writeFileSync).mockImplementation((...args: Parameters<typeof writeFileSync>) => {
      if (String(args[0]).startsWith(configDir)) {
        throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
      }
      return realWriteFileSync(...args);
    });

    expect(() => ensureDataDir(fileConfig, configPath)).not.toThrow();

    expect(fileConfig.device.id).toBe('env-device');
    expect(existsSync(join(dataDir, 'config.json'))).toBe(false);
    const written = JSON.parse(readFileSync(configPath, 'utf-8')) as { device?: { id?: string } };
    expect(written.device?.id).toBe('persisted-device');
    const events = warnSpy.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'config_write_skipped', config_path: configPath, code: 'EROFS' });
  });

  it('does not create a missing parent directory for an explicit --config path', () => {
    const dataDir = tempDir('bhgbrain-cfgpath-data-');
    const missingParent = join(tempDir('bhgbrain-cfgpath-missing-'), 'not-mounted');
    const configPath = join(missingParent, 'config.json');
    process.env.BHGBRAIN_DATA_DIR = dataDir;
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fileConfig = loadFileConfig(configPath);
    expect(() => ensureDataDir(fileConfig, configPath)).not.toThrow();

    expect(existsSync(missingParent)).toBe(false);
    expect(existsSync(join(dataDir, 'config.json'))).toBe(false);
    const events = warnSpy.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'config_write_skipped', config_path: configPath, code: 'ENOENT' });
  });

  it('still fails fast when the default data-directory config cannot be written', () => {
    const dataDir = tempDir('bhgbrain-cfgpath-data-');
    process.env.BHGBRAIN_DATA_DIR = dataDir;

    const fileConfig = loadFileConfig();
    vi.mocked(writeFileSync).mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });

    expect(() => ensureDataDir(fileConfig)).toThrow(/permission denied/);
  });
});
