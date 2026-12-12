import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { checkProject } from '../../src/mcp/server.js';
import { buildDist, type DistBuild } from './support/dist-build.js';

let dist: DistBuild;
let directory: string;
beforeAll(() => { dist = buildDist(); }, 60_000);
afterAll(() => dist?.dispose());
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'spindle-check-regression-'));
  write('package.json', '{}');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));
function write(file: string, text: string) {
  const path = join(directory, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
async function connect() {
  const client = new Client({ name: 'check-regression', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [dist.executable, 'mcp'], cwd: directory,
    env: { ...process.env } as Record<string, string>, stderr: 'ignore' }));
  return client;
}

it.each(['a.tw', 'chapters', 'chapters/*.tw'].flatMap(selector => [false, true].map(foreign => ({ selector, foreign }))))(
  'uses complete StoryData for CLI and MCP $selector, foreign=$foreign (#389)', async ({ selector, foreign }) => {
    const file = selector === 'a.tw' ? selector : 'chapters/a.tw';
    write(file, `:: StoryData\n{"format":"${foreign ? 'Spindle' : 'SugarCube'}"}\n:: Start\n{$missing}\n`);
    write('z.tw', `:: StoryData\n{"format":"${foreign ? 'SugarCube' : 'Spindle'}"}\n:: StoryVariables\n`);
    write('unselected.tw', ':: Other\n{$otherMissing}\n');
    const result = await checkProject(selector, undefined, directory);
    const whole = await checkProject('.', undefined, directory);
    if (foreign) {
      expect(result).toEqual({ results: [], skipped: 'Skipped: story format is SugarCube, not Spindle' });
      expect(whole).toEqual(result);
    } else {
      expect(result.skipped).toBeUndefined();
      expect(result.results).toEqual([expect.objectContaining({ file, code: 'SP200', message: 'Undeclared variable: $missing' })]);
      expect(whole.results).toEqual(expect.arrayContaining(result.results));
    }
    const cli = spawnSync(process.execPath, [dist.executable, 'check', selector, '--format', 'json'], {
      cwd: directory, encoding: 'utf8',
    });
    expect(cli.status, cli.stderr + cli.stdout).toBe(foreign ? 0 : 1);
    const files = JSON.parse(cli.stdout).files;
    expect(files).toHaveLength(foreign ? 0 : 1);
    if (!foreign) expect(files[0].diagnostics).toEqual([expect.objectContaining({ code: 'SP200' })]);
    const client = await connect();
    try {
      const response = await client.callTool({ name: 'spindle_check', arguments: { path: selector } });
      expect(response.isError).not.toBe(true);
      const text = (response.content as { text: string }[]).map(c => c.text).join('\n');
      expect(text).toContain(foreign ? 'Skipped: story format is SugarCube' : 'Undeclared variable: $missing');
      expect(text).not.toContain('$otherMissing');
    } finally { await client.close(); }
  },
);

it('returns all child diagnostics over a real MCP connection without amplification (#390)', async () => {
  write('spindle.config.json', JSON.stringify({ macros: { box: { container: true,
    children: [{ name: 'x'.repeat(32768), min: 1 }] } } }));
  write('story.tw', ':: StoryVariables\n:: Code [script]\nStory.defineMacro({name:"box",block:true,render(){return null;}});\n'
    + ':: Start\n' + '{box}{/box}\n'.repeat(1024));
  const client = await connect();
  try {
    const response = await client.callTool({ name: 'spindle_check', arguments: { path: 'story.tw' } });
    expect(response.isError).not.toBe(true);
    const text = (response.content as { text: string }[])[0].text;
    expect(text.length).toBeLessThan(500_000);
    expect(JSON.parse(text).filter((d: { code: string }) => d.code === 'SP115')).toHaveLength(1024);
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('spindle_check');
  } finally { await client.close(); }
});
