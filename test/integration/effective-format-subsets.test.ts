import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compile, loadConfig, parseTwee, StoryBuilder } from '@rohal12/twee-ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { checkFormatting, formatFiles } from '../../src/mcp/server.js';
import { findProjectRoot } from '../../src/core/workspace/macro-sources.js';
import { createBatchWorkspace } from '../../src/core/workspace/batch-workspace.js';
import { computeCodeLenses } from '../../src/plugins/code-lens.js';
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

function cliFrom(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [dist.executable, ...args], { cwd, encoding: 'utf8' });
}

function cli(...args: string[]) {
  return cliFrom(directory, ...args);
}

async function withMcp(run: (client: Client) => Promise<void>, nodeArgs: string[] = [], env = process.env): Promise<void> {
  const client = new Client({ name: 'batch-workspace-regression', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [...nodeArgs, dist.executable, 'mcp'], cwd: directory,
    env: { ...env } as Record<string, string>, stderr: 'ignore',
  }));
  try { await run(client); } finally { await client.close(); }
}

it('uses compiler-selected Twee context and resolves script aliases without rewriting tags (#468, #469)', async () => {
  mkdirSync(join(directory, 'src'));
  const selected = 'src/story.tw';
  writeFileSync(join(directory, selected), '::  Start\n{customHello}\n{unknownMacro}\n');
  writeFileSync(join(directory, 'src/meta.tw'), metadata('Spindle'));
  writeFileSync(join(directory, 'z-draft.tw'), metadata('SugarCube'));
  writeFileSync(join(directory, 'src/z-excluded.tw'), metadata('SugarCube'));
  const library = ':: Code [library]\nStory.defineMacro({name:"customHello",render(){return "hello";}});\n';
  writeFileSync(join(directory, 'src/library.tw'), library);
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({
    sources: ['src'], exclude: ['**/z-excluded.tw'], tagAliases: { library: 'script' },
  }));
  const config = loadConfig(directory)!;
  const compiled = await compile({ ...config, sources: config.sources!, outputMode: 'twee3' });
  expect(compiled.story.twine2.format).toBe('Spindle');
  expect(compiled.story.passages.find(p => p.name === 'Code')?.tags).toEqual(['library', 'script']);

  const cliResult = cli('check', '--format=json', selected);
  expect(cliResult.stdout).toContain('Unknown macro {unknownMacro}.');
  expect(cliResult.stdout).not.toContain('Unknown macro {customHello}.');
  expect(await checkFormatting(selected, directory)).toEqual({
    needsFormatting: [selected], alreadyFormatted: [],
  });
  expect(await checkFormatting('src/library.tw', directory)).toMatchObject({ needsFormatting: ['src/library.tw'] });
  await formatFiles('src/library.tw', directory);
  const formatted = readFileSync(join(directory, 'src/library.tw'), 'utf8');
  expect(formatted).toContain(':: Code [library]');
  expect(formatted).toMatch(/name: ["']customHello["']/);
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: selected } });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('Unknown macro {unknownMacro}.');
    expect(JSON.stringify(result.content)).not.toContain('Unknown macro {customHello}.');
  });
});

it('excludes configured Twee output from directory and glob selections (#597)', async () => {
  mkdirSync(join(directory, 'src'));
  const source = '::  Start\n';
  const generated = '::  OldStart\n';
  writeFileSync(join(directory, 'src/story.tw'), source);
  writeFileSync(join(directory, 'compiled.twee'), generated);
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["src"],"output":"compiled.twee"}');
  expect(cli('check', '.')).toMatchObject({ status: 0 });
  const pattern = '**/*.{tw,twee}';
  expect(await checkFormatting(pattern, directory)).toEqual({
    needsFormatting: [join('src', 'story.tw')], alreadyFormatted: [],
  });
  expect(cli('format', pattern)).toMatchObject({ status: 0 });
  expect(readFileSync(join(directory, 'src/story.tw'), 'utf8')).toBe(':: Start\n');
  expect(readFileSync(join(directory, 'compiled.twee'), 'utf8')).toBe(generated);
  expect(await checkFormatting('compiled.twee', directory)).toMatchObject({ needsFormatting: ['compiled.twee'] });
});

it('keeps compiler-selected sources in a separate project even when they serve as invoking project output (#597)', async () => {
  mkdirSync(join(directory, 'consumer'));
  writeFileSync(join(directory, 'story.tw'), ':: Start\n');
  writeFileSync(join(directory, 'consumer/story.tw'), '::  Start\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw"],"output":"consumer/story.tw"}');
  writeFileSync(join(directory, 'consumer/twee-ts.config.json'), '{"sources":["story.tw"]}');
  for (const selection of ['consumer', 'consumer/*.tw']) {
    expect(await checkFormatting(selection, directory)).toEqual({
      needsFormatting: [join('consumer', 'story.tw')], alreadyFormatted: [],
    });
  }
});

it('keeps invoking compiler sources that a nested project excludes (#623)', async () => {
  mkdirSync(join(directory, 'chapter'));
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["chapter/story.tw"]}');
  writeFileSync(join(directory, 'chapter/twee-ts.config.json'), '{"exclude":["story.tw"]}');
  writeFileSync(join(directory, 'chapter/story.tw'), '::  Start\n{unknownMacro}\n');
  for (const selection of ['chapter', 'chapter/*.tw']) {
    expect(cli('check', '--format=json', selection).stdout).toContain('SP100');
    expect(await checkFormatting(selection, directory)).toMatchObject({ needsFormatting: [join('chapter', 'story.tw')] });
  }
});

it('excludes generated StoryData from batch context when the config leaves sources implicit (#597)', async () => {
  const story = '::  Start\n';
  const generated = metadata('SugarCube');
  writeFileSync(join(directory, 'story.tw'), story);
  writeFileSync(join(directory, 'compiled.twee'), generated);
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"output":"compiled.twee"}');
  for (const selection of [[], ['.'], ['*.tw*']]) {
    const result = cli('format', '--check', ...selection);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('1 file would be reformatted');
    expect(result.stdout).toContain('story.tw');
  }
  expect(await formatFiles('.', directory)).toMatchObject({ formatted: 1 });
  expect(readFileSync(join(directory, 'compiled.twee'), 'utf8')).toBe(generated);
});

it('uses compiler excludes with a default source directory (#609)', async () => {
  const story = metadata('SugarCube') + '::  Start\n';
  writeFileSync(join(directory, 'story.tw'), story);
  writeFileSync(join(directory, 'z-draft.tw'), metadata('Spindle'));
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"exclude":["z-draft.tw"]}');
  const compiled = await compile({ ...loadConfig(directory), sources: [directory], outputMode: 'twee3' });
  expect(compiled.story.twine2.format).toBe('SugarCube');
  for (const selection of [[], ['story.tw'], ['.'], ['*.tw']]) {
    const result = cli('format', '--check', ...selection);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(skipped);
  }
});

it.each(['nested', 'dist'])('keeps %s out of implicit compiler context (#609)', folder => {
  const nested = join(directory, folder);
  mkdirSync(nested);
  if (folder === 'nested') writeFileSync(join(nested, 'package.json'), '{}');
  writeFileSync(join(nested, 'z-foreign.tw'), metadata('SugarCube') + '::  Start\n');
  writeFileSync(join(directory, 'story.tw'), metadata('Spindle') + '::  Start\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"exclude":["draft.tw"]}');
  for (const selection of [[], ['story.tw']]) {
    const result = cli('format', '--check', ...selection);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('story.tw');
    expect(result.stderr).not.toContain(skipped);
  }
  expect(cli('format', '--check', `${folder}/z-foreign.tw`).stderr).toContain(skipped);
});

it.each(['utf16le', 'utf16be'])('discovers compiler-selected macros in %s JavaScript (#610)', async encoding => {
  writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n:: Start\n{hello}\n');
  const bytes = Buffer.from('\uFEFFStory.defineMacro({name:"hello",render(){return "Hello";}});', 'utf16le');
  writeFileSync(join(directory, 'macro.js'), encoding === 'utf16be' ? bytes.swap16() : bytes);
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","macro.js"]}');
  const result = cli('check', '--format=json', 'story.tw');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('Unknown macro {hello}');
});

it('checks Windows-1252 JavaScript directly and discovers its macros in selected stories (#676)', async () => {
  writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n:: Start\n{hello}\n');
  writeFileSync(join(directory, 'macro.js'), '/* Café */\nStory.defineMacro({name:"hello",render(){return "Hello";}});', 'latin1');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","macro.js"]}');
  for (const path of ['macro.js', 'story.tw']) {
    const result = cli('check', '--format=json', path);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ files: [] });
  }
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'story.tw' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual([]);
  });
});

it.each(['utf16le', 'utf16be'])('checks compiler-selected %s stories and includes them in subset context (#666)', async encoding => {
  const bytes = Buffer.from('\uFEFF:: StoryVariables\r\n:: Hall\r\n{unknownMacro}\r\n', 'utf16le');
  writeFileSync(join(directory, 'hall.tw'), encoding === 'utf16be' ? bytes.swap16() : bytes);
  writeFileSync(join(directory, 'story.tw'), ':: Start\n[[Hall]]\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","hall.tw"]}');
  for (const files of [[], ['hall.tw']]) {
    const result = cli('check', '--format=json', ...files);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Unknown macro {unknownMacro}.');
    expect(result.stdout).not.toContain('SP300');
  }
  const subset = cli('check', '--format=json', 'story.tw');
  expect(subset.status, subset.stderr).toBe(0);
  expect(subset.stdout).not.toContain('SP300');
  const format = cli('format', '--check', 'story.tw');
  expect(format.status, format.stderr).toBe(0);
  expect(cli('format', '--check', 'hall.tw').stderr).toContain('Invalid UTF-8');
  await withMcp(async client => {
    const check = (path: string) => client.callTool({ name: 'spindle_check', arguments: { path } });
    const selected = await check('hall.tw');
    expect(selected.isError).toBeFalsy();
    expect(JSON.stringify(selected.content)).toContain('SP100');
    const sibling = await check('story.tw');
    expect(sibling.isError).toBeFalsy();
    expect(JSON.stringify(sibling.content)).not.toContain('SP300');
  });
});

it('checks compiler-selected Windows-1252 stories using authored coordinates (#669)', async () => {
  const chapter = ':: StoryVariables\r\n:: Café €\r\nCafé € {unknownMacro}\r\n';
  const bytes = Buffer.from(chapter.replaceAll('€', '\x80'), 'latin1');
  writeFileSync(join(directory, 'chapter.tw'), bytes);
  writeFileSync(join(directory, 'story.tw'), ':: Start\n[[Café €]]\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","chapter.tw"]}');
  const compiled = await compile({ sources: [join(directory, 'chapter.tw')], outputMode: 'twee3' });
  expect(compiled.story.passages).toContainEqual(expect.objectContaining({ name: 'Café €', text: 'Café € {unknownMacro}' }));

  for (const paths of [[], ['chapter.tw']]) {
    const result = cli('check', '--format=json', ...paths);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Unknown macro {unknownMacro}.');
    expect(result.stdout).not.toContain('SP300');
  }
  const subset = cli('check', '--format=json', 'story.tw');
  expect(subset.status, subset.stderr).toBe(0);
  expect(subset.stdout).not.toContain('SP300');
  expect(cli('format', 'chapter.tw').stderr).toContain('Invalid UTF-8');
  expect(readFileSync(join(directory, 'chapter.tw'))).toEqual(bytes);

  await withMcp(async client => {
    const check = (path: string) => client.callTool({ name: 'spindle_check', arguments: { path } });
    const selected = await check('chapter.tw');
    expect(selected.isError).toBeFalsy();
    expect(JSON.parse((selected.content as { text: string }[])[0].text))
      .toEqual(expect.arrayContaining([expect.objectContaining({ file: 'chapter.tw', line: 3, column: 8, code: 'SP100' })]));
    const sibling = await check('story.tw');
    expect(sibling.isError).toBeFalsy();
    expect(JSON.stringify(sibling.content)).not.toContain('SP300');
  });
});

