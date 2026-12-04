import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Observation } from '@rohal12/spindle/play';
import { buildDist, type DistBuild } from './support/dist-build.js';

let dist: DistBuild;
beforeAll(() => { dist = buildDist(); }, 60_000);
afterAll(() => dist?.dispose());

it('returns every configured-parent error over stock MCP stdio and keeps the connection open (#366)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spindle-parent-stdio-'));
  const client = new Client({ name: 'test', version: '0' });
  const count = 1000;
  writeFileSync(join(directory, 'package.json'), '{}');
  writeFileSync(join(directory, 'spindle.config.json'), JSON.stringify({
    macros: { restricted: { parents: Array.from({ length: count }, (_, i) => `AllowedParent${i}`) } },
  }));
  writeFileSync(join(directory, 'story.twee'), ':: StoryVariables\n:: Code [script]\n'
    + 'Story.defineMacro({name:"restricted",render(){return "Hello";}});\n'
    + ':: Start\n' + '{restricted}\n'.repeat(count));
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory, stderr: 'pipe',
    }));
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'story.twee' } });
    expect(result.isError).not.toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const diagnostics = JSON.parse(content[0].text) as Array<{ code: string; line: number }>;
    expect(diagnostics.filter(d => d.code === 'SP107').map(d => d.line))
      .toEqual(Array.from({ length: count }, (_, i) => 5 + i));
    expect(JSON.stringify(result).length).toBeLessThan(500_000);
    expect((await client.listTools()).tools.some(tool => tool.name === 'spindle_check')).toBe(true);
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('returns every repeated include warning over stock MCP stdio and keeps the connection open (#359)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spindle-check-stdio-'));
  const client = new Client({ name: 'test', version: '0' });
  const count = 1000;
  writeFileSync(join(directory, 'package.json'), '{}');
  writeFileSync(join(directory, 'story.twee'), ':: StoryVariables\n:: W [widget]\n'
    + Array.from({ length: count }, (_, i) => `{widget "LongWidgetName${i}"}Hi{/widget}\n`).join('')
    + ':: Start\n' + '{include "W"}\n'.repeat(count));
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory, stderr: 'pipe',
    }));
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'story.twee' } });
    expect(result.isError).not.toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const diagnostics = JSON.parse(content[0].text) as Array<{ code: string; line: number }>;
    expect(diagnostics.filter(d => d.code === 'SP302').map(d => d.line))
      .toEqual(Array.from({ length: count }, (_, i) => count + 4 + i));
    expect(diagnostics.filter(d => d.code === 'SP303')).toHaveLength(count);
    expect(JSON.stringify(result).length).toBeLessThan(1_500_000);
    expect((await client.listTools()).tools.some(tool => tool.name === 'spindle_check')).toBe(true);
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('returns usable long action ids over stdio without padding expansion (#350)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spindle-play-stdio-'));
  const client = new Client({ name: 'test', version: '0' });
  const id = 'x'.repeat(30_000);
  const links = Array.from({ length: 1000 }, (_, i) =>
    `{#${i === 0 ? id : `a${i}`} link "Go" "Done"}{/link}`,
  ).join(' ');
  writeFileSync(join(directory, 'story.twee'),
    ':: StoryTitle\nPadding\n:: StoryData\n'
    + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n'
    + `:: StoryVariables\n:: Start\n${links}\n:: Done\nFinished\n`,
  );
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
      env: { ...process.env, SPINDLE_LSP_TRUSTED_PLAY: '1' } as Record<string, string>, stderr: 'pipe',
    }));
    const started = await client.callTool({ name: 'spindle_play_start', arguments: { story: 'story.twee' } });
    expect(started.isError, JSON.stringify(started.content)).not.toBe(true);
    expect(JSON.stringify(started).length).toBeLessThan(250_000);
    const { session, observation } = started.structuredContent as { session: string; observation: Observation };
    expect(observation.errors).toEqual([]);
    expect(observation.actions).toHaveLength(1000);
    expect(observation.actions[0].id).toBe(id);
    for (const name of ['spindle_play_observe', 'spindle_play_goto']) {
      const result = await client.callTool({ name, arguments: { session, passage: 'Start' } });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result).length).toBeLessThan(250_000);
      expect((result.structuredContent as unknown as Observation).actions[0].id).toBe(id);
    }
    const stepped = await client.callTool({ name: 'spindle_play_step', arguments: { session, action: id } });
    expect(stepped.isError).not.toBe(true);
    expect((stepped.structuredContent as unknown as Observation).text).toBe('Finished');
    const stopped = await client.callTool({ name: 'spindle_play_stop', arguments: { session } });
    expect(stopped.isError).not.toBe(true);
  } finally {
    await client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
