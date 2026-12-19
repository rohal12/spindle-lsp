/**
 * Contract K66-entry (#66): formatting through the real entrypoints of the
 * built executable (LSP over framed JSON-RPC, `format` CLI, MCP tools)
 * preserves multiline macro payloads and the document's line endings.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import {
  createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { compile, parseTwee, StoryBuilder } from '@rohal12/twee-ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { tokenize } from '../helpers/tooling.js';
import { buildDist, type DistBuild } from './support/dist-build.js';

/** What the runtime executes: compiler-normalized newlines, macro payloads. */
function payloads(text: string): string[] {
  return tokenize(text.replaceAll('\r\n', '\n'))
    .filter(t => t.type === 'macro')
    .map(t => `${t.isClose ? '/' : ''}${t.name} ${t.rawArgs}`);
}

const PASSAGE = [
  ':: Start   ',
  '{if $x}',
  'prose   ',
  '{set $a = `a',
  '  b   ',
  'c`}',
  '{/if}',
  '<div>',
  '<span>{print `x ${ {a: 1}.a }',
  '  y   z`}</span>',
  '</div>',
  '{set $s = "{"}',
  'stray   brace   span }',
  '',
].join('\n');

/** The fixture with the given line endings. */
const withEol = (text: string, eol: string) => text.replaceAll('\n', eol);

let dist: DistBuild;
beforeAll(() => { dist = buildDist(); }, 60_000);
afterAll(() => dist?.dispose());

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'spindle-format-entry-')); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function expectFormatted(source: string, output: string, eol: string): void {
  expect(payloads(output), 'macro payloads').toEqual(payloads(source));
  // One line-ending style throughout, the source's own
  expect(output.replaceAll(eol, '')).not.toMatch(/[\r\n]/);
  expect(output.endsWith(eol)).toBe(true);
  // Something was formatted: the header lost its trailing spaces
  expect(output.startsWith(`:: Start${eol}`)).toBe(true);
}

it.each(['cli', 'mcp'])('ignores literal script closers through %s formatting (#351)', async entrypoint => {
  const body = '{print "x"}\n'.repeat(1000) + '{Section}\n'.repeat(1000) + 'tail\n';
  const source = ':: JS [script]\nconst example = "{/print}{/Section}";\n:: Start\n' + body;
  const file = join(directory, 'story.tw');
  writeFileSync(file, source);
  if (entrypoint === 'cli') {
    const result = spawnSync(process.execPath, [dist.executable, 'format', file], { cwd: directory, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  } else {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
      env: { ...process.env } as Record<string, string>, stderr: 'ignore',
    }));
    try {
      const result = await client.callTool({ name: 'spindle_format', arguments: { path: 'story.tw' } });
      expect(result.isError).not.toBe(true);
    } finally { await client.close(); }
  }
  const output = readFileSync(file, 'utf8');
  expect(output.slice(output.indexOf(':: Start\n'))).toBe(':: Start\n' + body);
  expect(output.length).toBeLessThan(source.length + 100);
});

it.each(['cli', 'mcp', 'lsp'].flatMap(entrypoint => [false, true].map(legacy => ({ entrypoint, legacy }))))(
  'preserves tagged compiler metadata through $entrypoint formatting (legacy=$legacy, #210)', async ({ entrypoint, legacy }) => {
    const ifid = 'ABCDEFAA-BBBB-4444-AAAA-EEEEEEEEEEEE';
    const source = ':: StoryTitle [script]\nGame\n'
      + (legacy ? `:: StorySettings [script]\nifid: ${ifid}\n` : `:: StoryData [stylesheet]\n{"format":"Spindle","ifid":"${ifid}"}\n`)
      + ':: StoryVariables\n:: Code [script]\nconst   x=1\n:: Start\nHi\n';
    const file = join(directory, 'story.tw');
    const uri = pathToFileURL(file).href;
    writeFileSync(file, source);
    let output: string;
    if (entrypoint === 'cli') {
      const result = spawnSync(process.execPath, [dist.executable, 'format', file], { cwd: directory, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      output = readFileSync(file, 'utf8');
    } else if (entrypoint === 'mcp') {
      const client = new Client({ name: 'test', version: '0' });
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
        env: { ...process.env } as Record<string, string>, stderr: 'ignore',
      }));
      try {
        const response = await client.callTool({ name: 'spindle_format', arguments: { path: 'story.tw' } });
        expect(response.isError).not.toBe(true);
        output = readFileSync(file, 'utf8');
      } finally { await client.close(); }
    } else {
      const proc = spawn(process.execPath, [dist.executable], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
      proc.stderr.resume();
      const conn = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
      conn.onRequest(() => null);
      conn.listen();
      try {
        await conn.sendRequest('initialize', { processId: process.pid, rootUri: pathToFileURL(directory).href, capabilities: {} });
        await conn.sendNotification('initialized', {});
        await conn.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'twee', version: 1, text: source } });
        const edits = await conn.sendRequest('textDocument/formatting', {
          textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
        });
        output = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, source), edits as never);
      } finally {
        try { await conn.sendRequest('shutdown'); await conn.sendNotification('exit'); } catch { /* gone */ }
        conn.dispose();
        proc.kill();
      }
    }
    const builder = new StoryBuilder();
    const diagnostics: Parameters<StoryBuilder['add']>[1] = [];
    for (const passage of parseTwee(output).passages) builder.add(passage, diagnostics);
    expect(diagnostics.filter(d => d.level === 'error')).toEqual([]);
    expect(builder.build().name).toBe('Game');
    if (legacy) expect(builder.build().legacyIFID).toBe(ifid);
    else expect(builder.build().twine2.format).toBe('Spindle');
    expect(output).toContain(':: Code [script]\nconst x = 1;\n');
    for (const content of [source, output]) {
      const result = await compile({
        sources: [{ filename: file, content }], formatId: 'pkg',
        formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
        noRemote: true, useTweegoPath: false,
      });
      expect(result.diagnostics.filter(d => d.level === 'error')).toEqual([]);
      expect(result.story.ifid).toBe(ifid);
    }
  },
);

