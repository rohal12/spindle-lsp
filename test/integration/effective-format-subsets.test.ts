import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseTwee, StoryBuilder } from '@rohal12/twee-ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { checkFormatting, formatFiles } from '../../src/mcp/server.js';
import { buildProjectFormatContext } from '../../src/plugins/format.js';
import { buildDist, type DistBuild } from './support/dist-build.js';

let dist: DistBuild;
let directory: string;
beforeAll(() => { dist = buildDist(); }, 60_000);
afterAll(() => dist?.dispose());
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'spindle-effective-format-'));
  writeFileSync(join(directory, 'package.json'), '{}');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const metadata = (format: string, version = '0.60.0') =>
  `:: StoryData\n${JSON.stringify({ format, 'format-version': version })}\n`;
const skipped = 'Skipped: story format is SugarCube, not Spindle';

it.each([' \t', '\u00a0', '\u0085'])('protects foreign literals across CLI and MCP with StoryData whitespace %j (#386)', async space => {
  const file = join(directory, 'story.tw');
  const source = `:: StoryData\n${space}{"format":"SugarCube"}${space}\n:: Start\n<<print \`a\n   b\`>>\n`;
  writeFileSync(file, source);
  const builder = new StoryBuilder();
  for (const passage of parseTwee(source).passages) builder.add(passage, []);
  expect(builder.build().twine2.format).toBe('SugarCube');
  for (const check of [true, false]) {
    const result = spawnSync(process.execPath, [dist.executable, 'format', ...(check ? ['--check'] : []), file], {
      cwd: directory, encoding: 'utf8',
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).toContain(skipped);
    expect(readFileSync(file, 'utf8')).toBe(source);
  }
  expect(await checkFormatting('story.tw', directory)).toEqual({ needsFormatting: [], alreadyFormatted: [], skipped });
  expect(await formatFiles('story.tw', directory)).toEqual({ formatted: 0, unchanged: 0, files: [], skipped });
  const client = new Client({ name: 'storydata-whitespace-regression', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
    env: { ...process.env } as Record<string, string>, stderr: 'ignore',
  }));
  try {
    for (const name of ['spindle_format_check', 'spindle_format', 'spindle_check']) {
      const result = await client.callTool({ name, arguments: { path: 'story.tw' } });
      expect(result.isError).not.toBe(true);
      expect((result.content as { text: string }[]).map(c => c.text).join('\n')).toContain(skipped);
      expect(readFileSync(file, 'utf8')).toBe(source);
    }
  } finally { await client.close(); }
});

it.each(['cli', 'mcp', 'api'].flatMap(entrypoint =>
  ['a.tw', 'chapters/*.tw', 'chapters'].flatMap(selector =>
    [false, true].map(foreign => ({ entrypoint, selector, foreign }))),
))('uses effective StoryData via $entrypoint for $selector, foreign=$foreign (#381)', async ({ entrypoint, selector, foreign }) => {
  const relative = selector === 'a.tw' ? selector : 'chapters/a.tw';
  const file = join(directory, relative);
  mkdirSync(join(file, '..'), { recursive: true });
  const source = metadata(foreign ? 'Spindle' : 'SugarCube')
    + (foreign ? ':: Start\n<<print `a\n   b`>>\n' : ':: Start   \n{if true}\ntext\n{/if}\n');
  const effective = '\ufeff' + metadata(foreign ? 'SugarCube' : 'Spindle');
  writeFileSync(file, source);
  writeFileSync(join(directory, 'z.twee'), effective);

  // The public compiler, rather than a competing metadata decoder, is the oracle.
  const builder = new StoryBuilder();
  for (const text of [source, effective]) {
    for (const passage of parseTwee(text).passages) builder.add(passage, []);
  }
  expect(builder.build().twine2.format).toBe(foreign ? 'SugarCube' : 'Spindle');

  const expected = foreign ? source : source.replace('Start   ', 'Start').replace('\ntext\n', '\n  text\n');
  if (entrypoint === 'cli') {
    for (const check of [true, false, true]) {
      const args = ['format', ...(check ? ['--check'] : []), selector];
      const result = spawnSync(process.execPath, [dist.executable, ...args], { cwd: directory, encoding: 'utf8' });
      const pending = check && !foreign && readFileSync(file, 'utf8') !== expected;
      expect(result.status, result.stderr + result.stdout).toBe(pending ? 1 : 0);
      if (foreign) expect(result.stderr).toContain(skipped);
      if (pending) expect(result.stdout).toContain(relative);
    }
  } else if (entrypoint === 'api') {
    expect(await checkFormatting(selector, directory)).toEqual(foreign
      ? { needsFormatting: [], alreadyFormatted: [], skipped }
      : { needsFormatting: [relative], alreadyFormatted: [] });
    expect(readFileSync(file, 'utf8')).toBe(source);
    expect(await formatFiles(selector, directory)).toEqual(foreign
      ? { formatted: 0, unchanged: 0, files: [], skipped }
      : { formatted: 1, unchanged: 0, files: [relative] });
  } else {
    const client = new Client({ name: 'effective-format-regression', version: '0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [dist.executable, 'mcp'], cwd: directory,
      env: { ...process.env } as Record<string, string>, stderr: 'ignore',
    }));
    try {
      for (const name of ['spindle_format_check', 'spindle_format']) {
        const result = await client.callTool({ name, arguments: { path: selector } });
        expect(result.isError).not.toBe(true);
        const content = result.content as { text: string }[];
        const data = JSON.parse(content[0].text);
        if (foreign) expect(content.map(c => c.text).join('\n')).toContain(skipped);
        if (name === 'spindle_format_check') {
          expect(data.needsFormatting).toEqual(foreign ? [] : [relative]);
          expect(readFileSync(file, 'utf8')).toBe(source);
        } else expect(data.files).toEqual(foreign ? [] : [relative]);
      }
    } finally { await client.close(); }
  }
  expect(readFileSync(file, 'utf8')).toBe(expected);
  expect(readFileSync(join(directory, 'z.twee'), 'utf8')).toBe(effective);
});

