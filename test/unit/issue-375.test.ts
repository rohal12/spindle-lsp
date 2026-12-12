import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '@rohal12/twee-ts';
import { openPlaySession } from '@rohal12/spindle/play';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeRename } from '../../src/plugins/rename.js';
import { findWidgetReferences } from '../../src/plugins/references.js';
import { computeFoldingRanges } from '../../src/plugins/folding-range.js';
import { getCompletions } from '../../src/plugins/completions.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
const directories: string[] = [];
afterEach(() => {
  models.splice(0).forEach(model => model.dispose());
  directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
});
function workspace(body: string, widgets = '{widget "do"}{@children}{/widget}', script?: string) {
  const model = new WorkspaceModel();
  models.push(model);
  const text = `:: Widgets [widget]\n${widgets}\n:: Start\n${body}`;
  model.initialize(new Map([[uri, text], ...(script ? [['file:///macros.js', script] as [string, string]] : [])]));
  return { model, text };
}

it.each([
  '{do}{print "Hello"}{/do}',
  '{button "{do}{print \'Hello\'}{/do}"}Go{/button}',
  '<span title="{do}{print \'Hello\'}{/do}">Go</span>',
])('renames both heads of the do widget in %s (#375)', body => {
  const { model, text } = workspace(body);
  expect(findWidgetReferences('do', model, false)).toHaveLength(2);
  const edits = computeRename(uri, { line: 1, character: 10 }, 'fresh', model).get(uri)!;
  const changed = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 0, text), edits);
  expect(changed).toContain(body.replace('{do}', '{fresh}').replace('{/do}', '{/fresh}'));
});

it('preserves rendered children after applying a do widget rename (#375)', async () => {
  const { model, text } = workspace('{do}{print "Hello"}{/do}');
  const edits = computeRename(uri, { line: 1, character: 10 }, 'fresh', model).get(uri)!;
  const changed = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 0, text), edits);
  const directory = mkdtempSync(join(tmpdir(), 'spindle-375-'));
  directories.push(directory);
  for (const source of [text, changed]) {
    writeFileSync(join(directory, 'story.tw'), ':: StoryTitle\nExample\n:: StoryData\n{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n:: StoryVariables\n' + source);
    const compiled = await compile({ sources: [directory], formatId: 'pkg',
      formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
      noRemote: true, useTweegoPath: false });
    expect(compiled.diagnostics.filter(d => d.level === 'error')).toEqual([]);
    const session = await openPlaySession({ html: compiled.output, trusted: true });
    try {
      const observed = await session.observe();
      expect(observed.errors).toEqual([]);
      expect(observed.text).toBe('Hello');
    } finally { await session.close(); }
  }
});

it('folds a do widget body using markup rather than JavaScript (#375)', () => {
  const { model } = workspace('{do}\n{print "Hello"}\n{/do}');
  expect(computeFoldingRanges(uri, model).filter(fold => !fold.kind)).toContainEqual({ startLine: 3, endLine: 5 });
});

it.each([
  '{do}{if true}{/}',
  '{button "{do}{if true}{/}"}Go{/button}',
  '<span title="{do}{if true}{/}">Go</span>',
])('suggests inner markup closers in %s (#375)', body => {
  const { model, text } = workspace(body);
  const at = TextDocument.create(uri, 'twee', 0, text).positionAt(text.indexOf('{/}') + 2);
  expect(getCompletions(uri, at, '/', model).map(item => item.label)).toEqual(['{/if}', '{/do}']);
});

it.each([
  '{panel}{tab}Hello{/panel}',
  '{button "{panel}{tab}Hello{/panel}"}Go{/button}',
  '<span title="{panel}{tab}Hello{/panel}">Go</span>',
])('counts a custom branch before a same-name block widget in %s (#375)', body => {
  const { model } = workspace(body, '{widget "tab"}{@children}{/widget}',
    'Story.defineMacro({name:"panel",subMacros:["tab"],render(){return null;}});');
  model.macros.loadConfig({ panel: { children: [{ name: 'tab', min: 1 }] } });
  expect(computeDiagnostics(uri, model).filter(diagnostic => ['SP101', 'SP104', 'SP115'].includes(diagnostic.code as string))).toEqual([]);
  expect(findWidgetReferences('tab', model, false)).toEqual([]);
});

it('keeps builtin do bodies raw and builtin branches owned by their parent (#375)', () => {
  const { model } = workspace('{do}\nconst text = "{if true}";\n{/do}\n{if false}No{else}Yes{/if}', '');
  expect(computeDiagnostics(uri, model).filter(diagnostic => ['SP101', 'SP104'].includes(diagnostic.code as string))).toEqual([]);
  expect(computeFoldingRanges(uri, model).filter(fold => !fold.kind)).toEqual([{ startLine: 3, endLine: 5 }]);
});
