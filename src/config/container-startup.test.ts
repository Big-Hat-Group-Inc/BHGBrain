import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

interface JsonRpcLine {
  jsonrpc: string;
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface LogLine {
  event?: string;
  [key: string]: unknown;
}

function spawnContainerLikeServer(homeDir: string, dataDir: string): {
  child: ChildProcessWithoutNullStreams;
  stderrLines: LogLine[];
  getStderr: () => string;
  waitForResponse: (id: number) => Promise<JsonRpcLine>;
} {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('BHGBRAIN_')) delete env[key];
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.LOCALAPPDATA = join(homeDir, 'AppData', 'Local');
  env.BHGBRAIN_DATA_DIR = dataDir;
  env.OPENAI_API_KEY = 'test-openai-key';
  env.AZURE_FOUNDRY_API_KEY = 'test-azure-key';

  // No --config flag: matches the image's CMD ["node", "dist/index.js"] and
  // both compose files.
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', join(repoRoot, 'src/index.ts'), '--stdio'],
    {
      cwd: repoRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const messages: JsonRpcLine[] = [];
  const waiters = new Map<number, (msg: JsonRpcLine) => void>();
  let stdoutBuffer = '';
  let stderrBuffer = '';
  let stderr = '';
  const stderrLines: LogLine[] = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    let idx = stdoutBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = stdoutBuffer.slice(0, idx).trim();
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      if (line.length > 0) {
        const parsed = JSON.parse(line) as JsonRpcLine;
        messages.push(parsed);
        if (typeof parsed.id === 'number') {
          waiters.get(parsed.id)?.(parsed);
          waiters.delete(parsed.id);
        }
      }
      idx = stdoutBuffer.indexOf('\n');
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    stderrBuffer += chunk;
    let idx = stderrBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = stderrBuffer.slice(0, idx).trim();
      stderrBuffer = stderrBuffer.slice(idx + 1);
      if (line.startsWith('{')) {
        stderrLines.push(JSON.parse(line) as LogLine);
      }
      idx = stderrBuffer.indexOf('\n');
    }
  });

  return {
    child,
    stderrLines,
    getStderr: () => stderr,
    waitForResponse: (id: number) => new Promise<JsonRpcLine>((resolve, reject) => {
      const existing = messages.find(m => m.id === id);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for stdio response id=${id}`)), 15_000);
      waiters.set(id, msg => {
        clearTimeout(timer);
        resolve(msg);
      });
    }),
  };
}

async function waitForExit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  const exited = once(child, 'exit');
  child.stdin.end();
  const [code] = await Promise.race([
    exited,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('server did not exit within 10s of stdin close')), 10_000)),
  ]);
  return code as number | null;
}

function findStartupEvent(lines: LogLine[]): LogLine {
  const event = lines.find(line => line.event === 'startup');
  if (!event) throw new Error(`No startup event in logs: ${JSON.stringify(lines)}`);
  return event;
}

describe('container config path across restarts (fix-container-config-path, BIG-1277)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('writes and reads $BHGBRAIN_DATA_DIR/config.json with no --config, and applies edits on restart', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'bhgbrain-container-home-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'bhgbrain-container-data-'));
    tempDirs.push(homeDir, dataDir);
    const configPath = join(dataDir, 'config.json');

    // Boot 1: empty /data — first start writes the default config to
    // $BHGBRAIN_DATA_DIR/config.json, never $HOME/.bhgbrain/config.json.
    const first = spawnContainerLikeServer(homeDir, dataDir);
    try {
      expect(await waitForExit(first.child)).toBe(0);
    } finally {
      if (first.child.exitCode === null) first.child.kill('SIGKILL');
    }

    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(join(homeDir, '.bhgbrain'))).toBe(false);
    expect(existsSync(join(homeDir, 'AppData'))).toBe(false);
    const firstStartup = findStartupEvent(first.stderrLines);
    expect(firstStartup).toMatchObject({
      config_path: configPath,
      embedding_provider: 'openai',
      embedding_model: 'text-embedding-3-small',
      embedding_dimensions: 1536,
    });

    // Operator edits /data/config.json (Azure VM guide §5.4 + a file-only flag).
    const edited = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    edited.embedding = {
      provider: 'azure-foundry',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      azure: { resource_name: 'vm-foundry' },
    };
    edited.security = { expose_admin_tools: true };
    writeFileSync(configPath, JSON.stringify(edited, null, 2));

    // Boot 2: restart with no --config must read the edited file.
    const second = spawnContainerLikeServer(homeDir, dataDir);
    try {
      second.child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'container-probe', version: '1.0.0' },
        },
      }) + '\n');
      expect((await second.waitForResponse(1)).error).toBeUndefined();

      second.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      second.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      const toolsResponse = await second.waitForResponse(2);
      expect(toolsResponse.error).toBeUndefined();
      const toolNames = (toolsResponse.result?.tools as Array<{ name: string }>).map(tool => tool.name);
      expect(toolNames).toContain('repair');

      expect(await waitForExit(second.child)).toBe(0);
    } finally {
      if (second.child.exitCode === null) second.child.kill('SIGKILL');
    }

    const secondStartup = findStartupEvent(second.stderrLines);
    expect(secondStartup).toMatchObject({
      config_path: configPath,
      embedding_provider: 'azure-foundry',
      embedding_model: 'text-embedding-3-small',
      embedding_dimensions: 1536,
    });
    expect(existsSync(join(homeDir, '.bhgbrain'))).toBe(false);
    expect(existsSync(join(homeDir, 'AppData'))).toBe(false);
  }, 40_000);
});
