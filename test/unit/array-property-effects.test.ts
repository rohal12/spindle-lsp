import { afterEach, expect, it, vi } from 'vitest';
import { compile } from '@rohal12/twee-ts';
import { openPlaySession } from '@rohal12/spindle/play';
import { fileURLToPath } from 'node:url';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { VariableTracker } from '../../src/core/workspace/variable-tracker.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const { analyzed } = vi.hoisted(() => ({ analyzed: vi.fn() }));
vi.mock('@rohal12/spindle/tooling', async importOriginal => {
  const actual = await importOriginal<typeof import('@rohal12/spindle/tooling')>();
  return { ...actual, analyzeStoryCodeEffects: (...args: Parameters<typeof actual.analyzeStoryCodeEffects>) => {
    analyzed();
    return actual.analyzeStoryCodeEffects(...args);
  } };
});

const uri = 'file:///story.tw';
const other = 'file:///other.tw';
const metadata = ':: StoryTitle\nArrays\n:: StoryData\n{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n';
const models: WorkspaceModel[] = [];
afterEach(() => { models.splice(0).forEach(model => model.dispose()); vi.clearAllMocks(); });
function workspace(source: string, extra: Array<[string, string]> = []) {
  const model = new WorkspaceModel();
  models.push(model);
  model.initialize(new Map([[uri, source], ...extra]));
  return model;
}
function story(body = '{$arr.foo}', declarations = '$arr = []') {
  return `${metadata}:: StoryVariables\n${declarations}\n:: Start\n${body}`;
}
const warnings = (model: WorkspaceModel) => computeDiagnostics(uri, model).filter(d => d.code === 'SP206');

function compileStory(source: string) {
  return compile({ sources: [{ filename: uri, content: source }], formatId: 'pkg',
    formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
    noRemote: true, useTweegoPath: false });
}

it.each([
  '{do}$arr.foo = 7; _v = $arr.foo;{/do}{_v}',
  ':: StoryInit\n{do}Array.prototype.foo = 7;{/do}\n:: Start\n{$arr.foo}',
])('matches the public runtime for defined array properties: %s (#334)', async body => {
  const source = story(body);
  const result = await compileStory(source);
  expect(result.diagnostics.filter(d => d.level === 'error')).toEqual([]);
  const session = await openPlaySession({ html: result.output, trusted: true });
  try { expect(await session.observe()).toMatchObject({ text: '7', errors: [] }); }
  finally { await session.close(); }
  expect(warnings(workspace(source))).toEqual([]);
});

it.each([
  [' [script]', true],
  ['', false],
  [' [script Twine.private]', false],
])('honors compiler script emission from StoryTitle with tags %j (#465)', async (tags, emitted) => {
  const code = 'Array.prototype.foo = 7;';
  const source = story().replace(':: StoryTitle\nArrays', `:: StoryTitle${tags}\n${code}`);
  const result = await compileStory(source);
  expect(result.diagnostics.filter(d => d.level === 'error')).toEqual([]);
  const script = result.output.match(/<script[^>]*id="twine-user-script"[^>]*>(.*?)<\/script>/s)?.[1];
  expect(script).toBeDefined();
  expect(script!.includes(code)).toBe(emitted);
  expect(warnings(workspace(source))).toHaveLength(emitted ? 0 : 1);
});

it.each([
  '{set $arr.foo = 7}',
  '{do}$arr.foo++;{/do}',
  '{do}$arr["foo"] = 7;{/do}',
  '{do}$arr[key] = 7;{/do}',
  '{do}const alias = $arr; alias.foo = 7;{/do}',
  '{do}Object.assign($arr, {foo:7});{/do}',
  '{do}Array.prototype.foo = 7;{/do}',
  '<button onclick="{$arr.foo = 7}">change</button>',
  '{button "{set $arr.foo = 7}change"}go{/button}',
  '{textbox "$arr.foo"}',
  '<script>Array.prototype.foo = 7;</script>',
  '<button onclick="Array.prototype.foo = 7">change</button>',
])('invalidates affected array assumptions across documents: %s (#334)', effect => {
  const model = workspace(story(), [[other, `:: Setter\n${effect}`]]);
  expect(warnings(model)).toEqual([]);
  expect(warnings(model)).toEqual([]);
  model.documents.update(other, ':: Setter\nNo mutation');
  expect(warnings(model)).toHaveLength(1);
  model.documents.update(other, `:: Setter\n${effect}`);
  expect(warnings(model)).toEqual([]);
  model.documents.close(other);
  expect(warnings(model)).toHaveLength(1);
});

