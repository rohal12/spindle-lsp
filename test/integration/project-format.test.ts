import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openPlaySession, resolveStoryHtml } from '@rohal12/spindle/play';
import { checkFormatting, formatFiles } from '../../src/mcp/server.js';
import { buildDist, type DistBuild } from './support/dist-build.js';

let dist: DistBuild;
let directory: string;
beforeAll(() => { dist = buildDist(); });
afterAll(() => dist?.dispose());
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'spindle-project-format-'));
  writeFileSync(join(directory, 'package.json'), '{}');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const inline = 'Story.defineMacro({name:"if",render(){return "x";}});';
const metadata = ':: StoryTitle\nProject formatting\n:: StoryData\n'
  + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n:: StoryVariables\n';

async function formatBatch(entrypoint: string, selector = '.'): Promise<void> {
  if (entrypoint === 'cli') {
    const path = selector === '.' ? directory : selector;
    for (const args of [['format', path], ['format', '--check', path]]) {
      const result = spawnSync(process.execPath, [dist.executable, ...args], { cwd: directory, encoding: 'utf8' });
      expect(result.status, result.stderr + result.stdout).toBe(0);
    }
    return;
  }
  const client = new Client({ name: 'project-format-regression', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
    env: { ...process.env } as Record<string, string>, stderr: 'ignore',
  }));
  try {
    for (const name of ['spindle_format', 'spindle_format_check']) {
      const result = await client.callTool({ name, arguments: { path: selector } });
      expect(result.isError).not.toBe(true);
      if (name === 'spindle_format_check') {
        expect(JSON.parse((result.content as { text: string }[])[0].text).needsFormatting).toEqual([]);
      }
    }
  } finally { await client.close(); }
}

const definitions = [
  ['script passage', 'macros.tw', `:: Macros [script]\n${inline}\n`],
  ['StoryInit', 'macros.tw', `:: StoryInit\n{do}${inline}{/do}\n`],
  ['JavaScript source', 'macros.js', inline + '\nthrow new Error("Source must not execute during formatting");'],
  ['TypeScript source', 'macros.ts', inline + '\nthrow new Error("Source must not execute during formatting");'],
  ['inline widget', 'macros.tw', ':: Widgets [widget]\n{widget "if"}x{/widget}\n'],
  ['config', 'spindle.config.json', '{"macros":{"if":{"container":false}}}'],
] as const;

it.each(['cli', 'mcp'].flatMap(entrypoint => definitions.map(([label, file, definition]) => ({
  entrypoint, label, file, definition,
}))))('uses $label from another file through $entrypoint (#354)', async ({ entrypoint, file, definition }) => {
  writeFileSync(join(directory, file), definition);
  const body = '{if}\n'.repeat(1000) + 'tail\n';
  const source = metadata + ':: Start\n' + body;
  const story = join(directory, 'story.tw');
  writeFileSync(story, source);

  // Both exported MCP functions must agree even before any formatting writes.
  expect((await checkFormatting('.', directory)).needsFormatting).not.toContain('story.tw');
  expect(readFileSync(story, 'utf8')).toBe(source);
  await formatBatch(entrypoint);
  const output = readFileSync(story, 'utf8');
  expect(output).toBe(source);
  expect(output.length).toBeLessThan(source.length + 100);
  expect((await formatFiles('.', directory)).formatted).toBe(0);
});

it.each(['cli', 'mcp'].flatMap(entrypoint => definitions.map(([label, file, definition]) => ({
  entrypoint, label, file, definition,
}))))('uses unselected sibling $label through $entrypoint (#372)', async ({ entrypoint, file, definition }) => {
  writeFileSync(join(directory, file), definition);
  const source = metadata + ':: Start\n' + '{if}\n'.repeat(1000) + 'tail\n';
  const story = join(directory, 'story.tw');
  writeFileSync(story, source);

  expect((await checkFormatting('story.tw', directory)).needsFormatting).toEqual([]);
  await formatBatch(entrypoint, 'story.tw');
  expect(readFileSync(story, 'utf8')).toBe(source);
  expect(readFileSync(story, 'utf8').length).toBeLessThan(source.length + 100);
  expect(await formatFiles('story.tw', directory)).toMatchObject({ formatted: 0, unchanged: 1 });
  expect(readFileSync(join(directory, file), 'utf8')).toBe(definition);
});

