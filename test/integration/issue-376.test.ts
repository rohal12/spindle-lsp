import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPlaySession, resolveStoryHtml } from '@rohal12/spindle/play';
import { runCheck } from '../../src/cli/check.js';
import { checkProject } from '../../src/mcp/server.js';

let directory: string;
const context = ':: StoryTitle\nSelected chapter\n:: StoryData\n'
  + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n'
  + ':: StoryVariables\n$x = 7\n:: Widgets [widget]\n{widget "hello"}Hello{/widget}\n'
  + ':: Hall\nHall\n';
const chapter = ':: Start\n{$x} {hello} [[Hall]]\n';

function write(name: string, text: string): void {
  const path = join(directory, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'spindle-issue-376-'));
  write('package.json', '{}');
  write('context.tw', context);
  write('chapters/story.twee', chapter);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

interface Result { file: string; code: string; message: string }
async function check(entrypoint: string, selector: string, config?: string): Promise<{ code: number; results: Result[] }> {
  if (entrypoint === 'mcp') {
    const { results } = await checkProject(selector, undefined, directory);
    return { code: results.some(d => d.severity === 'error') ? 1 : 0, results };
  }
  const output: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { output.push(args.map(String).join(' ')); });
  try {
    const code = await runCheck(['--format', 'json', ...(config ? ['--config', config] : []), join(directory, selector)]);
    const files = JSON.parse(output.join('\n')).files as Array<{ uri: string; diagnostics: Array<{ code: string; message: string }> }>;
    return { code, results: files.flatMap(file => file.diagnostics.map(d => ({ ...d, file: relative(directory, fileURLToPath(file.uri)) }))) };
  } finally { log.mockRestore(); }
}

const selections = ['chapters/story.twee', 'chapters', 'chapters/*.twee', 'chapters/**/*.twee'];
it.each(['cli', 'mcp'].flatMap(entrypoint => selections.map(selector => ({ entrypoint, selector }))))(
  'loads sibling story context for $entrypoint $selector (#376)', async ({ entrypoint, selector }) => {
    // An unselected error must neither leak into the report nor change the CLI exit status.
    write('unselected.tw', ':: Unselected\n{$unknown}\n');
    expect(await check(entrypoint, selector)).toEqual({ code: 0, results: [] });
    write('chapters/story.twee', ':: Start\n{$missing}\n');
    const result = await check(entrypoint, selector);
    expect(result.code).toBe(1);
    expect(result.results).toEqual([expect.objectContaining({ file: 'chapters/story.twee', code: 'SP200', message: 'Undeclared variable: $missing' })]);
  },
);

it.each(['cli', 'mcp'])('uses ordered context and excludes hidden, build and linked definitions through %s (#376)', async entrypoint => {
  write('a.tw', ':: Early [script]\nStory.defineMacro({name:"if",block:true,render(){}});\n');
  write('z.twee', ':: Late [script]\nStory.defineMacro({name:"if",render(){return "x";}});\n');
  const override = ':: Ignored [script]\nStory.defineMacro({name:"if",block:true,render(){}});\n';
  for (const name of ['node_modules', 'dist', 'build', '.hidden']) write(`${name}/override.tw`, override);
  symlinkSync(join(directory, 'a.tw'), join(directory, 'zz-linked.tw'));
  symlinkSync(join(directory, 'build'), join(directory, 'linked'));
  write('chapters/story.twee', ':: Start\n{if}\n{if}\n');
  expect(await check(entrypoint, 'chapters/*.twee')).toEqual({ code: 0, results: [] });
});

it('retains explicit config precedence while loading sibling context (#376)', async () => {
  write('spindle.config.json', '{"macros":{"other":{}}}');
  write('custom.json', '{"macros":{"custom":{}}}');
  write('chapters/story.twee', chapter + '{custom}\n');
  expect(await check('cli', 'chapters/story.twee', join(directory, 'custom.json'))).toEqual({ code: 0, results: [] });
});

it('agrees with the public compiler and play API for sibling declarations (#376)', async () => {
  const { html, notes } = await resolveStoryHtml({ path: directory });
  expect(notes).toEqual([]);
  const play = await openPlaySession({ html, trusted: true });
  try {
    const observation = await play.observe();
    expect(observation.errors).toEqual([]);
    expect(observation.text).toBe('7\nHello\nHall');
  } finally { await play.close(); }
  expect(await check('mcp', 'chapters/story.twee')).toEqual({ code: 0, results: [] });
  expect(readFileSync(join(directory, 'context.tw'), 'utf8')).toBe(context);
});