it.each([false, true])('protects escaped foreign metadata through CLI and MCP (discovered %s, #196)', async discovered => {
  writeFileSync(join(directory, 'package.json'), '{}');
  const metadata = ':: StoryD\\ata\n{"format":"SugarCube"}\n';
  const source = `${discovered ? '' : metadata}:: Start\n<<print \`a\n   b\`>>\n`;
  if (discovered) writeFileSync(join(directory, 'meta.tw'), metadata);
  const file = join(directory, 'story.tw');
  writeFileSync(file, source);
  for (const args of [['format', file], ['format', '--check', file]]) {
    const result = spawnSync(process.execPath, [dist.executable, ...args], { cwd: directory, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('Skipped: story format is SugarCube');
    expect(readFileSync(file, 'utf8')).toBe(source);
  }
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
    env: { ...process.env } as Record<string, string>, stderr: 'ignore',
  }));
  try {
    for (const name of ['spindle_format', 'spindle_format_check']) {
      const response = await client.callTool({ name, arguments: { path: 'story.tw' } });
      const body = JSON.parse((response.content as { text: string }[])[0].text);
      expect(body.skipped).toBe('Skipped: story format is SugarCube, not Spindle');
      expect(readFileSync(file, 'utf8')).toBe(source);
    }
  } finally { await client.close(); }
});

it('CLI format --check preserves a sibling path sharing cwd prefix (#125)', () => {
  const cwd = join(directory, 'project');
  const outside = join(directory, 'project-other');
  mkdirSync(cwd);
  mkdirSync(outside);
  writeFileSync(join(outside, 'package.json'), '{}');
  const file = join(outside, 'story.tw');
  writeFileSync(file, ':: Start   \nHello.\n');
  const result = spawnSync(process.execPath, [dist.executable, 'format', '--check', file], {
    cwd, encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout.split('\n')[0]).toBe(file);
});

it.each([
  '{"Format":"SugarCube"}',
  '{"format":"SugarCube","format":null}',
  '{"format":"Spindle","FORMAT":"SugarCube"}',
])('protects foreign-story literal content through CLI, MCP and LSP: %s (#185)', async data => {
  const source = `:: StoryData\n${data}\n:: Start\n<<print \`a\n   b\`>>\n`;
  const file = join(directory, 'story.tw');
  writeFileSync(file, source);
  const result = spawnSync(process.execPath, [dist.executable, 'format', file], { cwd: directory, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain('Skipped: story format is SugarCube');
  expect(readFileSync(file, 'utf8')).toBe(source);

  const client = new Client({ name: 'test', version: '0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
    env: { ...process.env } as Record<string, string>, stderr: 'ignore',
  });
  await client.connect(transport);
  try {
    for (const name of ['spindle_format', 'spindle_format_check']) {
      const response = await client.callTool({ name, arguments: { path: '*.tw' } });
      const body = JSON.parse((response.content as { text: string }[])[0].text);
      expect(body.skipped).toBe('Skipped: story format is SugarCube, not Spindle');
      expect(readFileSync(file, 'utf8')).toBe(source);
    }
  } finally { await client.close(); }

  const proc = spawn(process.execPath, [dist.executable], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
  proc.stderr.resume();
  const conn = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
  conn.onRequest(() => null);
  conn.listen();
  try {
    await conn.sendRequest('initialize', { processId: process.pid, rootUri: pathToFileURL(directory).toString(), capabilities: {} });
    await conn.sendNotification('initialized', {});
    const uri = pathToFileURL(file).toString();
    await conn.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId: 'twee', version: 1, text: source },
    });
    for (const method of ['textDocument/formatting', 'textDocument/rangeFormatting']) {
      expect(await conn.sendRequest(method, {
        textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
        range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } },
      })).toBeNull();
    }
  } finally {
    try { await conn.sendRequest('shutdown'); await conn.sendNotification('exit'); } catch { /* gone */ }
    conn.dispose();
    proc.kill();
  }
});