it.each(['cli', 'mcp'])('retains effective source order and block widgets through %s (#354)', async entrypoint => {
  writeFileSync(join(directory, 'a.tw'), ':: First [script]\nStory.defineMacro({name:"if",block:true,render(){}});\n');
  writeFileSync(join(directory, 'z.tw'), `:: Last [script]\n${inline}\n`);
  writeFileSync(join(directory, 'widgets.tw'), ':: Widgets [widget]\n{widget "Box"}{@children}{/widget}\n');
  const source = ':: Start\n{if}\n{Box}\ntext\n{/Box}\n{button "Go"}\ntext\n{/button}\n';
  const expected = source.replaceAll('\ntext\n', '\n  text\n');
  writeFileSync(join(directory, 'story.tw'), source);
  await formatBatch(entrypoint);
  expect(readFileSync(join(directory, 'story.tw'), 'utf8')).toBe(expected);

  // A later container definition must also replace an earlier inline role.
  writeFileSync(join(directory, 'a.tw'), `:: First [script]\n${inline}\n`);
  writeFileSync(join(directory, 'z.tw'), ':: Last [script]\nStory.defineMacro({name:"if",block:true,render(){}});\n');
  writeFileSync(join(directory, 'story.tw'), ':: Start\n{if true}\ntext\n{/if}\n');
  await formatBatch(entrypoint);
  expect(readFileSync(join(directory, 'story.tw'), 'utf8')).toBe(':: Start\n{if true}\n  text\n{/if}\n');
});

it.each(['cli', 'mcp'])('loads ordered project context for a nested subset through %s (#372)', async entrypoint => {
  mkdirSync(join(directory, 'chapters'));
  const earlier = ':: Earlier [script]\nStory.defineMacro({name:"if",block:true,render(){}});\n';
  const later = `:: Later [script]\n${inline}\n`;
  writeFileSync(join(directory, 'a.tw'), earlier);
  writeFileSync(join(directory, 'z.twee'), later);
  const excluded = ':: Ignored [script]\nStory.defineMacro({name:"if",block:true,render(){}});\n';
  for (const name of ['node_modules', 'dist', 'build', '.hidden']) {
    mkdirSync(join(directory, name));
    writeFileSync(join(directory, name, 'macros.tw'), excluded);
  }
  symlinkSync(join(directory, 'a.tw'), join(directory, 'zz-linked.tw'));
  const story = join(directory, 'chapters', 'story.tw');
  const source = ':: Start\n{if}\n{if}\ntail\n';
  writeFileSync(story, source.replace('tail\n', 'tail   \n'));
  expect((await checkFormatting('chapters/*.tw', directory)).needsFormatting).toEqual(['chapters/story.tw']);
  await formatBatch(entrypoint, 'chapters/*.tw');
  expect(readFileSync(story, 'utf8')).toBe(source);
  expect(readFileSync(join(directory, 'a.tw'), 'utf8')).toBe(earlier);
  expect(readFileSync(join(directory, 'z.twee'), 'utf8')).toBe(later);

  // A later sibling container must also override an inline definition in the selected file.
  writeFileSync(story, `:: Local [script]\n${inline}\n:: Start\n{if true}\ntext\n{/if}\n`);
  writeFileSync(join(directory, 'z.twee'), excluded);
  expect((await checkFormatting('chapters/*.tw', directory)).needsFormatting).toEqual(['chapters/story.tw']);
  expect((await formatFiles('chapters/*.tw', directory)).files).toEqual(['chapters/story.tw']);
  expect(readFileSync(story, 'utf8')).toContain(':: Start\n{if true}\n  text\n{/if}\n');
  expect(readFileSync(join(directory, 'z.twee'), 'utf8')).toBe(excluded);
});

it.each(['cli', 'mcp'])('formats a deeply nested file with the ancestor config through %s (#407)', async entrypoint => {
  const nested = join(...Array(12).fill('chapter'));
  mkdirSync(join(directory, nested), { recursive: true });
  writeFileSync(join(directory, 'spindle.config.json'), '{"macros":{"if":{"container":false}}}');
  const selector = join(nested, 'story.tw');
  const story = join(directory, selector);
  const source = ':: Start\n{if}\n{if}\ntail\n';
  writeFileSync(story, source.replace('tail\n', 'tail   \n'));

  await formatBatch(entrypoint, selector);
  expect(readFileSync(story, 'utf8')).toBe(source);
});

it('preserves the public runtime result for the two-file override (#354)', async () => {
  writeFileSync(join(directory, 'macros.tw'), `:: Macros [script]\n${inline}\n`);
  writeFileSync(join(directory, 'story.tw'), metadata + ':: Start\n{if}\n{if}\n{if}\ntail\n');
  for (const formatted of [false, true]) {
    if (formatted) await formatBatch('cli');
    const { html } = await resolveStoryHtml({ path: directory });
    const play = await openPlaySession({ html, trusted: true });
    try {
      const observation = await play.observe();
      expect(observation.errors).toEqual([]);
      expect(observation.text).toBe('x x x tail');
    } finally { await play.close(); }
  }
});