it.each([
  ['file:///effects.js', 'Array.prototype.foo = 7;'],
  ['file:///effects.ts', 'Array.prototype.foo = 7;'],
  [other, ':: Code [script]\nArray.prototype.foo = 7;'],
  [other, ':: SaveTitle\nArray.prototype.foo = 7; return "save";'],
])('includes executable non-markup source %s (#334)', (sourceUri, source) => {
  const model = workspace(story(), [[sourceUri, source]]);
  expect(warnings(model)).toEqual([]);
  model.documents.update(sourceUri, '');
  expect(warnings(model)).toHaveLength(1);
  model.documents.update(sourceUri, source);
  expect(warnings(model)).toEqual([]);
  model.documents.close(sourceUri);
  expect(warnings(model)).toHaveLength(1);
});

it('includes declaration initializers and invalidates changed declaration safety (#334)', () => {
  const model = workspace(story('{$arr.foo}', '$arr = []\n$side = (Array.prototype.foo = 7)'));
  expect(warnings(model)).toEqual([]);
  model.documents.update(uri, story());
  expect(warnings(model)).toHaveLength(1);
});

it('keeps a different missing property diagnostic after a known member write (#334)', () => {
  const model = workspace(story('{set $arr.foo = 7}{$arr.foo}{$arr.missing}'));
  expect(warnings(model).map(d => d.message)).toEqual([expect.stringContaining('$arr.missing')]);
});

it('shares whole-story effects across diagnostic requests and refreshes after source changes (#334)', () => {
  const model = workspace(story(), [[other, ':: Other\n{$arr.other}']]);
  expect(warnings(model)).toHaveLength(1);
  expect(computeDiagnostics(other, model).filter(d => d.code === 'SP206')).toHaveLength(1);
  expect(warnings(model)).toHaveLength(1);
  expect(analyzed).toHaveBeenCalledTimes(1);
  model.documents.update(other, ':: Other\n{set $arr.foo = 7}');
  expect(warnings(model)).toEqual([]);
  expect(analyzed).toHaveBeenCalledTimes(2);
  model.documents.close(other);
  expect(warnings(model)).toHaveLength(1);
  expect(analyzed).toHaveBeenCalledTimes(3);
});

it.each([false, true])('uses upstream loop/widget safety while preserving mutation uncertainty: mutation=%s (#869)', mutation => {
  const model = workspace(story('{for @b of $buildings}{row @b}{/for}{$arr.foo}',
    '$arr = []\n$buildings = [{name:"Smelter"}]')
    + '\n:: Widgets [widget]\n{widget "row" @building}'
    + (mutation ? '{do}@building.foo = 7;{/do}' : '{@building.name}') + '{/widget}');
  expect(warnings(model)).toHaveLength(mutation ? 0 : 1);
});

it('preserves missing-property, canonical-index and harmless-array-call controls (#334)', () => {
  const model = workspace(story('{$arr.includes("x")} {$arr.indexOf($needle)} {$arr.0} {$arr.01} {$arr.foo}', '$arr = []\n$needle = "x"'));
  expect(warnings(model).map(d => d.message)).toEqual([
    expect.stringContaining('$arr.01'), expect.stringContaining('$arr.foo'),
  ]);
});

it('invalidates harmless-call facts when another source replaces its callee (#334)', () => {
  const model = workspace(story('{$arr.includes("x")} {$arr.foo}'), [[other, ':: Setter\n{set $arr.includes = custom}']]);
  expect(warnings(model)).toEqual([]);
  model.documents.close(other);
  expect(warnings(model)).toHaveLength(1);
});

it('refreshes declaration-only tracker caches for both namespaces (#334)', () => {
  const tracker = new VariableTracker();
  tracker.parseStoryVariables('$arr = []');
  tracker.parseStoryTransients('%queue = []');
  tracker.scanDocument(uri, ':: Start\n{$arr.foo}{%queue.foo}');
  expect(tracker.getArrayMemberAccesses(uri)).toHaveLength(2);
  tracker.parseStoryTransients('%queue = []\n%side = (Array.prototype.foo = 7)');
  expect(tracker.getArrayMemberAccesses(uri)).toEqual([]);
  tracker.clearStoryTransients();
  expect(tracker.getArrayMemberAccesses(uri)).toHaveLength(1);
  tracker.parseStoryVariables('$arr = []\n$side = (Array.prototype.foo = 7)');
  expect(tracker.getArrayMemberAccesses(uri)).toEqual([]);
  tracker.clearStoryVariables();
  expect(tracker.getArrayMemberAccesses(uri)).toEqual([]);
});

