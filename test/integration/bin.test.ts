import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { buildDist, type DistBuild } from './support/dist-build.js';

interface InitializeResponse {
  id?: unknown;
  result?: { capabilities?: unknown };
}
async function initialize(executable: string, args: string[]): Promise<{ output: string; response?: InitializeResponse }> {
  const child = spawn(process.execPath, [executable, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let buffer = Buffer.alloc(0);
  let stderr = '';
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`initialize timeout: ${stderr}`)), 4000);
      child.on('error', reject);
      child.stdin.on('error', () => {}); // an early exit is reported by the missing response
      child.stderr.on('data', data => { stderr += data; });
      child.stdout.on('data', data => {
        output += data;
        buffer = Buffer.concat([buffer, data]);
        for (;;) {
          const split = buffer.indexOf('\r\n\r\n');
          if (split < 0) break;
          const length = /Content-Length: (\d+)/i.exec(buffer.subarray(0, split).toString())?.[1];
          if (!length || buffer.length < split + 4 + Number(length)) break;
          const end = split + 4 + Number(length);
          const message: InitializeResponse = JSON.parse(buffer.subarray(split + 4, end).toString());
          buffer = buffer.subarray(end);
          if (message.id === 99) resolve({ output, response: message });
        }
      });
      child.on('exit', () => resolve({ output }));
      const request = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: { processId: null, rootUri: null, capabilities: {} } });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(request)}\r\n\r\n${request}`);
    });
  } finally {
    clearTimeout(timer!);
    child.kill();
  }
}

interface McpMessage {
  id?: number;
  result?: Record<string, unknown> & { tools?: { name: string }[] };
}
/** The `mcp` subcommand over stdio: newline-delimited JSON-RPC, initialized. */
async function mcpProcess(executable: string, trust = '1', cwd?: string) {
  const child = spawn(process.execPath, [executable, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd,
    env: { ...process.env, SPINDLE_LSP_TRUSTED_PLAY: trust },
  });
  const pending = new Map<number, (message: McpMessage) => void>();
  let buffer = '';
  child.stdout.on('data', data => {
    buffer += data;
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      const message: McpMessage = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (message.id !== undefined) pending.get(message.id)?.(message);
    }
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let nextId = 1;
  const send = (...messages: object[]) => child.stdin.write(messages.map(message =>
    `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''));
  const request = (method: string, params: object) =>
    new Promise<McpMessage>(resolve => {
      const id = nextId++;
      pending.set(id, resolve);
      send({ id, method, params });
    });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  send({ method: 'notifications/initialized' });
  const sendCancelledCall = (name: string, args: object) => {
    const id = nextId++;
    send(
      { id, method: 'tools/call', params: { name, arguments: args } },
      { method: 'notifications/cancelled', params: { requestId: id } },
    );
  };
  return { child, request, exited, sendCancelledCall };
}
/** Resolve with how the process exited, or reject when it is still running after `ms`. */
function exitWithin(exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>, ms: number) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`still running after ${ms} ms`)), ms); });
  return Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
}
const playFixture = join(import.meta.dirname, '..', 'fixtures', 'play', 'story.twee');

describe('B76: public executable transport (#76)', () => {
  let directory: string;
  let executable: string;
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'spindle-review-bin-'));
    executable = join(directory, 'bin.mjs');
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    await build({
      entryPoints: ['src/bin.ts'], bundle: true, platform: 'node', target: 'node22', format: 'esm',
      outfile: executable, external: ['prettier'],
      define: { SPINDLE_LSP_VERSION: JSON.stringify(pkg.version) },
      banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    });
  });
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

  it('B76-default: no arguments receives a JSON-RPC initialize response', async () => {
    const { output, response } = await initialize(executable, []);
    expect(output).toMatch(/^Content-Length:/);
    expect(response?.id).toBe(99);
    expect(response?.result?.capabilities).toBeDefined();
  });
  it('C-B76: explicit --stdio receives a JSON-RPC initialize response', async () => {
    const { output, response } = await initialize(executable, ['--stdio']);
    expect(output).toMatch(/^Content-Length:/);
    expect(response?.id).toBe(99);
    expect(response?.result?.capabilities).toBeDefined();
  });

  it('B76-help: --help still prints usage and exits', () => {
    const out = execFileSync(process.execPath, [executable, '--help'], { encoding: 'utf8' });
    expect(out).toContain('Usage:');
  });
  it('B76-version: --version still prints the package version', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(execFileSync(process.execPath, [executable, '--version'], { encoding: 'utf8' }).trim()).toBe(pkg.version);
  });
  it('B76-mcp-version: the mcp subcommand reports the package version', async () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const child = spawn(process.execPath, [executable, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let timer: ReturnType<typeof setTimeout>;
    try {
      const serverInfo = await new Promise<{ name?: string; version?: string }>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('mcp initialize timeout')), 4000);
        let buffer = '';
        child.stdout.on('data', data => {
          buffer += data;
          for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
            const message = JSON.parse(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            if (message.id === 99) resolve(message.result?.serverInfo ?? {});
          }
        });
        const request = { jsonrpc: '2.0', id: 99, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } };
        child.stdin.write(`${JSON.stringify(request)}\n`);
      });
      expect(serverInfo).toEqual({ name: 'spindle-lsp', version: pkg.version });
    } finally {
      clearTimeout(timer!);
      child.kill();
    }
  });
  it('B76-check: check subcommand still dispatches', () => {
    const file = join(directory, 'story.tw');
    writeFileSync(file, ':: StoryVariables\n:: Start\nhello\n');
    const out = execFileSync(process.execPath, [executable, 'check', '--format', 'json', file], { encoding: 'utf8' });
    expect(() => JSON.parse(out)).not.toThrow();
  });
});

