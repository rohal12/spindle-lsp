import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildDist, type DistBuild } from './support/dist-build.js';

let dist: DistBuild;
let directory: string;
beforeAll(() => { dist = buildDist(); }, 60_000);
afterAll(() => dist?.dispose());
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'spindle-output-regression-'));
  writeFileSync(join(directory, 'package.json'), '{}');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));
function cli(args: string[]) {
  return spawnSync(process.execPath, [dist.executable, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, SPINDLE_LSP_TRUSTED_FORMAT: '0', SPINDLE_LSP_TRUSTED_PLAY: '0' },
  });
}

it.each([['check'], ['check', '--format', 'json'], ['check', '--format', 'sarif'], ['format', '--check']])(
  'escapes decoded foreign StoryData in CLI stderr: %j (#396)', (...args) => {
    writeFileSync(join(directory, 'story.tw'), ':: StoryData\n'
      + JSON.stringify({ format: 'SugarCube\x1b[2J\x1b]52;c;payload\x07\r\n\x9bhidden' }) + '\n:: Start\nhello\n');
    const result = cli(args);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('SugarCube\\x1b[2J\\x1b]52;c;payload\\x07\\x0d\\x0a\\x9bhidden');
    expect(result.stderr).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    if (args.includes('json')) expect(JSON.parse(result.stdout)).toEqual({ files: [] });
    if (args.includes('sarif')) expect(JSON.parse(result.stdout).runs[0].results).toEqual([]);
  },
);

it.skipIf(process.platform === 'win32')('escapes discovered formatting filenames and still formats the original path (#396)', () => {
  const path = join(directory, 'chapter\x1b[2J\n\x9b.tw');
  const original = '::  Start\nhello   \n';
  writeFileSync(path, original);
  const result = cli(['format', '--check']);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe('chapter\\x1b[2J\\x0a\\x9b.tw\n\n1 file would be reformatted\n');
  expect(readFileSync(path, 'utf8')).toBe(original);
  expect(cli(['format']).status).toBe(0);
  expect(readFileSync(path, 'utf8')).toBe(':: Start\nhello\n');
});

it.each(['check', 'format'])('escapes author-controlled config errors in %s stderr (#396)', command => {
  writeFileSync(join(directory, 'story.tw'), ':: Start\nhello\n');
  writeFileSync(join(directory, 'spindle.config.json'), JSON.stringify({ macros: { ['bad\x1b[2J']: 42 } }));
  const result = cli([command]);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('\\x1b[2J');
  expect(result.stderr).not.toContain('\x1b');
});

it('returns repeated literal errors over MCP without disconnecting or changing ranges (#395)', async () => {
  writeFileSync(join(directory, 'spindle.config.json'), JSON.stringify({
    macros: { demo: { parameters: [JSON.stringify('A'.repeat(60000))] } },
  }));
  writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n:: Code [script]\n'
    + 'Story.defineMacro({name:"demo",render(){return null;}});\n:: Start\n'
    + '{demo "bad"}\n'.repeat(100) + '{demo}\n'.repeat(100));
  const client = new Client({ name: 'literal-regression', version: '0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [dist.executable, 'mcp'], cwd: directory, stderr: 'ignore',
      env: { ...process.env, SPINDLE_LSP_TRUSTED_PLAY: '0' } as Record<string, string> }));
    const response = await client.callTool({ name: 'spindle_check', arguments: { path: 'story.tw' } });
    expect(response.isError).not.toBe(true);
    const text = (response.content as { text: string }[])[0].text;
    expect(text.length).toBeLessThan(200_000);
    const errors = JSON.parse(text).filter((d: { code: string }) => d.code === 'SP109');
    expect(errors).toHaveLength(200);
    expect(errors[0]).toMatchObject({ line: 5, column: 1, severity: 'error' });
    expect(errors[199]).toMatchObject({ line: 204, severity: 'error' });
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('spindle_check');
  } finally { await client.close(); }
}, 30_000);