for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n']] as const) {
  describe(`K66-entry ${label}: real entrypoints of the built executable`, () => {
    const source = withEol(PASSAGE, eol);

    it(`K66-entry-cli ${label}: \`spindle-lsp format\` rewrites the file, then --check passes`, () => {
      const file = join(directory, 'story.tw');
      writeFileSync(file, source);
      const check = spawnSync(process.execPath, [dist.executable, 'format', '--check', file], { encoding: 'utf8' });
      expect(check.status).toBe(1);
      expect(check.stdout).toContain('would be reformatted');
      expect(readFileSync(file, 'utf8')).toBe(source); // --check never writes

      const run = spawnSync(process.execPath, [dist.executable, 'format', file], { encoding: 'utf8' });
      expect(run.status).toBe(0);
      const output = readFileSync(file, 'utf8');
      expectFormatted(source, output, eol);

      const recheck = spawnSync(process.execPath, [dist.executable, 'format', '--check', file], { encoding: 'utf8' });
      expect(recheck.status).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(output);
    });

    it(`K66-entry-mcp ${label}: spindle_format and spindle_format_check tools`, async () => {
      const file = join(directory, 'story.tw');
      writeFileSync(file, source);
      const client = new Client({ name: 'test', version: '0' });
      const transport = new StdioClientTransport({
        command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
        env: { ...process.env } as Record<string, string>, stderr: 'ignore',
      });
      await client.connect(transport);
      try {
        const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0].text);
        const before = JSON.parse(text(await client.callTool({ name: 'spindle_format_check', arguments: { path: '*.tw' } })));
        expect(before).toEqual({ needsFormatting: ['story.tw'], alreadyFormatted: [] });
        expect(readFileSync(file, 'utf8')).toBe(source);

        const result = JSON.parse(text(await client.callTool({ name: 'spindle_format', arguments: { path: '*.tw' } })));
        expect(result).toEqual({ formatted: 1, unchanged: 0, files: ['story.tw'] });
        const output = readFileSync(file, 'utf8');
        expectFormatted(source, output, eol);

        const after = JSON.parse(text(await client.callTool({ name: 'spindle_format_check', arguments: { path: '*.tw' } })));
        expect(after).toEqual({ needsFormatting: [], alreadyFormatted: ['story.tw'] });
      } finally {
        await client.close();
      }
    });

    describe('LSP textDocument/formatting over framed JSON-RPC', () => {
      let conn: MessageConnection;
      let kill: () => void;
      let uri: string;
      beforeEach(async () => {
        const proc = spawn(process.execPath, [dist.executable], { stdio: ['pipe', 'pipe', 'pipe'] });
        proc.stderr.resume();
        kill = () => proc.kill();
        conn = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
        conn.onRequest(() => null);
        conn.listen();
        await conn.sendRequest('initialize', {
          processId: process.pid, rootUri: pathToFileURL(directory).toString(), capabilities: {},
        });
        await conn.sendNotification('initialized', {});
        uri = pathToFileURL(join(directory, 'story.tw')).toString();
        await conn.sendNotification('textDocument/didOpen', {
          textDocument: { uri, languageId: 'twee', version: 1, text: source },
        });
      });
      afterEach(async () => {
        try { await conn.sendRequest('shutdown'); await conn.sendNotification('exit'); } catch { /* gone */ }
        conn.dispose();
        kill();
      });

      for (const method of ['textDocument/formatting', 'textDocument/rangeFormatting'] as const) {
        it(`K66-entry-lsp ${label}: ${method} edit yields formatted text with intact payloads`, async () => {
          const params = {
            textDocument: { uri },
            options: { tabSize: 2, insertSpaces: true },
            ...(method === 'textDocument/rangeFormatting'
              ? { range: { start: { line: 0, character: 0 }, end: { line: PASSAGE.split('\n').length, character: 0 } } } : {}),
          };
          const edits = await conn.sendRequest(method, params) as { range: unknown; newText: string }[];
          expect(edits).toHaveLength(1);
          const doc = TextDocument.create(uri, 'twee', 1, source);
          const output = TextDocument.applyEdits(doc, edits as never);
          expectFormatted(source, output, eol);

          // Idempotent: formatting the formatted document proposes nothing
          await conn.sendNotification('textDocument/didChange', {
            textDocument: { uri, version: 2 }, contentChanges: [{ text: output }],
          });
          expect(await conn.sendRequest(method, params)).toEqual([]);
        });
      }
    });
  });
}