describe('B76-dist: the executable built by `npm run build`', () => {
  let dist: DistBuild;
  beforeAll(() => { dist = buildDist(); }, 60_000);
  afterAll(() => dist?.dispose());

  it('B76-dist-default: no arguments receives a JSON-RPC initialize response', async () => {
    const { output, response } = await initialize(dist.executable, []);
    expect(output).toMatch(/^Content-Length:/);
    expect(response?.id).toBe(99);
    expect(response?.result?.capabilities).toBeDefined();
  });
  it('B76-dist-stdio: explicit --stdio receives a JSON-RPC initialize response', async () => {
    const { output, response } = await initialize(dist.executable, ['--stdio']);
    expect(output).toMatch(/^Content-Length:/);
    expect(response?.id).toBe(99);
    expect(response?.result?.capabilities).toBeDefined();
  });
  it('B76-dist-help: --help prints usage and exits', () => {
    const out = execFileSync(process.execPath, [dist.executable, '--help'], { encoding: 'utf8' });
    expect(out).toContain('Usage:');
  });
  it('B76-dist-version: --version prints the package version', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(execFileSync(process.execPath, [dist.executable, '--version'], { encoding: 'utf8' }).trim()).toBe(pkg.version);
  });
  it.each([
    ['chek', 'chek'],
    ['', ''],
    ['chek\x9b2J', 'chek\\x9b2J'],
  ])('rejects unknown subcommand %j with stdin still open (#746)', async (command, displayed) => {
    const child = spawn(process.execPath, [dist.executable, command, 'story.tw'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let errors = '';
    child.stderr.on('data', data => { errors += data; });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    try {
      expect(await exitWithin(exited, 4000)).toEqual({ code: 1, signal: null });
      expect(errors).toContain(`Unknown subcommand "${displayed}"`);
      expect(errors).toContain('--help');
    } finally {
      child.kill();
    }
  });
  describe('CLI output drains before exit (#318)', () => {
    let project: string;
    beforeAll(() => {
      project = mkdtempSync(join(tmpdir(), 'spindle-cli-output-'));
      writeFileSync(join(project, 'package.json'), '{}\n');
    });
    afterAll(() => { if (project) rmSync(project, { recursive: true, force: true }); });

    for (const format of ['json', 'sarif'] as const) {
      it.each([
        { severity: 'warning', markup: '{unknownmacro}', exitCode: 0 },
        { severity: 'error', markup: '{/if}', exitCode: 1 },
      ])(`preserves a large piped ${format} report with $severity diagnostics`, ({ severity, markup, exitCode }) => {
        writeFileSync(join(project, 'story.tw'), `:: StoryVariables\n:: Start\n${`${markup}\n`.repeat(1000)}`);
        const result = spawnSync(process.execPath, [dist.executable, 'check', 'story.tw', '--format', format], {
          cwd: project, encoding: 'utf8', timeout: 30_000, maxBuffer: 20 * 1024 * 1024,
        });
        expect(result.error).toBeUndefined();
        expect(result.signal).toBeNull();
        expect(result.status).toBe(exitCode);
        expect(result.stderr).toBe('');
        const report = JSON.parse(result.stdout);
        const diagnostics = format === 'json' ? report.files[0].diagnostics : report.runs[0].results;
        expect(diagnostics).toHaveLength(1000);
        expect(diagnostics.every((diagnostic: { severity?: string; level?: string }) =>
          (format === 'json' ? diagnostic.severity : diagnostic.level) === severity,
        )).toBe(true);
      });
    }

    it('preserves every path and the summary in a large piped format --check report', async () => {
      const directories = Array.from({ length: 8 }, (_, i) => `${i}-${'d'.repeat(178)}`);
      const directory = join(project, ...directories);
      mkdirSync(directory, { recursive: true });
      const files = Array.from({ length: 250 }, (_, i) => join(...directories, `${i}.tw`));
      for (const file of files) writeFileSync(join(project, file), ':: Start\nHello   \n');
      const child = spawn(process.execPath, [dist.executable, 'format', '--check', join(...directories, '*.tw')], {
        cwd: project, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
      });
      let output = '';
      let errors = '';
      // Hold off reading until the pipe fills, as a slow downstream consumer would.
      child.stdout.on('data', data => { output += data; });
      child.stdout.once('data', () => {
        child.stdout.pause();
        setTimeout(() => child.stdout.resume(), 200);
      });
      child.stderr.on('data', data => { errors += data; });
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal }));
      });
      expect(exit.signal).toBeNull();
      expect(exit.code).toBe(1);
      expect(errors).toBe('');
      const lines = output.trimEnd().split('\n');
      expect(lines.pop()).toBe('250 files would be reformatted');
      expect(lines.pop()).toBe('');
      expect(lines.sort()).toEqual(files.sort());
      expect(readFileSync(join(project, files[0]), 'utf8')).toBe(':: Start\nHello   \n');
    });
  });
  it.each(['', '0', 'true'])('refuses play without exact host opt-in (%j) (#122)', async trust => {
    const { child, request } = await mcpProcess(dist.executable, trust);
    try {
      const { result } = await request('tools/call', {
        name: 'spindle_play_start', arguments: { story: playFixture, trustedHostCode: true },
      });
      expect(result?.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('SPINDLE_LSP_TRUSTED_PLAY=1');
    } finally {
      child.kill();
    }
  });
  it('B76-dist-play-tools: the mcp subcommand lists the six play tools', async () => {
    const { child, request } = await mcpProcess(dist.executable);
    try {
      const { result } = await request('tools/list', {});
      const names = result?.tools?.map(tool => tool.name) ?? [];
      expect(names.filter(name => name.startsWith('spindle_play_')).sort()).toEqual([
        'spindle_play_goto', 'spindle_play_observe', 'spindle_play_start',
        'spindle_play_step', 'spindle_play_stop', 'spindle_play_vars',
      ]);
    } finally {
      child.kill();
    }
  });
  it('keeps play capacity available after eight cancelled starts on the same connection (#771)', async () => {
    const { child, request, sendCancelledCall } = await mcpProcess(dist.executable);
    try {
      for (let i = 0; i < 8; i++) sendCancelledCall('spindle_play_start', { story: playFixture });
      const { result } = await request('tools/call', { name: 'spindle_play_start', arguments: { story: playFixture } });
      expect(result?.isError, JSON.stringify(result)).toBeFalsy();
      expect(result?.structuredContent).toMatchObject({ session: expect.any(String) });
      const { session } = result!.structuredContent as { session: string };
      const stopped = await request('tools/call', { name: 'spindle_play_stop', arguments: { session } });
      expect(stopped.result?.isError).toBeFalsy();
    } finally {
      child.kill();
    }
  });
  it('leaves the full formatting batch available after a cancelled stdio call (#772)', async () => {
    const project = mkdtempSync(join(tmpdir(), 'spindle-cancel-format-'));
    writeFileSync(join(project, 'package.json'), '{}');
    for (let i = 0; i < 12; i++) writeFileSync(join(project, `${i}.tw`), `::   Chapter ${i}\n`);
    const { child, request, sendCancelledCall } = await mcpProcess(dist.executable, '0', project);
    try {
      sendCancelledCall('spindle_format', {});
      const { result } = await request('tools/call', { name: 'spindle_format', arguments: {} });
      expect(result?.isError, JSON.stringify(result)).toBeFalsy();
      const content = result!.content as { text: string }[];
      expect(JSON.parse(content[0].text)).toMatchObject({ formatted: 12, unchanged: 0 });
    } finally {
      child.kill();
      rmSync(project, { recursive: true, force: true });
    }
  });
  for (const ending of ['SIGTERM', 'SIGINT', 'stdin close'] as const) {
    it(`B76-dist-play-shutdown: the mcp server exits on ${ending} with a play session open`, async () => {
      const { child, request, exited } = await mcpProcess(dist.executable);
      try {
        const { result } = await request('tools/call', { name: 'spindle_play_start', arguments: { story: playFixture } });
        expect(result?.isError, JSON.stringify(result)).toBeFalsy();
        if (ending === 'stdin close') child.stdin.end();
        else child.kill(ending);
        const exit = await exitWithin(exited, 10_000);
        expect(exit.signal ?? exit.code).toBe(ending === 'stdin close' ? 0 : ending);
      } finally {
        child.kill('SIGKILL');
      }
    });
  }
});
