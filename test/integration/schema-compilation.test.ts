import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildDist, type DistBuild } from './support/dist-build.js';

let dist: DistBuild;
beforeAll(() => { dist = buildDist(); });
afterAll(() => dist?.dispose());

it('keeps MCP responsive while checking many calls with a large unchanged schema (#403)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spindle-schema-compilation-'));
  const client = new Client({ name: 'schema-compilation-regression', version: '0' });
  try {
    writeFileSync(join(directory, 'package.json'), '{}');
    writeFileSync(join(directory, 'spindle.config.json'), JSON.stringify({
      macros: { demo: { parameters: [JSON.stringify('A'.repeat(2_000_000))] } },
    }));
    writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n:: Code [script]\n'
      + 'Story.defineMacro({name:"demo",render(){return null;}});\n:: Start\n' + '{demo "bad"}\n'.repeat(4000));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [dist.executable, 'mcp'], cwd: directory, stderr: 'ignore',
      env: { ...process.env, SPINDLE_LSP_TRUSTED_PLAY: '0' } as Record<string, string> }));
    const started = performance.now();
    const checking = client.callTool({ name: 'spindle_check', arguments: { path: 'story.tw' } });
    // Let file/config loading start before sending an independent request.
    await new Promise(resolve => setTimeout(resolve, 300));
    const listing = performance.now();
    const [response, tools] = await Promise.all([checking, client.listTools().then(result => {
      expect(performance.now() - listing).toBeLessThan(5000);
      return result;
    })]);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(tools.tools.map(tool => tool.name)).toContain('spindle_check');
    expect(response.isError).not.toBe(true);
    const errors = JSON.parse((response.content as { text: string }[])[0].text);
    expect(errors).toHaveLength(4000);
    expect(errors.every((error: { code: string }) => error.code === 'SP109')).toBe(true);
    expect(errors[0]).toMatchObject({ line: 5, column: 1 });
    expect(errors[3999]).toMatchObject({ line: 4004, column: 1 });
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