it('uses Windows-1252 StoryData when formatting a UTF-8 chapter (#675)', async () => {
  const meta = Buffer.from(metadata('Spindle') + ':: Café\n', 'latin1');
  writeFileSync(join(directory, 'meta.tw'), meta);
  writeFileSync(join(directory, 'story.tw'), '::  Start\n[[Café]]\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["meta.tw","story.tw"]}');
  const result = cli('format', '--check', 'story.tw');
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toContain('story.tw');
  await withMcp(async client => {
    const format = (path: string) => client.callTool({ name: 'spindle_format', arguments: { path } });
    expect((await format('story.tw')).isError).toBeFalsy();
    const rejected = await format('meta.tw');
    expect(rejected.isError).toBeTruthy();
    expect(JSON.stringify(rejected.content)).toContain('Invalid UTF-8');
  });
  expect(readFileSync(join(directory, 'story.tw'), 'utf8')).toBe(':: Start\n[[Café]]\n');
  expect(readFileSync(join(directory, 'meta.tw'))).toEqual(meta);
});

it('skips Windows-1252 Twee 2 files while formatting a mixed compiler batch (#681)', async () => {
  const legacy = Buffer.from(':: Café [widget] <100,200>\n{widget "panel"}{@children}{/widget}\n', 'latin1');
  const story = '::  Start\n{panel}\nChapter\n{/panel}\n';
  const formatted = ':: Start\n{panel}\n  Chapter\n{/panel}\n';
  const storyPath = join(directory, 'story.tw');
  const legacyPath = join(directory, 'legacy.tw2');
  const skipped = 'Skipped Twee 2 sources';
  writeFileSync(legacyPath, legacy);
  writeFileSync(storyPath, story);
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["legacy.tw2","story.tw"]}');

  const checked = cli('format', '--check');
  expect(checked.status, checked.stderr).toBe(1);
  expect(checked.stdout).toContain('story.tw');
  expect(checked.stderr).toContain(skipped);
  expect(readFileSync(storyPath, 'utf8')).toBe(story);
  const written = cli('format');
  expect(written.status, written.stderr).toBe(0);
  expect(written.stderr).toContain(skipped);
  expect(readFileSync(storyPath, 'utf8')).toBe(formatted);
  expect(readFileSync(legacyPath)).toEqual(legacy);

  writeFileSync(storyPath, story);
  await withMcp(async client => {
    const check = await client.callTool({ name: 'spindle_format_check', arguments: {} });
    expect(check.isError).toBeFalsy();
    expect(JSON.stringify(check.content)).toContain(skipped);
    expect(JSON.parse((check.content as { text: string }[])[0].text).needsFormatting).toEqual(['story.tw']);
    expect(readFileSync(storyPath, 'utf8')).toBe(story);
    const write = await client.callTool({ name: 'spindle_format', arguments: {} });
    expect(write.isError).toBeFalsy();
    expect(JSON.stringify(write.content)).toContain(skipped);
  });
  expect(readFileSync(storyPath, 'utf8')).toBe(formatted);
  expect(readFileSync(legacyPath)).toEqual(legacy);
});

it('identifies malformed compiler-selected UTF-16 stories in check errors', async () => {
  const broken = join(directory, 'broken.tw');
  writeFileSync(broken, Buffer.from([0xff, 0xfe, 0x3a]));
  const message = `Invalid UTF-16LE in ${realpathSync.native(broken)}`;
  writeFileSync(join(directory, 'story.tw'), ':: Start\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","broken.tw"]}');
  const selected = cli('check', 'broken.tw');
  expect(selected.status).toBe(2);
  expect(selected.stderr).toContain(message);
  const subset = cli('check', 'story.tw');
  expect(subset.status).toBe(1);
  expect(subset.stderr).toContain(message);
  await withMcp(async client => {
    for (const path of ['broken.tw', 'story.tw']) {
      const result = await client.callTool({ name: 'spindle_check', arguments: { path } });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining(message) }),
      ]));
    }
  });
});

it.each(['utf16le', 'utf16be'])('blocks writes when compiler StoryData is %s (#601)', async encoding => {
  const story = '::  Start\n';
  writeFileSync(join(directory, 'story.tw'), story);
  const meta = Buffer.from('\uFEFF:: StoryTitle\nStory\n\n:: StoryData\n'
    + '{"ifid":"D674C58C-DEFA-4F70-B7A2-27742230C0FC","format":"SugarCube"}\n', 'utf16le');
  writeFileSync(join(directory, 'meta.tw'), encoding === 'utf16be' ? meta.swap16() : meta);
  const sources = ['meta.tw', 'story.tw'];
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({ sources }));
  const compiled = await compile({ sources: sources.map(path => join(directory, path)), outputMode: 'twee3' });
  expect(compiled.story.twine2.format).toBe('SugarCube');
  for (const args of [['--check'], []]) {
    const result = cli('format', ...args, 'story.tw');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('Skipped: story format is SugarCube');
    expect(readFileSync(join(directory, 'story.tw'), 'utf8')).toBe(story);
  }
});

it.each(['SugarCube', 'Spindle'])('gates edits using the compiler-selected %s format (#477)', async name => {
  const formats = join(directory, 'formats');
  const folder = join(formats, 'pinned');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'format.js'), `window.storyFormat(${JSON.stringify({
    name, version: '2.0.0', source: '<html><head></head><body>{{STORY_DATA}}</body></html>',
  })});`);
  const story = join(directory, 'story.tw');
  writeFileSync(story, ':: StoryTitle\nTest\n' + metadata(name === 'Spindle' ? 'SugarCube' : 'Spindle')
    + '::  Start\n{unknownMacro}\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({
    sources: ['story.tw'], formatId: 'pinned', formatPaths: ['formats'],
  }));
  const config = loadConfig(directory)!;
  expect((await compile({ ...config, sources: config.sources!, noRemote: true })).format?.name).toBe(name);
  const checked = cli('check', '--format=json', 'story.tw');
  const formatted = cli('format', '--check', 'story.tw');
  if (name === 'Spindle') {
    expect(checked.stdout).toContain('SP100');
    expect(formatted.stdout).toContain('story.tw');
  } else {
    expect(checked.stderr).toContain(skipped);
    expect(formatted.stderr).toContain(skipped);
  }
});

it('warns about the compiler-selected Spindle version before the installed package (#756)', async () => {
  const folder = join(directory, 'formats/pinned');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'format.js'), `window.storyFormat(${JSON.stringify({
    name: 'Spindle', version: '0.59.0', source: '<html><head></head><body>{{STORY_DATA}}</body></html>',
  })});`);
  const installed = join(directory, 'node_modules/@rohal12/spindle');
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, 'package.json'), '{"version":"0.64.106"}');
  writeFileSync(join(directory, 'package.json'), '{"dependencies":{"@rohal12/spindle":"0.64.106"}}');
  writeFileSync(join(directory, 'story.tw'), ':: StoryTitle\nPinned\n' + metadata('Spindle', '0.59.0') + ':: Start\n');
  const compilerConfig = join(directory, 'twee-ts.config.json');
  writeFileSync(compilerConfig, '{"sources":["story.tw"],"formatId":"pinned","formatPaths":["formats"]}');
  const config = loadConfig(directory)!;
  expect((await compile({ ...config, sources: config.sources!, noRemote: true })).format?.version).toBe('0.59.0');
  expect(cli('check', '--format=json', 'story.tw').stdout).toContain('SP001');
  expect(cli('format', '--check', 'story.tw').stderr).toContain('Spindle 0.59.0 is older');

  writeFileSync(compilerConfig, '{"sources":["story.tw"]}');
  expect(cli('check', '--format=json', 'story.tw').stdout).not.toContain('SP001');
  expect(cli('format', '--check', 'story.tw').stderr).not.toContain('Spindle 0.59.0 is older');
});

it('reports an unresolved compiler format override as an error (#563)', async () => {
  const story = join(directory, 'story.tw');
  const input = metadata('Spindle') + '::  Start\n';
  writeFileSync(story, input);
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({
    sources: ['story.tw'], formatId: 'missing-spindle', useDefaultFormatIndices: false,
  }));
  for (const [args, exitCode] of [[['check', '--format=json'], 1], [['format', 'story.tw'], 2]] as const) {
    const result = cli(...args);
    expect(result.status, result.stderr).toBe(exitCode);
    expect(result.stderr).toContain('compiler format override "missing-spindle"');
  }
  await withMcp(async client => {
    for (const name of ['spindle_check', 'spindle_format']) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('missing-spindle');
    }
  });
  expect(readFileSync(story, 'utf8')).toBe(input);
});

it('reports unresolved formats for empty selections in the owning project (#615)', () => {
  mkdirSync(join(directory, 'src'));
  mkdirSync(join(directory, 'independent'));
  writeFileSync(join(directory, 'independent', 'package.json'), '{}');
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({
    sources: ['src'], formatId: 'missing-spindle', useDefaultFormatIndices: false,
  }));
  for (const selector of ['.', 'src', 'src/**/*.tw']) {
    const result = cli('check', selector);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('compiler format override "missing-spindle"');
  }
  for (const selector of ['independent', 'independent/**/*.tw']) {
    const result = cli('check', selector);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).toContain('No files found');
  }
});

it('limits default formatting to compiler sources inside the project', async () => {
  const project = join(directory, 'project');
  mkdirSync(project);
  const local = join(project, 'story.tw');
  const external = join(directory, 'shared.tw');
  const input = '::  Start\n';
  symlinkSync(external, join(project, 'alias.tw'));
  writeFileSync(external, input);
  writeFileSync(join(project, 'twee-ts.config.json'), '{"sources":["story.tw","alias.tw"]}');
  writeFileSync(local, input);
  const result = cliFrom(project, 'format');
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(local, 'utf8')).toBe(':: Start\n');
  expect(readFileSync(external, 'utf8')).toBe(input);
  writeFileSync(local, input);
  expect(await formatFiles(undefined, project)).toMatchObject({ formatted: 1 });
  expect(readFileSync(external, 'utf8')).toBe(input);
  expect(cliFrom(project, 'format', 'alias.tw').status).toBe(0);
  expect(readFileSync(external, 'utf8')).toBe(':: Start\n');
});