it('keeps missing-property controls beside harmless literal widget parameters (#855)', () => {
  const model = workspace(story('{echo "hello"}{$arr.foo}')
    + '\n:: Widgets [widget]\n{widget "echo" @value}{@value}{/widget}');
  expect(warnings(model)).toHaveLength(1);
});

it.each([
  ['{echo $arr}', 0],
  ['{echo "hello"}', 1],
] as const)('keeps widget alias uncertainty scoped to non-primitive values: %s (#855)', (invocation, count) => {
  const model = workspace(story(`${invocation}{$arr.foo}`)
    + '\n:: Widgets [widget]\n{widget "echo" @value}{do}@value.foo = 7;{/do}{/widget}');
  expect(warnings(model)).toHaveLength(count);
});

it.each([
  '<script src="external.js"></script>',
  '<iframe srcdoc="&lt;script>Array.prototype.foo=7;&lt;/script>"></iframe>',
  '{do}not valid JavaScript !!!{/do}',
  '<button onclick="Array.prototype.foo = &quot;7&quot;">change</button>',
])('treats incomplete or unknown execution conservatively: %s (#334)', effect => {
  expect(warnings(workspace(story(), [[other, `:: Other\n${effect}`]]))).toEqual([]);
});

it('ignores superseded passages and restores safety after removing the replacement (#334)', () => {
  const model = workspace(story(), [[other, ':: Setter\n{set $arr.foo = 7}'],
    ['file:///z.tw', ':: Setter\nNo mutation']]);
  expect(warnings(model)).toHaveLength(1);
  model.documents.close('file:///z.tw');
  expect(warnings(model)).toEqual([]);
});

it.each([
  ':: Draft [Twine.private]\n{do}Array.prototype.foo = 7;{/do}',
  ':: HiddenCode [script Twine.private]\nArray.prototype.foo = 7;',
  ':: StoryTitle\n{do}Array.prototype.foo = 7;{/do}',
  ':: StoryData\n{do}Array.prototype.foo = 7;{/do}',
  ':: StoryData [script]\nArray.prototype.foo = 7;',
  ':: StorySettings\n{do}Array.prototype.foo = 7;{/do}',
])('ignores source passages the compiler omits from execution: %s (#334)', source => {
  expect(warnings(workspace(story(), [['file:///z-omitted.tw', source]]))).toHaveLength(1);
});

it.each([false, true])('resolves duplicate widgets in runtime order regardless of document-open order: reverse=%s (#334)', reverse => {
  const entries: Array<[string, string]> = [
    [uri, story('{echo "hello"}{$arr.foo}')],
    ['file:///a.tw', ':: EarlyWidgets [widget]\n{widget "echo" @value}{@value}{/widget}'],
    ['file:///z.tw', ':: LateWidgets [widget]\n{widget "echo" @value}{do}$arr.foo = 7;{/do}{/widget}'],
  ];
  const model = new WorkspaceModel();
  models.push(model);
  model.initialize(new Map(reverse ? entries.reverse() : entries));
  expect(model.widgets.getEffectiveWidget('echo')?.uri).toBe('file:///z.tw');
  expect(warnings(model)).toEqual([]);
});

it('retains the original compiler slot when a replacement passage defines a widget (#334)', () => {
  const model = workspace(story('{echo "hello"}{$arr.foo}'), [
    ['file:///m.tw', ':: Later [widget]\n{widget "echo" @value}{do}$arr.foo = 7;{/do}{/widget}'],
    ['file:///z.tw', ':: Earlier [widget]\n{widget "echo" @value}{@value}{/widget}'],
    ['file:///a.tw', ':: Earlier [widget]\n{widget "echo" @value}superseded{/widget}'],
  ]);
  expect(model.widgets.getEffectiveWidget('echo')?.uri).toBe('file:///m.tw');
  expect(warnings(model)).toEqual([]);
});