it('shares ordered explicit snapshots across the format gate, target and macro roles (#381)', async () => {
  const file = join(directory, 'z.tw');
  writeFileSync(file, metadata('SugarCube', '0.1.0'));
  writeFileSync(join(directory, 'a.tw'), metadata('SugarCube', '0.2.0'));
  const snapshot = metadata('Spindle', '0.60.1') + ':: Macros [script]\n'
    + 'Story.defineMacro({name:"if",render(){return "inline";}});\n';
  const contents = new Map([[pathToFileURL(file).href, snapshot]]);
  const context = await buildProjectFormatContext([file], contents);
  expect(context.format).toEqual({ name: 'Spindle', isSpindle: true });
  expect(context.target).toMatchObject({ version: '0.60.1', source: 'story-data', supported: true });
  expect(context.isBlock('if')).toBe(false);
  expect([...contents.values()]).toEqual([snapshot]);
  expect(readFileSync(file, 'utf8')).toBe(metadata('SugarCube', '0.1.0'));
});

it('ignores excluded or linked replacements and respects source order beyond ten files (#381)', async () => {
  const file = join(directory, 'a.tw');
  writeFileSync(file, metadata('SugarCube'));
  for (let i = 0; i < 12; i++) writeFileSync(join(directory, `m${i}.tw`), metadata('SugarCube'));
  writeFileSync(join(directory, 'z.tw'), ':: StoryData\n{}\n');
  for (const name of ['node_modules', 'dist', 'build', '.hidden']) {
    mkdirSync(join(directory, name));
    writeFileSync(join(directory, name, 'zz.tw'), metadata('SugarCube'));
  }
  symlinkSync(file, join(directory, 'zz-linked.tw'));
  const contents = new Map([[pathToFileURL(file).href, readFileSync(file, 'utf8')]]);
  const context = await buildProjectFormatContext([file], contents);
  expect(context.format).toEqual({ name: undefined, isSpindle: true });
  expect(context.target.source).toBe('default');
});

it.each(['cli', 'api'].flatMap(entrypoint => ['0.50.0', '0.60.3'].map(version => ({ entrypoint, version }))))(
  'resolves the installed version beside the selected files with ancestor config via $entrypoint, version=$version',
  async ({ entrypoint, version }) => {
    writeFileSync(join(directory, 'spindle.config.json'), JSON.stringify({ macros: { if: { container: false } } }));
    const chapter = join(directory, 'chapter');
    for (const [root, installed] of [[directory, version === '0.50.0' ? '0.60.3' : '0.50.0'], [chapter, version]]) {
      const pkg = join(root, 'node_modules', '@rohal12', 'spindle');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { '@rohal12/spindle': installed } }));
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@rohal12/spindle', version: installed }));
    }
    const file = join(chapter, 'story.tw');
    const source = metadata('Spindle') + ':: Start   \n{if true}\ntext\n{/if}\n';
    writeFileSync(file, source);
    const warning = `Spindle ${version} is older than 0.60.0`;
    if (entrypoint === 'cli') {
      for (const check of [true, false]) {
        const result = spawnSync(process.execPath, [dist.executable, 'format', ...(check ? ['--check'] : []), file], {
          cwd: directory, encoding: 'utf8',
        });
        expect(result.status, result.stderr + result.stdout).toBe(check ? 1 : 0);
        expect(result.stderr.includes(warning)).toBe(version === '0.50.0');
        if (version === '0.60.3') expect(result.stderr).not.toContain('older than');
        if (check) expect(readFileSync(file, 'utf8')).toBe(source);
      }
    } else {
      for (const run of [checkFormatting, formatFiles]) {
        const result = await run(file, directory);
        if (version === '0.50.0') expect(result.warning).toContain(warning);
        else expect(result.warning).toBeUndefined();
      }
    }
    expect(readFileSync(file, 'utf8')).toBe(source.replace('Start   ', 'Start'));
  },
);