it('blocks formatting when compiler-selected metadata cannot be read (#478)', async () => {
  const source = '::  Start\n';
  const story = join(directory, 'story.tw');
  const meta = join(directory, 'meta.tw');
  writeFileSync(story, source);
  writeFileSync(meta, metadata('SugarCube'));
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","meta.tw"]}');
  expect(cli('format', '--check', 'story.tw').stderr).toContain(skipped);

  const preload = join(directory, 'deny-meta.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { resolve } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    for (const method of ['openSync', 'readFileSync']) {
      const original = fs[method];
      fs[method] = (file, ...args) => {
        if (typeof file === 'string' && resolve(file) === ${JSON.stringify(meta)}) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return original(file, ...args);
      };
    }
    syncBuiltinESMExports();
  `);
  const result = spawnSync(process.execPath, ['--import', preload, dist.executable, 'format', 'story.tw'], {
    cwd: directory, encoding: 'utf8',
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(`Cannot determine the story format: ${meta}`);
  await withMcp(async client => {
    const response = await client.callTool({ name: 'spindle_format', arguments: { path: 'story.tw' } });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain('Cannot determine the story format');
  }, ['--import', preload]);
  expect(readFileSync(story, 'utf8')).toBe(source);
});

it.each([
  ['meta.tw', metadata('SugarCube')],
  ['base.html', '<tw-storydata name="Imported" format="SugarCube" startnode="1">'
    + '<tw-passagedata pid="1" name="Start"></tw-passagedata></tw-storydata>'],
])('withholds formatting when the named source %s disappears (#536)', async (name, content) => {
  const source = '::  Start\n';
  const story = join(directory, 'story.tw');
  const meta = join(directory, name);
  writeFileSync(story, source);
  writeFileSync(meta, content);
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({ sources: ['story.tw', name] }));
  expect(cli('format', '--check', 'story.tw').stderr).toContain(skipped);
  rmSync(meta);
  for (const args of [['--check'], ['--check', 'story.tw'], ['story.tw']]) {
    const result = cli('format', ...args);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain(`Cannot determine the story format: ${meta}`);
  }
  await expect(formatFiles('story.tw', directory)).rejects.toThrow(`Cannot determine the story format: ${meta}`);
  expect(readFileSync(story, 'utf8')).toBe(source);
  writeFileSync(meta, content);
  expect(cli('format', '--check', 'story.tw').stderr).toContain(skipped);
});

it('withholds writes when a configured directory disappears and recovers when it returns (#544)', () => {
  const source = '::  Start\n';
  const metadataDir = join(directory, 'metadata');
  const story = join(directory, 'story.tw');
  writeFileSync(story, source);
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["metadata","story.tw"]}');
  const restoreMetadata = () => {
    mkdirSync(metadataDir);
    writeFileSync(join(metadataDir, 'format.tw'), metadata('SugarCube'));
  };
  restoreMetadata();
  expect(cli('format', '--check').stderr).toContain(skipped);
  rmSync(metadataDir, { recursive: true });
  for (const args of [[], ['--check']]) {
    const result = cli('format', ...args);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain(`Cannot determine the story format: ${metadataDir}`);
  }
  expect(readFileSync(story, 'utf8')).toBe(source);
  restoreMetadata();
  expect(cli('format', '--check').stderr).toContain(skipped);
});

it('reports unavailable compiler inputs even when the default selection is empty (#545)', async () => {
  const config = join(directory, 'twee-ts.config.json');
  writeFileSync(config, '{"sources":["missing.tw"]}');
  for (const args of [['check', '--format=json'], ['format', '--check']]) {
    const result = cli(...args);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('missing.tw');
  }
  await withMcp(async client => {
    for (const name of ['spindle_check', 'spindle_format', 'spindle_format_check']) {
      const result = await client.callTool({ name, arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('missing.tw');
    }
  });
  writeFileSync(config, '{"sources":["."]}');
  expect(cli('check', '--format=json').status).toBe(0);
  expect(cli('format', '--check').status).toBe(0);
});

it('reports missing compiler inputs for empty directory and glob selections (#558)', async () => {
  mkdirSync(join(directory, 'nested'));
  writeFileSync(join(directory, 'nested', 'twee-ts.config.json'), '{"sources":["chapter.tw"]}');
  for (const args of [['check', '--format=json'], ['format', '--check']]) {
    for (const selector of ['.', 'nested', '**/*.tw', '*/chapter*.tw', 'nested/**/*.tw', './nested/*.tw']) {
      const result = cli(...args, selector);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain('chapter.tw');
    }
    expect(cli(...args, 'nested/appendix-*.tw').status).toBe(0);
    expect(cli(...args, 'nested/**/*.png').status).toBe(0);
  }
  await withMcp(async client => {
    for (const name of ['spindle_check', 'spindle_format_check', 'spindle_format']) {
      const result = await client.callTool({ name, arguments: { path: 'nested/**/*.tw' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('chapter.tw');
    }
  });
});

it('expands batch globs written with native path separators (#589)', async () => {
  mkdirSync(join(directory, 'stories'));
  const story = 'stories/scene.tw';
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({ sources: [story] }));
  const pattern = join('stories', '*.tw');
  const missing = cli('check', '--format=json', pattern);
  expect(missing.status).toBe(2);
  expect(missing.stderr).toContain('scene.tw');

  writeFileSync(join(directory, story), ':: StoryVariables\n::  Start\n{unrecognizedMacro}\n');
  expect(cli('check', '--format=json', pattern).stdout).toContain('SP100');
  expect(cli('format', '--check', pattern).stdout).toContain(join('stories', 'scene.tw'));
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: pattern } });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('SP100');
  });
});

it('checks invoking compiler inputs under a nested project marker while respecting discovery exclusions (#558)', () => {
  mkdirSync(join(directory, 'nested'));
  mkdirSync(join(directory, 'node_modules'));
  mkdirSync(join(directory, 'healthy'));
  symlinkSync(join(directory, 'nested'), join(directory, 'alias'), 'dir');
  writeFileSync(join(directory, 'nested', 'package.json'), '{}');
  writeFileSync(join(directory, 'healthy', 'package.json'), '{}');
  writeFileSync(join(directory, 'healthy', 'story.tw'), ':: StoryVariables\n:: Start\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({
    sources: ['nested/chapter.tw', 'node_modules/hidden.tw', 'alias/linked.tw'],
  }));

  for (const selector of ['nested', 'nested/*.tw', join(directory, 'nested', '*.tw')]) {
    const result = cli('check', selector);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('chapter.tw');
  }
  for (const selector of ['node_modules', 'node_modules/*.tw', 'alias', 'alias/*.tw']) {
    const result = cli('check', selector);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('No files found');
  }
  expect(cli('check', 'healthy/story.tw').status).toBe(0);
  const combined = cli('check', 'healthy/story.tw', 'nested/*.tw');
  expect(combined.status, combined.stderr).toBe(2);
  expect(combined.stderr).toContain('chapter.tw');
});

it('reports startup diagnostics on the selected chapter, retaining authored locations in a full check (#546–#548)', async () => {
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["meta.tw","replacement.tw","chapter.tw"]}');
  const original = ':: StoryData\n{"format":"Spindle","ifid":"invalid"}\n:: Start\n';
  const source = join(directory, 'meta.tw');
  const chapter = pathToFileURL(join(directory, 'chapter.tw')).href;
  writeFileSync(source, original);
  writeFileSync(join(directory, 'replacement.tw'), metadata('Spindle', '0.59.0'));
  writeFileSync(join(directory, 'chapter.tw'), ':: Hall\n');
  const report = (...files: string[]) => {
    const result = cli('check', '--format=json', ...files);
    expect(result.status, result.stderr).toBe(1);
    return JSON.parse(result.stdout).files;
  };
  const [{ uri, diagnostics }] = report('chapter.tw');
  expect(uri).toBe(chapter);
  expect(diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'SP001' }),
    expect.objectContaining({ code: 'SP202' }),
    expect.objectContaining({ code: 'SP003', message: expect.stringContaining(source) }),
  ]));

  writeFileSync(source, original + ':: StoryVariables\n$points =\n');
  expect(report('chapter.tw')).toEqual([{
    uri: chapter,
    diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'SP207', message: expect.stringContaining(source) }),
    ]),
  }]);
  const full = report();
  const startupErrors = full.flatMap((file: { uri: string; diagnostics: { code: string; range: unknown }[] }) =>
    file.diagnostics.filter(d => ['SP003', 'SP207'].includes(d.code)).map(d => [file.uri, d.code]));
  expect(startupErrors).toEqual([
    [pathToFileURL(source).href, 'SP003'],
    [pathToFileURL(source).href, 'SP207'],
  ]);
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'chapter.tw' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'chapter.tw', code: 'SP003', message: expect.stringContaining(source) }),
      expect.objectContaining({ file: 'chapter.tw', code: 'SP207', message: expect.stringContaining(source) }),
    ]));
  });
});

it('checks compiler-selected HTML in directory and glob selections alongside unrelated HTML (#549)', async () => {
  mkdirSync(join(directory, 'src'));
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["src"],"exclude":["**/guide.html"]}');
  writeFileSync(join(directory, 'src', 'guide.html'), '<html>Unrelated documentation</html>');
  const file = join('src', 'base.html');
  writeFileSync(join(directory, file), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + '<tw-passagedata pid="1" name="Start">{if true}</tw-passagedata>'
    + '<tw-passagedata pid="2" name="StoryVariables"></tw-passagedata></tw-storydata>');
  const patterns = ['src', 'src/*.html'];
  for (const pattern of patterns) {
    const result = cli('check', '--format=json', pattern);
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout).files).toEqual([{
      uri: pathToFileURL(join(directory, file)).href,
      diagnostics: [expect.objectContaining({ code: 'SP101' })],
    }]);
  }
  await withMcp(async client => {
    for (const path of patterns) {
      const result = await client.callTool({ name: 'spindle_check', arguments: { path } });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual([
        expect.objectContaining({ file, code: 'SP101' }),
      ]);
    }
  });
});

it('reports compiler config failures when discovering an HTML-only selection (#549)', async () => {
  mkdirSync(join(directory, 'src'));
  writeFileSync(join(directory, 'src', 'base.html'), '<tw-storydata name="Imported" format="Spindle"></tw-storydata>');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["src"]');
  const result = cli('check', '--format=json', 'src/*.html');
  expect(result.status, result.stderr).toBe(2);
  expect(result.stderr).toContain('twee-ts.config.json');
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'src' } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('twee-ts.config.json');
  });
});

it('keeps a healthy story selected when unrelated HTML has an invalid compiler config (#557)', async () => {
  mkdirSync(join(directory, 'drafts'));
  writeFileSync(join(directory, 'drafts', 'help.html'), '<html>Unrelated documentation</html>');
  writeFileSync(join(directory, 'drafts', 'twee-ts.config.json'), '{');
  writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n:: Start\n{if true}\n');
  for (const selector of ['.', '**/*']) {
    const result = cli('check', '--format=json', selector);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('SP101');
  }
  for (const selector of ['drafts', 'drafts/*.html']) {
    const result = cli('check', '--format=json', selector);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain(join('drafts', 'twee-ts.config.json'));
  }
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: '.' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('SP101');
  });
});

it('checks configured arguments and widget-library includes against effective HTML imports (#550, #551)', () => {
  writeFileSync(join(directory, 'spindle.config.json'), '{"macros":{"custom":{"parameters":["number"]}}}');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["base.html","chapter.tw"]}');
  writeFileSync(join(directory, 'base.html'), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + '<tw-passagedata pid="1" name="Start">{custom "text"}</tw-passagedata>'
    + '<tw-passagedata pid="2" name="StoryVariables"></tw-passagedata>'
    + '<tw-passagedata pid="3" name="Library" tags="widget">{widget "echo" @value}{print @value}{/widget}</tw-passagedata>'
    + '</tw-storydata>');
  const chapter = join(directory, 'chapter.tw');
  const content = ':: Chapter\n{include "Library"}\n';
  writeFileSync(chapter, content);
  const result = cli('check', '--format=json', 'chapter.tw');
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout).files[0].diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'SP109', message: expect.stringMatching(/Start in .*base\.html: .*custom/) }),
    expect.objectContaining({ code: 'SP302', message: expect.stringContaining('{echo}') }),
  ]));
  writeFileSync(chapter, content + ':: Start\nReady\n:: Library\nOrdinary content\n');
  const replaced = cli('check', '--format=json', 'chapter.tw');
  expect(replaced.status, replaced.stderr).toBe(0);
  expect(replaced.stdout).not.toMatch(/SP109|SP302/);
});

it('checks configured macro placement in authored and effective imported passages (#560)', () => {
  const config = join(directory, 'twee-ts.config.json');
  writeFileSync(join(directory, 'spindle.config.json'), JSON.stringify({ macros: {
    outer: { container: true, children: [{ name: 'part', min: 1 }] },
    part: { parents: ['outer'] },
  } }));
  const body = '{outer}{/outer}{part}';
  const authored = join(directory, 'chapter.tw');
  const imported = join(directory, 'base.html');
  writeFileSync(config, '{"sources":["chapter.tw"]}');
  writeFileSync(authored, `:: StoryVariables\n:: Start\n${body}\n`);
  const check = (...paths: string[]) => cli('check', '--format=json', ...paths);
  const first = check('chapter.tw');
  expect(first.status, first.stderr).toBe(1);
  const authoredDiagnostics = JSON.parse(first.stdout).files[0].diagnostics;
  expect(authoredDiagnostics.map((diagnostic: { code: string }) => diagnostic.code).sort()).toEqual(['SP107', 'SP115']);

  writeFileSync(config, '{"sources":["base.html","chapter.tw"]}');
  writeFileSync(authored, ':: StoryVariables\n');
  writeFileSync(imported, '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + `<tw-passagedata pid="1" name="Start">${body}</tw-passagedata></tw-storydata>`);
  const second = check('chapter.tw');
  expect(second.status, second.stderr).toBe(1);
  expect(JSON.parse(second.stdout).files).toEqual([{
    uri: pathToFileURL(authored).href,
    diagnostics: authoredDiagnostics.map(({ code, message }: { code: string; message: string }) =>
      expect.objectContaining({ code, message: `Start in ${imported}: ${message}` })),
  }]);

  writeFileSync(authored, ':: StoryVariables\n:: Start\n{outer}{part}{/outer}\n');
  const replaced = check('chapter.tw');
  expect(replaced.status, replaced.stderr).toBe(0);
});

it('uses compiler sources for implicit CLI and MCP selections, including case-variant Twee files (#479, #482)', async () => {
  mkdirSync(join(directory, 'src'));
  writeFileSync(join(directory, 'src', 'story.tw'), '::  Start\n{unknownMacro}\n[[Hall]]\n');
  writeFileSync(join(directory, 'src', 'hall.TwEE'), ':: Hall\n');
  writeFileSync(join(directory, 'z-draft.tw'), metadata('SugarCube'));
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["src"]}');
  const checked = cli('check', '--format=json');
  expect(checked.stdout).toContain('SP100');
  expect(checked.stdout).not.toContain('SP300');
  expect(cli('format', '--check').stdout).toContain(join('src', 'story.tw'));
  expect(cli('format', '--check', 'z-draft.tw').stderr).toContain(skipped);
  await withMcp(async client => {
    const check = await client.callTool({ name: 'spindle_check', arguments: {} });
    expect(JSON.stringify(check.content)).toContain('SP100');
    expect(JSON.stringify(check.content)).not.toContain('SP300');
    for (const name of ['spindle_format_check', 'spindle_format']) {
      const response = await client.callTool({ name, arguments: {} });
      expect(response.isError).toBeFalsy();
      const output = JSON.parse((response.content as { text: string }[])[0].text);
      expect(output.needsFormatting ?? output.files).toEqual([join('src', 'story.tw')]);
    }
  });
  expect(readFileSync(join(directory, 'z-draft.tw'), 'utf8')).toBe(metadata('SugarCube'));
});

it('omits compiler-excluded drafts from directory and glob batches (#664)', async () => {
  mkdirSync(join(directory, 'src'));
  const story = join('src', 'story.tw');
  const draft = '::  Draft\n{draftMacro}\n';
  writeFileSync(join(directory, story), '::  Start\n{unknownMacro}\n');
  writeFileSync(join(directory, 'scratch.tw'), draft);
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["src"]}');
  for (const selector of ['.', '**/*.tw']) {
    const result = cli('check', '--format=json', selector);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Unknown macro {unknownMacro}.');
    expect(result.stdout).not.toContain('scratch.tw');
    expect(await checkFormatting(selector, directory)).toEqual({ needsFormatting: [story], alreadyFormatted: [] });
  }
  expect(cli('check', '.', 'scratch.tw').stderr).toContain('compiler-selected story sources with drafts');
  expect(cli('check', '--format=json', 'scratch.tw').stdout).toContain('Unknown macro {draftMacro}.');
  expect(cli('format', '.').status).toBe(0);
  expect(readFileSync(join(directory, story), 'utf8')).toBe(':: Start\n{unknownMacro}\n');
  expect(readFileSync(join(directory, 'scratch.tw'), 'utf8')).toBe(draft);
});

it('rejects a mixed compiled and draft story while allowing explicit drafts (#487)', async () => {
  const active = metadata('SugarCube') + '::  Start\n';
  writeFileSync(join(directory, 'active.tw'), active);
  writeFileSync(join(directory, 'z-draft.tw'), metadata('Spindle') + '::  Start\n{unknownMacro}\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["active.tw"]}');
  for (const command of ['check', 'format']) {
    const mixed = cli(command, 'active.tw', 'z-draft.tw');
    expect(mixed.status).toBeGreaterThan(0);
    expect(mixed.stderr).toContain('compiler-selected story sources with drafts');
  }
  expect(await checkFormatting('z-draft.tw', directory)).toMatchObject({ needsFormatting: ['z-draft.tw'] });
  expect(cli('check', '--format=json', 'z-draft.tw').stdout).toContain('SP100');
  expect(readFileSync(join(directory, 'active.tw'), 'utf8')).toBe(active);
});

it('assigns explicitly selected external and nested sources to the invoking compiler project (#488)', async () => {
  const project = join(directory, 'project');
  const nested = join(project, 'src', 'nested');
  const shared = join(directory, 'shared');
  mkdirSync(nested, { recursive: true });
  mkdirSync(shared);
  writeFileSync(join(nested, 'package.json'), '{}');
  writeFileSync(join(project, 'twee-ts.config.json'), '{"sources":["src","../shared"]}');
  writeFileSync(join(project, 'src', 'meta.tw'), metadata('SugarCube'));
  const paths = ['src/nested/story.tw', '../shared/story.tw'];
  for (const file of paths) {
    writeFileSync(join(project, file), '::  Start\n');
    expect(cliFrom(project, 'format', '--check', file).stderr).toContain(skipped);
    expect(await checkFormatting(file, project)).toMatchObject({ skipped });
  }
  const mixed = cliFrom(project, 'format', ...paths);
  expect(mixed.status, mixed.stderr).toBe(0);
  expect(mixed.stderr).toContain(skipped);
  for (const file of paths) expect(readFileSync(join(project, file), 'utf8')).toBe('::  Start\n');
});

it('checks an independent project even when the invoking compiler config is invalid (#530)', () => {
  const broken = join(directory, 'broken');
  const healthy = join(directory, 'healthy');
  mkdirSync(broken);
  mkdirSync(healthy);
  writeFileSync(join(broken, 'twee-ts.config.json'), '{');
  writeFileSync(join(broken, 'story.tw'), ':: Start\n');
  writeFileSync(join(healthy, 'package.json'), '{}');
  writeFileSync(join(healthy, 'story.tw'), '::  Start\n{unrecognizedMacro}\n');
  const selected = cliFrom(broken, 'check', '--format=json', '../healthy/story.tw');
  expect(selected.status, selected.stderr).toBe(0);
  expect(selected.stdout).toContain('SP100');
  expect(cliFrom(broken, 'check', 'story.tw').status).toBe(2);
  const format = cliFrom(broken, 'format', '--check', '../healthy/story.tw');
  expect(format.status, format.stderr).toBe(1);
  expect(format.stdout).toContain('healthy/story.tw');
});

it('scopes implicit batches launched from a subdirectory to the active project (#489)', async () => {
  const src = join(directory, 'src');
  const example = join(directory, 'example');
  mkdirSync(src);
  mkdirSync(example);
  writeFileSync(join(example, 'package.json'), '{}');
  writeFileSync(join(example, 'example.tw'), '::  Start\n{exampleMacro}\n');
  writeFileSync(join(directory, 'story.tw'), '::  Start\n{projectMacro}\n');
  for (const cwd of [directory, src]) {
    const check = cliFrom(cwd, 'check', '--format=json');
    expect(check.stdout).toContain('projectMacro');
    expect(check.stdout).not.toContain('exampleMacro');
    const format = cliFrom(cwd, 'format', '--check');
    expect(format.status, format.stderr).toBe(1);
    expect(format.stdout).toContain('story.tw');
    expect(format.stdout).not.toContain('example.tw');
    expect((await checkFormatting(undefined, cwd)).needsFormatting).toHaveLength(1);
  }
});

it('resolves conventional story formats from the compiler project root (#490)', () => {
  const src = join(directory, 'src');
  const folder = join(directory, 'storyformats', 'pinned');
  mkdirSync(src);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'format.js'), 'window.storyFormat({name:"Spindle",version:"2.0.0",source:"<html>{{STORY_DATA}}</html>"});');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["src"],"formatId":"pinned"}');
  writeFileSync(join(src, 'story.tw'), ':: Start\n{unknownMacro}\n');
  expect(cliFrom(src, 'check', '--format=json', 'story.tw').stdout).toContain('SP100');
});

it.each([false, true])('resolves compiler-named media destinations with previous output present: %s (#491)', async outputPresent => {
  if (outputPresent) writeFileSync(join(directory, 'output.html'), '<html>Previous build</html>');
  writeFileSync(join(directory, 'twee-ts.config.json'), outputPresent
    ? '{"sources":["."],"output":"output.html"}'
    : '{"sources":["story.tw","bell.wav"]}');
  const story = join(directory, 'story.tw');
  const wave = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex');
  writeFileSync(join(directory, 'bell.wav'), wave);
  writeFileSync(story, ':: Start\n[[bell]] [[bell 2]] [[missing]]\n:: bell\n');
  const compiled = await compile({ sources: [story, join(directory, 'bell.wav')], outputMode: 'twee3' });
  expect(compiled.story.passages.find(p => p.tags.includes('Twine.audio'))?.name).toBe('bell 2');
  const report = cli('check', '--format=json', 'story.tw');
  expect(report.stdout.match(/SP300/g)).toHaveLength(1);
  expect(report.stdout).toContain('missing');
});

it('formats compiler-listed Twee aliases and reports the compiler spelling (#492)', async () => {
  const target = join(directory, 'story.txt');
  writeFileSync(target, '::  Start\n{unknownMacro}\n');
  symlinkSync('story.txt', join(directory, 'alias.tw'));
  writeFileSync(join(directory, 'ordinary.tw'), '::  Hall\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["alias.tw","ordinary.tw"]}');
  expect(cli('check', '--format=json').stdout).toContain('alias.tw');
  expect(cli('format', '--check').stdout).toContain('alias.tw');
  expect(await checkFormatting(undefined, directory)).toMatchObject({ needsFormatting: ['alias.tw', 'ordinary.tw'] });
  expect((await formatFiles(undefined, directory)).formatted).toBe(2);
  expect(readFileSync(target, 'utf8')).toBe(':: Start\n{unknownMacro}\n');
});

it('formats an explicit Twee alias without compiler source selection (#703)', async () => {
  const target = join(directory, 'story.txt');
  const alias = 'story.twee';
  const source = '::  Start\nHello\n';
  writeFileSync(target, source);
  symlinkSync('story.txt', join(directory, alias));

  const check = cli('format', '--check', alias);
  expect(check.status, check.stderr).toBe(1);
  expect(check.stdout).toContain(alias);
  expect(cli('format', alias).status).toBe(0);
  expect(readFileSync(target, 'utf8')).toBe(':: Start\nHello\n');

  writeFileSync(target, source);
  await withMcp(async client => {
    const args = { path: alias };
    const result = await client.callTool({ name: 'spindle_format_check', arguments: args });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContainEqual({ type: 'text', text: expect.stringContaining(alias) });
    expect((await client.callTool({ name: 'spindle_format', arguments: args })).isError).toBeFalsy();
  });
  expect(readFileSync(target, 'utf8')).toBe(':: Start\nHello\n');
});

it.each(['script.js', 'theme.css'])('rejects Twee aliases to compiler-selected %s (#703)', async compilerPath => {
  const source = '/*\n::  Example\n*/\n';
  writeFileSync(join(directory, 'source.txt'), source);
  symlinkSync('source.txt', join(directory, compilerPath));
  symlinkSync('source.txt', join(directory, 'alias.tw'));
  writeFileSync(join(directory, 'draft.tw'), '::  Draft\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({ sources: [compilerPath] }));

  const result = cli('format', 'draft.tw', 'alias.tw');
  expect(result.stderr).toContain('Expected a .tw or .twee file:');
  expect(result.status).toBe(2);
  await withMcp(async client => {
    const response = await client.callTool({ name: 'spindle_format', arguments: { path: 'alias.tw' } });
    expect(response.isError).toBe(true);
  });
  expect(readFileSync(join(directory, 'source.txt'), 'utf8')).toBe(source);
  expect(readFileSync(join(directory, 'draft.tw'), 'utf8')).toBe('::  Draft\n');
});

it('rejects a Twee alias to the invoking compiler’s stylesheet in another project (#703)', () => {
  mkdirSync(join(directory, 'assets'));
  writeFileSync(join(directory, 'assets/package.json'), '{}');
  const source = '/*\n::  Example\n*/\n';
  const stylesheet = join(directory, 'assets/theme.css');
  writeFileSync(stylesheet, source);
  symlinkSync('assets/theme.css', join(directory, 'alias.tw'));
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["assets/theme.css"]}');

  expect(cli('format', 'alias.tw')).toMatchObject({ status: 2, stderr: expect.stringContaining('Expected a .tw or .twee file:') });
  expect(readFileSync(stylesheet, 'utf8')).toBe(source);
});

it('matches Prettier overrides against the selected Twee alias (#533)', async () => {
  const target = join(directory, 'story.txt');
  const source = ':: JS [script]\nconst x="hello";\n:: Start\n';
  const expected = "const x = 'hello'\n";
  symlinkSync('story.txt', join(directory, 'alias.tw'));
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["alias.tw"]}');
  writeFileSync(join(directory, '.prettierrc.json'), '{"overrides":[{"files":"*.tw","options":{"singleQuote":true,"semi":false}}]}');
  for (const args of [[], ['alias.tw'], ['story.txt']]) {
    writeFileSync(target, source);
    const result = cli('format', ...args);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(target, 'utf8')).toContain(expected);
  }
  writeFileSync(target, source);
  expect((await formatFiles('alias.tw', directory)).formatted).toBe(1);
  expect(readFileSync(target, 'utf8')).toContain(expected);
});

it('uses the effective compiler StoryData in mixed Twee and HTML sources (#493)', async () => {
  const story = join(directory, 'story.tw');
  const source = metadata('Spindle') + '::  Start\n{unknownMacro}\n';
  writeFileSync(story, source);
  writeFileSync(join(directory, 'base.html'), '<tw-storydata name="Imported" format="SugarCube" startnode="1">'
    + '<tw-passagedata pid="1" name="Imported">Hello</tw-passagedata></tw-storydata>');
  const config = join(directory, 'twee-ts.config.json');
  writeFileSync(config, '{"sources":["story.tw","base.html"]}');
  expect(cli('check', '--format=json', 'story.tw').stderr).toContain(skipped);
  expect(await formatFiles('story.tw', directory)).toMatchObject({ formatted: 0, skipped });
  expect(readFileSync(story, 'utf8')).toBe(source);
  writeFileSync(config, '{"sources":["base.html","story.tw"]}');
  expect(cli('check', '--format=json', 'story.tw').stdout).toContain('SP100');
  expect((await checkFormatting('story.tw', directory)).needsFormatting).toEqual(['story.tw']);
});

it('retains compiler-selected HTML when directory and explicit inputs overlap (#510)', async () => {
  const config = join(directory, 'twee-ts.config.json');
  const source = '::  Start\n';
  writeFileSync(join(directory, 'story.tw'), source);
  writeFileSync(config, '{"sources":[".","base.html"]}');
  const html = join(directory, 'base.html');
  writeFileSync(html, '<tw-storydata name="Imported" format="SugarCube" startnode="1">'
    + '<tw-passagedata pid="1" name="Imported">Hello</tw-passagedata></tw-storydata>');
  expect(cli('format', '--check', 'story.tw').status).toBe(0);
  expect(await formatFiles('story.tw', directory)).toMatchObject({ formatted: 0, skipped });
  expect(readFileSync(join(directory, 'story.tw'), 'utf8')).toBe(source);

  writeFileSync(html, '<html>Incomplete export</html>');
  await expect(formatFiles('story.tw', directory)).rejects.toThrow('Cannot determine the story format');
});

it.each([':: Start\n', ''])('checks both imported variable scopes with authored source %j (#514, #522)', async source => {
  writeFileSync(join(directory, 'earlier.tw'), ':: Earlier\n');
  writeFileSync(join(directory, 'story.tw'), source);
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["earlier.tw","story.tw","base.html"]}');
  writeFileSync(join(directory, 'base.html'), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + '<tw-passagedata pid="1" name="Start">Hello</tw-passagedata>'
    + '<tw-passagedata pid="2" name="StoryVariables">$points =</tw-passagedata>'
    + '<tw-passagedata pid="3" name="StoryTransients">%level =</tw-passagedata></tw-storydata>');
  const report = cli('check', '--format=json', 'story.tw');
  expect(report.status).toBe(1);
  expect(report.stdout.match(/SP207/g)).toHaveLength(2);
  expect(report.stdout).toContain('StoryVariables in');
  expect(report.stdout).toContain('StoryTransients in');
  expect(report.stdout).toContain('base.html');
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'story.tw' } });
    expect(result.isError).toBeFalsy();
    const diagnostics = JSON.parse((result.content as { text: string }[])[0].text);
    expect(diagnostics.filter((d: { code: string }) => d.code === 'SP207')).toEqual([
      expect.objectContaining({ file: 'story.tw', message: expect.stringMatching(/StoryVariables in .*base\.html/) }),
      expect.objectContaining({ file: 'story.tw', message: expect.stringMatching(/StoryTransients in .*base\.html/) }),
    ]);
  });
});

it('withholds formatting when a compiler-selected HTML import cannot be decoded (#493)', async () => {
  const source = '::  Start\n';
  const story = join(directory, 'story.tw');
  writeFileSync(story, source);
  writeFileSync(join(directory, 'base.html'), '<html>Incomplete export</html>');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","base.html"]}');
  const result = cli('format', 'story.tw');
  expect(result.stderr).toContain('Cannot determine the story format');
  expect(readFileSync(story, 'utf8')).toBe(source);
  await expect(formatFiles('story.tw', directory)).rejects.toThrow('Cannot determine the story format');
});

it('validates an imported entry passage against the compiler HTML passages (#493)', () => {
  writeFileSync(join(directory, 'story.tw'), metadata('Spindle') + ':: Start\n{unknownMacro}\n');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","base.html"]}');
  const html = join(directory, 'base.html');
  const exportStory = (tags: string) => writeFileSync(html, '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + `<tw-passagedata pid="1" name="Imported" tags="${tags}">Hello</tw-passagedata></tw-storydata>`);
  exportStory('');
  const valid = cli('check', '--format=json');
  expect(valid.stdout).toContain('SP100');
  expect(valid.stdout).not.toContain('SP004');
  exportStory('Twine.private');
  expect(cli('check', '--format=json').stdout).toContain('SP004');
});

it.each([false, true])('reports an omitted imported start with compiler override %s (#506, #525)', async configured => {
  writeFileSync(join(directory, 'earlier.tw'), ':: Start\n');
  writeFileSync(join(directory, 'story.tw'), ':: Chapter\n');
  writeFileSync(join(directory, 'empty.tw'), '');
  writeFileSync(join(directory, 'base.html'), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + '<tw-passagedata pid="1" name="Imported" tags="Twine.private">Hidden</tw-passagedata></tw-storydata>');
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({
    sources: ['earlier.tw', 'story.tw', 'empty.tw', 'base.html'],
    ...(configured ? { startPassage: 'Imported' } : {}),
  }));
  const message = expect.stringMatching(/base\.html.*Imported/);
  for (const args of [[], ['story.tw'], ['empty.tw']]) {
    const result = cli('check', '--format=json', ...args);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).files).toEqual([expect.objectContaining({
      uri: pathToFileURL(join(directory, args[0] ?? 'earlier.tw')).href,
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'SP004', message })]),
    })]);
  }
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'story.tw' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual([
      expect.objectContaining({ file: 'story.tw', code: 'SP202' }),
      expect.objectContaining({ file: 'story.tw', code: 'SP004', message }),
    ]);
  });
});

it('requires the default Start in declared batch stories and accepts a valid alternative (#539)', () => {
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw"]}');
  const story = join(directory, 'story.tw');
  const source = ':: StoryTitle\nExample\n' + metadata('Spindle') + ':: StoryVariables\n:: Chapter\nReady\n';
  writeFileSync(story, source);
  const missing = cli('check', '--format=json');
  expect(missing.status, missing.stdout).toBe(1);
  expect(JSON.parse(missing.stdout).files[0].diagnostics).toEqual([
    expect.objectContaining({ code: 'SP004', message: 'Starting passage "Start" not found.' }),
  ]);
  for (const fixed of [source + ':: Start\nReady\n', source.replace('"format":"Spindle"', '"format":"Spindle","start":"Chapter"')]) {
    writeFileSync(story, fixed);
    const result = cli('check', '--format=json');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).files).toEqual([]);
  }
});

it.each([
  [':: StoryData\n{"start":"Missing"}\n', 'Start', 'meta.tw', /"Missing" not found/],
  [':: StoryData\n{}\n', 'Start [Twine.private]', 'entry.tw', /"Start" .*left out/],
])('uses the original entry location or publishes it once on the selection (#540)', async (data, entry, owner, message) => {
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["meta.tw","entry.tw","chapter.tw"]}');
  writeFileSync(join(directory, 'meta.tw'), data);
  writeFileSync(join(directory, 'entry.tw'), `:: StoryVariables\n:: ${entry}\n`);
  writeFileSync(join(directory, 'chapter.tw'), ':: Chapter\nReady\n');
  const diagnostic = expect.objectContaining({ code: 'SP004', message: expect.stringMatching(message) });
  for (const files of [[], ['chapter.tw', owner], ['chapter.tw']]) {
    const selected = files.length === 1;
    const result = cli('check', '--format=json', ...files);
    expect(result.status, result.stdout).toBe(1);
    const report = JSON.parse(result.stdout).files;
    expect(report).toEqual([expect.objectContaining({
      uri: pathToFileURL(join(directory, selected ? 'chapter.tw' : owner)).href,
      diagnostics: [diagnostic],
    })]);
    if (selected) expect(report[0].diagnostics[0].message).toContain(owner);
  }
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'chapter.tw' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual([
      expect.objectContaining({ file: 'chapter.tw', code: 'SP004', message: expect.stringContaining(owner) }),
    ]);
  });
});

it('validates only effective imported HTML markup, including HTML-only stories (#529)', async () => {
  const config = join(directory, 'twee-ts.config.json');
  writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n:: Chapter\n[[Start]]\n:: Start\nReady\n');
  writeFileSync(join(directory, 'base.html'), '\uFEFF<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + '<tw-passagedata pid="1" name="Start">{unrecognizedMacro} [[Unwritten]]</tw-passagedata>'
    + '<tw-passagedata pid="2" name="StoryVariables"></tw-passagedata></tw-storydata>', 'utf16le');
  for (const sources of [['story.tw', 'base.html'], ['base.html']]) {
    writeFileSync(config, JSON.stringify({ sources }));
    const result = cli('check', '--format=json');
    expect(result.status, result.stderr).toBe(0);
    const [{ diagnostics }] = JSON.parse(result.stdout).files;
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SP100', message: expect.stringMatching(/Start in .*base\.html: .*unrecognizedMacro/) }),
      expect.objectContaining({ code: 'SP300', message: expect.stringMatching(/Start in .*base\.html: .*Unwritten/) }),
    ]));
  }
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SP300', file: 'base.html' }),
    ]));
  });
  const mixed = cli('check', 'base.html', 'story.tw');
  expect(mixed.status, mixed.stderr).toBe(2);
  expect(mixed.stderr).toContain('Selection mixes compiler-selected story sources with drafts');
  writeFileSync(config, '{"sources":["base.html","story.tw"]}');
  const replaced = cli('check', '--format=json');
  expect(replaced.status, replaced.stdout).toBe(0);
});

it('reports runtime link warnings in compiler-selected HTML (#600)', () => {
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.html"]}');
  writeFileSync(join(directory, 'story.html'), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + '<tw-passagedata pid="1" name="Start">[[Go-&gt;T{$n}]] [[Go-&gt;Line\nbreak]]</tw-passagedata>'
    + '<tw-passagedata pid="2" name="StoryVariables">$n = 1</tw-passagedata>'
    + '<tw-passagedata pid="3" name="T{$n}">Here.</tw-passagedata></tw-storydata>');
  const result = cli('check', '--format=json');
  expect(result.status, result.stderr).toBe(0);
  const [{ uri, diagnostics }] = JSON.parse(result.stdout).files;
  expect(uri).toBe(pathToFileURL(join(directory, 'story.html')).href);
  for (const code of ['SP304', 'SP305']) {
    expect(diagnostics.filter((item: { code: string }) => item.code === code)).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/Start in .*story\.html:/) }),
    ]);
  }
});

it('reports an invalid configured entry in either side of a selected batch (#534)', async () => {
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw","entry.tw"],"startPassage":"Lobby"}');
  writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n:: Start\n');
  writeFileSync(join(directory, 'entry.tw'), ':: Lobby [Twine.private]\n');
  for (const file of [undefined, 'story.tw', 'entry.tw']) {
    const result = cli('check', '--format=json', ...(file ? [file] : []));
    expect(result.status, result.stderr).toBe(1);
    const reports = JSON.parse(result.stdout).files;
    expect(reports).toEqual([expect.objectContaining({
      uri: pathToFileURL(join(directory, file ?? 'entry.tw')).href,
      diagnostics: [expect.objectContaining({ code: 'SP004', message: file === 'story.tw'
        ? expect.stringMatching(/entry\.tw: .*Lobby/) : expect.stringContaining('Lobby') })],
    })]);
  }
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'story.tw' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual([
      expect.objectContaining({ code: 'SP004', file: 'story.tw', message: expect.stringMatching(/entry\.tw: .*Lobby/) }),
    ]);
  });
});

it('validates grouped configured alternatives regardless of whitespace (#527)', () => {
  writeFileSync(join(directory, 'story.tw'), ':: Start\n{caption true}\n{caption "text"}\n');
  for (const schema of ['number|(string)', 'number | (string)']) {
    writeFileSync(join(directory, 'spindle.config.json'), JSON.stringify({ macros: { caption: { parameters: [schema] } } }));
    const checked = cli('check', '--format=json');
    expect(checked.status).toBe(1);
    expect(checked.stdout.match(/SP109/g)).toHaveLength(1);
  }
});

it.each(['boolean number', 'boolean)'])('reports the macro with malformed trailing schema tokens in %s (#527)', schema => {
  writeFileSync(join(directory, 'story.tw'), ':: Start\n{caption true}\n');
  writeFileSync(join(directory, 'spindle.config.json'), JSON.stringify({ macros: { caption: { parameters: [schema] } } }));
  const checked = cli('check', '--format=json');
  expect(checked.status).toBe(1);
  expect(checked.stderr).toContain('Invalid macro parameter schema for {caption}');
});

it('reports invalid schemas when checking Spindle and preserves formatting and foreign-format skips', async () => {
  const story = join(directory, 'story.tw');
  writeFileSync(story, '::  Start\n');
  writeFileSync(join(directory, 'spindle.config.json'), '{"macros":{"caption":{"parameters":["boolean number"]}}}');
  const formatted = cli('format', 'story.tw');
  expect(formatted.status, formatted.stderr).toBe(0);
  expect(readFileSync(story, 'utf8')).toBe(':: Start\n');

  await withMcp(async client => {
    const args = { path: 'story.tw' };
    const check = () => client.callTool({ name: 'spindle_check', arguments: args });
    const invalid = await check();
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain('Invalid macro parameter schema for {caption}');
    const format = await client.callTool({ name: 'spindle_format_check', arguments: args });
    expect(format.isError).toBeFalsy();
    expect(JSON.stringify(format.content)).toContain('story.tw');

    writeFileSync(story, metadata('SugarCube') + ':: Start\n');
    const foreign = await check();
    expect(foreign.isError).toBeFalsy();
    expect(JSON.stringify(foreign.content)).toContain(skipped);
    const checked = cli('check', '--format=json', 'story.tw');
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stderr).toContain(skipped);
  });
});

it('uses effective imported defaults and both compiler-allocated HTML scripts (#507)', () => {
  const define = (name: string) => `<script id="twine-user-script" type="text/twine-javascript">Story.defineMacro({name:"${name}",render(){return null;}});</script>`;
  writeFileSync(join(directory, 'one.html'), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + define('caption') + '<tw-passagedata pid="1" name="Start">Welcome</tw-passagedata>'
    + '<tw-passagedata pid="2" name="StoryVariables">$points = 3</tw-passagedata>'
    + '<tw-passagedata pid="3" name="StoryTransients">%level = 1</tw-passagedata></tw-storydata>');
  writeFileSync(join(directory, 'two.html'), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + define('subtitle') + '<tw-passagedata pid="1" name="Start">Welcome</tw-passagedata></tw-storydata>');
  const story = ':: StoryVariables\n$local = 0\n:: Story JavaScript\n{caption} {subtitle} {print $points + %level}\n';
  writeFileSync(join(directory, 'story.tw'), story);
  const check = (...sources: string[]) => {
    writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({ sources }));
    return cli('check', '--format=json');
  };
  const imported = check('story.tw', 'one.html', 'two.html');
  expect(imported.status).toBe(0);
  expect(imported.stdout).not.toMatch(/SP100|SP200|SP202|SP203/);
  const authored = check('one.html', 'two.html', 'story.tw');
  expect(authored.stdout).toContain('SP200');
  expect(authored.stdout).not.toMatch(/SP100|SP202|SP203/);
});

it('checks and counts references in effective HTML passages (#537, #542)', async () => {
  const config = join(directory, 'twee-ts.config.json');
  const story = join(directory, 'story.tw');
  const uri = pathToFileURL(story).href;
  const text = ':: StoryVariables\n$score = 1\n:: Start\nReady\n';
  writeFileSync(story, text);
  writeFileSync(join(directory, 'base.html'), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
    + '<tw-passagedata pid="1" name="Start">{print $score + $undeclared} $prose</tw-passagedata>'
    + '<tw-passagedata pid="2" name="StoryVariables">$score = 3</tw-passagedata></tw-storydata>');
  const check = (...args: string[]) => cli('check', '--format=json', ...args);
  const expectImportedError = (result: ReturnType<typeof check>, file: string) => {
    expect(result.status, result.stdout).toBe(1);
    expect(JSON.parse(result.stdout).files).toEqual([expect.objectContaining({
      uri: pathToFileURL(join(directory, file)).href,
      diagnostics: [expect.objectContaining({ code: 'SP200', message: expect.stringMatching(/Start in .*base\.html: .*\$undeclared/) })],
    })]);
  };
  writeFileSync(config, '{"sources":["base.html"]}');
  expectImportedError(check(), 'base.html');
  expectImportedError(check('base.html'), 'base.html');

  // Leave the imported Start effective but use the editable defaults for its lens.
  const authored = text.replace(':: Start\nReady\n', ':: Chapter\nReady\n');
  writeFileSync(config, '{"sources":["base.html","story.tw"]}');
  for (const [source, count] of [[authored, 1], [text, 0]] as const) {
    writeFileSync(story, source);
    const workspace = await createBatchWorkspace([story], new Map([[uri, source]]), undefined, directory);
    try {
      expect(computeCodeLenses(uri, workspace).find(lens => lens.range.start.line === 1)?.command.title)
        .toBe(count ? '1 usage' : '0 usages');
    } finally { workspace.dispose(); }
    const result = check('story.tw');
    if (count) expectImportedError(result, 'story.tw');
    else {
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).files).toEqual([]);
    }
  }
});

it('reports project requirements at an HTML-only location (#538)', () => {
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["base.html"]}');
  const html = join(directory, 'base.html');
  const report = (variables: string) => {
    writeFileSync(html, '<tw-storydata name="Imported" format="Spindle" format-version="0.59.0" startnode="1">'
      + '<tw-passagedata pid="1" name="Start">Ready</tw-passagedata>' + variables + '</tw-storydata>');
    return cli('check', '--format=json');
  };
  const missing = report('');
  expect(missing.status, missing.stdout).toBe(1);
  expect(JSON.parse(missing.stdout).files).toEqual([expect.objectContaining({
    uri: pathToFileURL(html).href,
    diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'SP001', severity: 'warning' }),
      expect.objectContaining({ code: 'SP202', severity: 'error' }),
    ]),
  })]);
  const fixed = report('<tw-passagedata pid="2" name="StoryVariables"></tw-passagedata>');
  expect(fixed.status, fixed.stdout).toBe(0);
  expect(JSON.parse(fixed.stdout).files[0].diagnostics).toEqual([expect.objectContaining({ code: 'SP001' })]);
});

it.each([['story.tw', true], ['story.tw2', false]])('checks Twee 2 input %s and preserves the legacy header (#494)', async (file, twee2Compat) => {
  const source = '::  Start\n[[Hall]] {unknownMacro}\n:: Hall [chapter] <200,100>\n';
  writeFileSync(join(directory, file), source);
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({ sources: [file], twee2Compat }));
  const report = cli('check', '--format=json');
  expect(report.stdout).toContain('SP100');
  expect(report.stdout).not.toMatch(/SP002|SP300/);
  const formatted = cli('format');
  expect(formatted.status).toBe(0);
  expect(formatted.stderr).toContain('Skipped Twee 2 sources');
  expect(await formatFiles(undefined, directory)).toMatchObject({ formatted: 0, skipped: expect.stringContaining('Twee 2') });
  expect(readFileSync(join(directory, file), 'utf8')).toBe(source);
});

it('keeps batch story diagnostics scoped to compiler-selected JavaScript (#480, #759)', async () => {
  mkdirSync(join(directory, 'project'));
  const project = join(directory, 'project');
  writeFileSync(join(project, 'story.tw'), ':: Start\n{excludedMacro}\n{externalMacro}\n');
  writeFileSync(join(project, 'exclude.js'), 'Story.defineMacro({name:"excludedMacro"});');
  writeFileSync(join(directory, 'shared.JS'), 'Story.defineMacro({name:"externalMacro"});');
  writeFileSync(join(project, 'twee-ts.config.json'), '{"sources":["story.tw","../shared.JS"]}');
  for (const paths of [['.'], ['*'], ['story.tw', 'exclude.js']]) {
    const checked = cliFrom(project, 'check', '--format=json', ...paths);
    expect(checked.status, checked.stderr || checked.stdout).toBe(0);
    expect(checked.stdout).toContain('Unknown macro {excludedMacro}');
    expect(checked.stdout).not.toContain('Unknown macro {externalMacro}');
  }
  await withMcp(async client => {
    const checked = await client.callTool({ name: 'spindle_check', arguments: { path: 'project/*' } });
    expect(checked.isError).toBeFalsy();
    const report = JSON.stringify(checked.content);
    expect(report).toContain('Unknown macro {excludedMacro}');
    expect(report).not.toContain('Unknown macro {externalMacro}');
  });
});

it('preserves hard-linked files when formatting in place (#483)', async () => {
  const story = join(directory, 'story.tw');
  const alias = join(directory, 'second.tw');
  const source = '::  Start\n';
  writeFileSync(story, source);
  linkSync(story, alias);
  expect(cli('format', '--check', 'story.tw').status).toBe(1);
  const result = cli('format', 'story.tw');
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('multiple hard links');
  await withMcp(async client => {
    const response = await client.callTool({ name: 'spindle_format', arguments: { path: 'story.tw' } });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain('multiple hard links');
  });
  expect(readFileSync(story, 'utf8')).toBe(source);
  expect(readFileSync(alias, 'utf8')).toBe(source);
  expect(statSync(story).ino).toBe(statSync(alias).ino);
});

it('reports completed writes when a later MCP format write fails (#760)', async () => {
  const source = '::  Start\n';
  writeFileSync(join(directory, 'a.tw'), source);
  writeFileSync(join(directory, 'b.tw'), source);
  linkSync(join(directory, 'b.tw'), join(directory, 'alias.tw'));
  await withMcp(async client => {
    const response = await client.callTool({ name: 'spindle_format', arguments: { path: '[ab].tw' } });
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([{ type: 'text', text: expect.any(String) }]);
    const content = response.content as [{ text: string }];
    expect(JSON.parse(content[0].text)).toEqual({
      formatted: 1,
      unchanged: 0,
      files: ['a.tw'],
      failure: { file: 'b.tw', message: expect.stringContaining('multiple hard links') },
    });
  });
  expect(readFileSync(join(directory, 'a.tw'), 'utf8')).toBe(':: Start\n');
  expect(readFileSync(join(directory, 'b.tw'), 'utf8')).toBe(source);
});

it('includes effects from a JavaScript alias only when it belongs to the story (#470, #759)', () => {
  writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n$items = []\n:: Start\n{print $items.summary}\n');
  writeFileSync(join(directory, 'macro.txt'), 'Array.prototype.summary = "Custom summary";\n');
  symlinkSync('macro.txt', join(directory, 'macro.js'));
  const check = (...paths: string[]) => cli('check', '--format=json', 'story.tw', ...paths);
  expect(check().stdout).toContain('SP206');
  const withScript = check('macro.js');
  expect(withScript.status, withScript.stderr).toBe(0);
  expect(withScript.stdout).not.toContain('SP206');
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw"]}');
  expect(check('macro.js').stdout).toContain('SP206');
});

it.each(['cli', 'mcp'])('keeps the original story after a partial write through %s (#467)', async entrypoint => {
  const path = join(directory, 'story.tw');
  const original = '::   Start\nOriginal body.\n';
  writeFileSync(path, original);
  const preload = join(directory, 'partial-write.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.openSync;
    const target = ${JSON.stringify(path)};
    let output;
    fs.openSync = (path, flags, ...args) => {
      const fd = open(path, flags, ...args);
      if (typeof path === 'string' && path.startsWith(${JSON.stringify(directory)}) &&
        (flags === 'wx' || (path === target && (flags & fs.constants.O_RDWR)))) output = fd;
      return fd;
    };
    const write = fs.writeSync;
    let partial = false;
    fs.writeSync = (fd, buffer, ...args) => {
      if (fd !== output) return write(fd, buffer, ...args);
      if (partial) throw new Error('ENOSPC after partial write');
      partial = true;
      return write(fd, buffer, args[0], 7, args[2]);
    };
    syncBuiltinESMExports();
  `);
  if (entrypoint === 'cli') {
    const result = spawnSync(process.execPath, ['--import', preload, dist.executable, 'format', 'story.tw'],
      { cwd: directory, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('ENOSPC after partial write');
  } else {
    await withMcp(async client => {
      const result = await client.callTool({ name: 'spindle_format', arguments: { path: 'story.tw' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('ENOSPC after partial write');
    }, ['--import', preload]);
  }
  expect(readFileSync(path, 'utf8')).toBe(original);
  expect(readdirSync(directory).sort()).toEqual(['package.json', 'partial-write.mjs', 'story.tw']);
});

it.skipIf(!['linux', 'darwin'].includes(process.platform))('preserves extended attributes in CLI and MCP format writes (#561, #594)', async (context) => {
  const path = join(directory, 'story.tw');
  const source = '::  Start\n';
  const python = (script: string) => spawnSync('python3', ['-c', `import os, sys\n${script}`, path], { encoding: 'utf8' });
  writeFileSync(path, source);
  const darwin = process.platform === 'darwin';
  const hex = '004472616674ff';
  const xattr = (options: string, ...values: string[]) =>
    spawnSync('/usr/bin/xattr', [options, 'user.comment', ...values, path], { encoding: 'utf8' });
  const set = darwin ? xattr('-wx', hex) : python(`try:
    os.setxattr(sys.argv[1], 'user.comment', bytes.fromhex('${hex}'))
except OSError as error:
    import errno
    if error.errno != errno.ENOTSUP:
        raise
    sys.exit(77)`);
  if (!darwin && ((set.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' || set.status === 77)) context.skip();
  expect(set.error).toBeUndefined();
  expect(set.status, set.stderr).toBe(0);
  const expectFormattedWithAttribute = () => {
    expect(readFileSync(path, 'utf8')).toBe(':: Start\n');
    const get = darwin ? xattr('-px') : python("print(os.getxattr(sys.argv[1], 'user.comment').hex())");
    expect(get.status, get.stderr).toBe(0);
    expect(get.stdout.replace(/\s/g, '').toLowerCase()).toBe(hex);
  };

  const result = cli('format', 'story.tw');
  expect(result.status, result.stderr).toBe(0);
  expectFormattedWithAttribute();

  writeFileSync(path, source);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  await withMcp(async client => {
    const response = await client.callTool({ name: 'spindle_format', arguments: { path: 'story.tw' } });
    expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  }, [], { ...process.env, PATH: bin });
  expectFormattedWithAttribute();
});

it.skipIf(process.platform !== 'linux')('formats with no GNU cp or Python and retains mode and ownership (#564, #567)', () => {
  const path = join(directory, 'story.tw');
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const busybox = spawnSync('which', ['busybox'], { encoding: 'utf8' }).stdout?.trim();
  if (busybox) symlinkSync(busybox, join(bin, 'cp'));
  const fd = openSync(path, 'wx');
  let expected;
  try {
    writeFileSync(fd, '::  Start\n');
    const { uid, gid } = fstatSync(fd);
    const group = process.getgroups?.().find(candidate => candidate !== gid) ?? gid;
    if (group !== gid) fchownSync(fd, uid, group);
    fchmodSync(fd, 0o2755);
    const { mode } = fstatSync(fd);
    expect(mode & 0o7777).toBe(0o2755);
    expected = { mode, uid, gid: group };
  } finally {
    closeSync(fd);
  }
  const result = spawnSync(process.execPath, [dist.executable, 'format', 'story.tw'], {
    cwd: directory, encoding: 'utf8', env: { ...process.env, PATH: bin },
  });
  expect(result.status, result.stderr).toBe(0);
  const formatted = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = fstatSync(formatted);
    expect(metadata.isFile()).toBe(true);
    expect(metadata).toMatchObject(expected);
    expect(readFileSync(formatted, 'utf8')).toBe(':: Start\n');
  } finally {
    closeSync(formatted);
  }
});

it.skipIf(process.platform !== 'linux')('preserves named access ACL entries during formatting', (context) => {
  const file = join(directory, 'story.tw');
  writeFileSync(file, '::  Start\n');
  const set = spawnSync('setfacl', ['-m', 'u:12345:r--', file], { encoding: 'utf8' });
  if ((set.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' || set.stderr?.includes('Operation not supported')) context.skip();
  expect(set.status, set.stderr).toBe(0);
  const readAcl = () => spawnSync('getfacl', ['-cn', file], { encoding: 'utf8' });
  const before = readAcl();
  expect(before.status, before.stderr).toBe(0);
  expect(before.stdout).toContain('user:12345:r--');
  const result = cli('format', 'story.tw');
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(file, 'utf8')).toBe(':: Start\n');
  expect(readAcl()).toMatchObject({ status: 0, stdout: before.stdout });
});

it('skips canonical Twee 2 files through modern aliases in either selection order (#566)', async () => {
  const target = join(directory, 'story.tw2');
  const input = '::  Start\n';
  writeFileSync(target, input);
  symlinkSync(target, join(directory, 'alias.tw'));
  for (const paths of [['alias.tw', 'story.tw2'], ['story.tw2', 'alias.tw'], ['alias.tw']]) {
    const result = cli('format', '--check', ...paths);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('Skipped Twee 2 sources');
  }
  const result = cli('format', 'alias.tw');
  expect(result.status, result.stderr).toBe(0);
  expect(await formatFiles('alias.tw', directory)).toMatchObject({ formatted: 0, skipped: expect.stringContaining('Twee 2') });
  expect(readFileSync(target, 'utf8')).toBe(input);
});

it('protects a modern target explicitly selected through a Twee 2 alias in either order (#592)', () => {
  const target = join(directory, 'story.tw');
  const source = '::  Start\n[[Hall]] {unknownMacro}\n:: Hall [chapter] <200,100>\n';
  writeFileSync(target, source);
  symlinkSync('story.tw', join(directory, 'story.tw2'));
  for (const paths of [['story.tw', 'story.tw2'], ['story.tw2', 'story.tw']]) {
    const report = cli('check', '--format=json', ...paths);
    expect(report.stdout).toContain('SP100');
    expect(report.stdout).not.toMatch(/SP002|SP300/);
    for (const options of [['--check'], []]) {
      const formatted = cli('format', ...options, ...paths);
      expect(formatted.status, formatted.stderr).toBe(0);
      expect(formatted.stderr).toContain('Skipped Twee 2 sources');
      expect(readFileSync(target, 'utf8')).toBe(source);
    }
  }
});

it('protects compiler-selected modern targets passed through a Twee 2 alias (#602)', async () => {
  const source = '::  Start\n';
  const target = join(directory, 'story.tw');
  writeFileSync(target, source);
  symlinkSync('story.tw', join(directory, 'legacy.tw2'));
  writeFileSync(join(directory, 'twee-ts.config.json'), '{"sources":["story.tw"]}');
  for (const paths of [['legacy.tw2'], ['story.tw', 'legacy.tw2'], ['legacy.tw2', 'story.tw']]) {
    for (const options of [['--check'], []]) {
      const result = cli('format', ...options, ...paths);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain('Skipped Twee 2 sources');
      expect(readFileSync(target, 'utf8')).toBe(source);
    }
  }
  expect(await formatFiles('legacy.tw2', directory)).toMatchObject({
    formatted: 0, skipped: expect.stringContaining('Twee 2'),
  });
  expect(readFileSync(target, 'utf8')).toBe(source);
});

it('checks the target project for an explicit Twee alias (#426)', async () => {
  mkdirSync(join(directory, 'target'));
  writeFileSync(join(directory, 'target', 'package.json'), '{}');
  writeFileSync(join(directory, 'target', 'meta.tw'), metadata('SugarCube'));
  const source = '::  Start\nUnformatted  \n';
  const target = join(directory, 'target', 'start.tw');
  writeFileSync(target, source);
  symlinkSync(target, join(directory, 'alias.tw'));

  for (const args of [['check'], ['format', '--check'], ['format']]) {
    const result = cli(...args, 'alias.tw');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(skipped);
    expect(readFileSync(target, 'utf8')).toBe(source);
  }
  await withMcp(async client => {
    for (const name of ['spindle_check', 'spindle_format_check', 'spindle_format']) {
      const result = await client.callTool({ name, arguments: { path: 'alias.tw' } });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result.content)).toContain(skipped);
      expect(readFileSync(target, 'utf8')).toBe(source);
    }
  });
});

it.each([
  ['--format', '--severity', 'error'], ['--format=jsno'], ['--severity=errors'], ['--config='],
  ['--other'], ['--max-line-length=1.2'], ['--max-line-length=0'], ['--max-line-length=9007199254740992'],
])('rejects malformed check options %j before resolving inputs (#431)', (...args) => {
  const result = cli('check', ...args, 'missing.tw');
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(args[0].split('=')[0]);
  expect(result.stderr).not.toContain('missing.tw');
  expect(result.stdout).toBe('');
});

it.each(['-v', '--version', '-h', '--help'])('checks the literal file %s after the option terminator (#442)', name => {
  writeFileSync(join(directory, name), ':: Start\n{if true}\n');
  const result = cli('check', '--format=json', '--', name);
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('SP101');
});

it('uses story and macro sources from broad check globs and still accepts explicit alternate extensions (#432)', async () => {
  writeFileSync(join(directory, 'story.tw'), metadata('Spindle') + ':: Start\n{unknownMacro}\n{acme}\n');
  writeFileSync(join(directory, 'macros.js'), 'Story.defineMacro({name:"acme"});');
  writeFileSync(join(directory, 'z-notes.md'), 'Example:\n```twee\n' + metadata('SugarCube') + ':: Start\nExample\n```\n');

  const result = cli('check', '*', '--format=json');
  expect(result.stdout).toContain('Unknown macro {unknownMacro}.');
  expect(result.stdout).not.toContain('Unknown macro {acme}.');
  expect(cli('check', 'z-notes.md').stderr).toContain(skipped);
  await withMcp(async client => {
    const checked = await client.callTool({ name: 'spindle_check', arguments: { path: '*' } });
    expect(checked.isError).toBeFalsy();
    const body = JSON.stringify(checked.content);
    expect(body).toContain('Unknown macro {unknownMacro}.');
    expect(body).not.toContain('Unknown macro {acme}.');
  });
});

it('reports missing literals while accepting empty globs and existing metacharacter filenames (#434)', async () => {
  const filename = 'story[1].tw';
  const story = ':: StoryVariables\n:: Start\nHello\n';
  writeFileSync(join(directory, filename), story);
  for (const args of [['check', '--format=json'], ['format', '--check']]) {
    const missing = cli(...args, filename, 'no-such-file.tw');
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('no-such-file.tw');
    expect(cli(...args, 'missing-*.tw').status).toBe(0);
    expect(cli(...args, filename).status).toBe(0);
    const missingEscaped = cli(...args, 'missing\\[1\\].tw');
    expect(missingEscaped.status).toBe(2);
    expect(missingEscaped.stderr).toContain('missing[1].tw');
    expect(cli(...args, 'missing\\[1\\]*.tw').status).toBe(0);
  }
  expect(cli('format', '--check', 'story\\[1\\].tw')).toMatchObject({ status: 0, stdout: '' });
  await withMcp(async client => {
    for (const name of ['spindle_check', 'spindle_format_check', 'spindle_format']) {
      const missing = await client.callTool({ name, arguments: { path: 'no-such-file.tw' } });
      expect(missing.isError).toBe(true);
      expect(JSON.stringify(missing.content)).toContain('no-such-file.tw');
      const missingEscaped = await client.callTool({ name, arguments: { path: 'missing\\[1\\].tw' } });
      expect(missingEscaped.isError).toBe(true);
      for (const path of [filename, 'missing-*.tw']) {
        expect((await client.callTool({ name, arguments: { path } })).isError).toBeFalsy();
      }
    }
    const escaped = await client.callTool({ name: 'spindle_format_check', arguments: { path: 'story\\[1\\].tw' } });
    expect(escaped.isError).toBeFalsy();
    expect(JSON.stringify(escaped.content)).toContain(filename);
  });
});

it('keeps the macro type of an explicitly selected alias in CLI and MCP check (#440)', async () => {
  writeFileSync(join(directory, 'story.tw'), ':: StoryVariables\n:: Start\n{acme}\n{unknownMacro}\n');
  writeFileSync(join(directory, 'macros.txt'), 'Story.defineMacro({name:"acme"});\nconst sample = `\n:: Sample\n{unknownMacro}\n`;');
  symlinkSync('macros.txt', join(directory, 'macros.js'));

  const result = cli('check', 'story.tw', 'macros.txt', 'macros.js', '--format=json');
  expect(result.stdout).toContain('Unknown macro {unknownMacro}.');
  expect(result.stdout).not.toContain('Unknown macro {acme}.');
  await withMcp(async client => {
    // A standalone macro source must not lint the Twee sample inside its JS template.
    const checked = await client.callTool({ name: 'spindle_check', arguments: { path: 'macros.js' } });
    expect(checked.isError).toBeFalsy();
    expect(JSON.stringify(checked.content)).not.toContain('Unknown macro {unknownMacro}.');
  });
});

it('rejects an explicit macro alias that would replace a discoverable story source (#440)', async () => {
  writeFileSync(join(directory, 'story.tw'), ':: Start\n{unknownMacro}\n');
  writeFileSync(join(directory, 'meta.tw'), metadata('SugarCube'));
  symlinkSync('meta.tw', join(directory, 'meta.js'));
  const result = cli('check', 'story.tw', 'meta.js');
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('Conflicting story and macro source paths');
  expect(result.stderr).toContain('meta.tw');
  expect(result.stderr).toContain('meta.js');
});

it('refuses to check or format when rejected context could determine the story format (#439 and #450)', async () => {
  const source = '::  Start\n<<set $hp to 1>>  \n';
  const selected = join(directory, 'start.tw');
  writeFileSync(selected, source);
  writeFileSync(join(directory, 'meta.tw'), Buffer.concat([
    Buffer.from(metadata('SugarCube') + ':: Credits\nCaf'), Buffer.from([0xe9, 0x0a]),
  ]));
  for (const args of [['format', '--check'], ['format'], ['check']]) {
    const result = cli(...args, 'start.tw');
    expect(result.status).toBe(args[0] === 'check' ? 1 : 2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Cannot determine the story format');
    expect(result.stderr).toContain('Invalid UTF-8');
    expect(readFileSync(selected, 'utf8')).toBe(source);
  }
  await withMcp(async client => {
    for (const name of ['spindle_format_check', 'spindle_format', 'spindle_check']) {
      const result = await client.callTool({ name, arguments: { path: 'start.tw' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('Invalid UTF-8');
      expect(readFileSync(selected, 'utf8')).toBe(source);
    }
  });
  writeFileSync(join(directory, 'meta.tw'), Buffer.concat([
    Buffer.from(':: Credits\nCaf'), Buffer.from([0xe9, 0x0a]),
  ]));
  expect(cli('check', 'start.tw', '--format=json').stdout).toContain('SP102');
  await withMcp(async client => {
    const result = await client.callTool({ name: 'spindle_check', arguments: { path: 'start.tw' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('SP102');
  });
});

it('loads a BOM-prefixed JSON config from discovery or --config (#454)', () => {
  const config = 'spindle.config.json';
  writeFileSync(join(directory, config), '\uFEFF{"macros":{"acme":{}}}');
  writeFileSync(join(directory, 'start.tw'), ':: StoryVariables\n:: Start\n{acme}\n');
  for (const args of [['check'], ['check', '--config', config], ['format', '--check']]) {
    const result = cli(...args, 'start.tw');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('SP100');
  }
});

it('rejects malformed UTF-8 without modifying any selected files (#430)', async () => {
  const valid = join(directory, 'a.tw');
  const invalid = join(directory, 'b.tw');
  const literal = '::  Start\nCaf�\n';
  const bytes = Buffer.concat([Buffer.from('::  Other\nCaf'), Buffer.from([0xe9, 0x0a])]);
  writeFileSync(valid, literal);
  writeFileSync(invalid, bytes);
  for (const args of [['check'], ['format', '--check'], ['format']]) {
    const result = cli(...args, '*.tw');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`Invalid UTF-8 in ${invalid}`);
    expect(readFileSync(valid, 'utf8')).toBe(literal);
    expect(readFileSync(invalid)).toEqual(bytes);
  }
  await withMcp(async client => {
    for (const name of ['spindle_check', 'spindle_format_check', 'spindle_format']) {
      const result = await client.callTool({ name, arguments: { path: '*.tw' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('Invalid UTF-8');
      expect(readFileSync(valid, 'utf8')).toBe(literal);
      expect(readFileSync(invalid)).toEqual(bytes);
    }
  });
  expect(cli('format', 'a.tw').status).toBe(0);
  expect(readFileSync(valid, 'utf8')).toBe(':: Start\nCaf�\n');
});

it.each(['cli', 'mcp'])('preserves a save after reading a later batch input through %s (#433)', async entrypoint => {
  const first = join(directory, 'a.tw');
  const later = join(directory, 'b.tw');
  const edited = ':: Other\nNew draft\n';
  writeFileSync(first, '::  Start\nOriginal\n');
  writeFileSync(later, '::  Other\nOld draft\n');
  const preload = join(directory, 'save-after-read.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.openSync;
    const read = fs.readFileSync;
    let laterFd;
    let saved = false;
    fs.openSync = (path, ...args) => {
      const fd = open(path, ...args);
      if (!saved && path === ${JSON.stringify(later)}) laterFd = fd;
      return fd;
    };
    fs.readFileSync = (path, ...args) => {
      const content = read(path, ...args);
      if (!saved && laterFd !== undefined && path === laterFd) {
        saved = true;
        queueMicrotask(() => fs.writeFileSync(${JSON.stringify(later)}, ${JSON.stringify(edited)}));
      }
      return content;
    };
    syncBuiltinESMExports();
  `);
  if (entrypoint === 'cli') {
    const result = spawnSync(process.execPath, ['--import', preload, dist.executable, 'format', '*.tw'],
      { cwd: directory, encoding: 'utf8' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('File changed while formatting');
  } else {
    await withMcp(async client => {
      const result = await client.callTool({ name: 'spindle_format', arguments: { path: '*.tw' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('File changed while formatting');
    }, ['--import', preload]);
  }
  expect(readFileSync(first, 'utf8')).toBe(':: Start\nOriginal\n');
  expect(readFileSync(later, 'utf8')).toBe(edited);
});

it.each(['a', 'z'])('rejects mixed projects before checking or writing, Spindle sorts as %s (#410)', async spindle => {
  const foreign = spindle === 'a' ? 'z' : 'a';
  const spindleFile = join(spindle, 'story.tw');
  const foreignFile = join(foreign, 'story.tw');
  const source = metadata('Spindle') + '::  Start\n{unrecognizedMacro}\n';
  const literal = metadata('SugarCube') + '::  Start\n<<print `a\n   b`>>\n';
  for (const [root, file, text] of [[spindle, spindleFile, source], [foreign, foreignFile, literal]]) {
    mkdirSync(join(directory, root));
    writeFileSync(join(directory, root, 'package.json'), '{}');
    writeFileSync(join(directory, file), text);
  }
  expect(cli('check', spindle, '--format', 'json').stdout).toContain('SP100');
  expect(cli('format', '--check', foreign).stderr).toContain(skipped);
  for (const args of [['check', '.'], ['format', '--check', '.'], ['format', '.']]) {
    const result = cli(...args);
    expect(result.status).toBeGreaterThan(0);
    expect(result.stderr).toContain('multiple story projects');
  }
  await withMcp(async client => {
    for (const name of ['spindle_check', 'spindle_format_check', 'spindle_format']) {
      const result = await client.callTool({ name, arguments: { path: '.' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('multiple story projects');
    }
  });
  expect(readFileSync(join(directory, spindleFile), 'utf8')).toBe(source);
  expect(readFileSync(join(directory, foreignFile), 'utf8')).toBe(literal);
});

it('keeps markerless sibling context for selected nested files (#411)', async () => {
  rmSync(join(directory, 'package.json'));
  mkdirSync(join(directory, 'chapters'));
  expect(findProjectRoot(join(directory, 'chapters'))).toBe(join(directory, 'chapters'));
  const file = 'chapters/story.tw';
  const source = '::  Start\n[[Hall]]\n{unrecognizedMacro}\n';
  writeFileSync(join(directory, file), source);
  writeFileSync(join(directory, 'meta.tw'), metadata('SugarCube') + ':: Hall\nRoom\n');
  for (const path of [file, '.']) {
    expect(cli('check', path, '--format', 'json').stderr).toContain(skipped);
    expect(cli('format', '--check', path).stderr).toContain(skipped);
  }
  await withMcp(async client => {
    for (const name of ['spindle_check', 'spindle_format_check', 'spindle_format']) {
      const result = await client.callTool({ name, arguments: { path: file } });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain(skipped);
    }
    writeFileSync(join(directory, 'meta.tw'), metadata('Spindle') + ':: Hall\nRoom\n');
    const checked = await client.callTool({ name: 'spindle_check', arguments: { path: file } });
    expect(JSON.stringify(checked.content)).toContain('SP100');
    expect(JSON.stringify(checked.content)).not.toContain('SP300');
  });
  const report = cli('check', file, '--format', 'json');
  expect(report.stdout).toContain('SP100');
  expect(report.stdout).not.toContain('SP300');
  expect(readFileSync(join(directory, file), 'utf8')).toBe(source);
});

it('keeps non-Twee files out of CLI and MCP formatting (#421)', async () => {
  const outside = {
    'macros.js': 'const literal = `a\n    b`;  \n',
    'package.json': '{}  \n',
    'README.md': '# Heading\nLine break  \n',
  };
  for (const [file, text] of Object.entries(outside)) writeFileSync(join(directory, file), text);
  const story = '::  Start\nStory  \n';
  const file = join(directory, 'story.tw');
  writeFileSync(file, story);
  symlinkSync('macros.js', join(directory, 'alias.tw'));
  const check = cli('format', '--check', '*');
  expect(check.status, check.stderr).toBe(1);
  expect(check.stdout).toContain('1 file would be reformatted');
  for (const path of ['macros.js', 'alias.tw']) {
    expect(cli('format', 'story.tw', path).stderr).toContain('Expected a .tw or .twee file');
  }
  expect(readFileSync(file, 'utf8')).toBe(story);
  expect(cli('format', '*').status).toBe(0);
  writeFileSync(file, story);
  await withMcp(async client => {
    for (const name of ['spindle_format_check', 'spindle_format']) {
      for (const path of ['macros.js', 'alias.tw']) {
        const rejected = await client.callTool({ name, arguments: { path } });
        expect(rejected.isError).toBe(true);
        expect(JSON.stringify(rejected.content)).toContain('Expected a .tw or .twee file');
      }
      const result = await client.callTool({ name, arguments: { path: '*' } });
      expect(result.isError).not.toBe(true);
      const data = JSON.parse((result.content as { text: string }[])[0].text);
      expect(data.needsFormatting ?? data.files).toEqual(['story.tw']);
    }
  });
  expect(readFileSync(file, 'utf8')).toBe(':: Start\nStory\n');
  for (const [name, text] of Object.entries(outside)) expect(readFileSync(join(directory, name), 'utf8')).toBe(text);
});

it.each([
  ['--chek'],
  ['--max-line-length', '--check', 'story.tw'],
  ['--max-line-length=40x', 'story.tw'],
  ['--max-line-length=0', 'story.tw'],
  ['--max-line-length=-2', 'story.tw'],
  ['--max-line-length=oops', '--max-line-length=40', 'story.tw'],
].map(args => ({ args })))('rejects invalid formatter options $args before writes (#422)', ({ args }) => {
  const story = '::  Start\nStory  \n';
  const file = join(directory, 'story.tw');
  writeFileSync(file, story);
  const result = cli('format', ...args);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('spindle-lsp format');
  expect(readFileSync(file, 'utf8')).toBe(story);
  expect(cli('format', '--max-line-length', '40', '--check', 'story.tw').status).toBe(1);
  expect(readFileSync(file, 'utf8')).toBe(story);
});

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

it('reports invalid StoryData and enables formatting with compiler trim disabled (#769)', async () => {
  const file = join(directory, 'story.tw');
  const source = ':: StoryTitle\nTrim example\n:: StoryData\n'
    + '\u00a0{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"SugarCube","start":"Hall"}\n'
    + '::   Start\nHello\n:: Hall\nHall\n';
  writeFileSync(file, source);
  writeFileSync(join(directory, 'twee-ts.config.json'), JSON.stringify({ sources: ['story.tw'], trim: false }));
  const builder = new StoryBuilder();
  for (const passage of parseTwee(source, { trim: false }).passages) builder.add(passage, []);
  expect(builder.build().twine2).toMatchObject({ format: '', start: '' });

  const result = cli('check', '--format', 'json');
  expect(result.status, result.stderr + result.stdout).toBe(1);
  expect(JSON.parse(result.stdout).files[0].diagnostics).toContainEqual(expect.objectContaining({ code: 'SP003' }));
  expect(await checkFormatting('story.tw', directory)).toEqual({ needsFormatting: ['story.tw'], alreadyFormatted: [] });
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
