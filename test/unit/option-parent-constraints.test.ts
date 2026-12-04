import { afterEach, expect, it } from 'vitest';
import { compile } from '@rohal12/twee-ts';
import { openPlaySession } from '@rohal12/spindle/play';
import { fileURLToPath } from 'node:url';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));

function source(body: string) {
  return ':: StoryTitle\nExample\n:: StoryData\n'
    + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n'
    + ':: StoryVariables\n$x = "A"\n:: Code [script]\n'
    + 'Story.defineMacro({name:"outer",block:true,render(props,ctx){return ctx.renderNodes(props.children);}});\n'
    + 'Story.defineMacro({name:"option",render(){return "Works";}});\n'
    + `:: Start\n${body}\n`;
}

function workspace(text: string) {
  const model = new WorkspaceModel();
  models.push(model);
  model.macros.loadConfig({ option: { parents: ['outer'] } });
  model.initialize(new Map([[uri, text]]));
  return model;
}

it.each([
  '{outer}{option}{/outer}',
  '{outer}<span>{OpTiOn}</span>{/outer}',
  '{OUTER}{nobr}{option}{/nobr}{/OUTER}',
])('accepts a real custom option invocation under its configured ancestor: %s (#363)', async body => {
  const text = source(body);
  const result = await compile({
    sources: [{ filename: uri, content: text }], formatId: 'pkg',
    formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
    noRemote: true, useTweegoPath: false,
  });
  expect(result.diagnostics.filter(d => d.level === 'error')).toEqual([]);
  const session = await openPlaySession({ html: result.output, trusted: true });
  try {
    const observed = await session.observe();
    expect(observed.errors).toEqual([]);
    expect(observed.text).toContain('Works');
  } finally { await session.close(); }
  expect(computeDiagnostics(uri, workspace(text)).filter(d => d.severity === 'error')).toEqual([]);
});

it.each(['listbox', 'cycle'])('leaves builtin %s option values to their owner (#364)', async control => {
  const text = source(`{${control} "$x"}{option "A"}{OpTiOn "B"}{/${control}}`);
  const model = workspace(text);
  const calls = model.markup.get(uri)!.passages.at(-1)!.invocations;
  expect(calls.map(call => call.name.toLowerCase())).toEqual([control]);
  const result = await compile({
    sources: [{ filename: uri, content: text }], formatId: 'pkg',
    formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
    noRemote: true, useTweegoPath: false,
  });
  expect(result.diagnostics.filter(d => d.level === 'error')).toEqual([]);
  const session = await openPlaySession({ html: result.output, trusted: true });
  try {
    const observed = await session.observe();
    expect(observed.errors).toEqual([]);
    expect(observed.text).not.toContain('Works');
    expect(observed.actions.find(action => action.type === control)?.options).toEqual(['A', 'B']);
  } finally { await session.close(); }
  expect(computeDiagnostics(uri, model).filter(d => d.severity === 'error')).toEqual([]);
});

it.each([
  '{option}',
  '{outer}<span title="{option}">x</span>{/outer}',
  '{outer}{link "{option}" "Start"}x{/link}{/outer}',
  '{listbox "$x"}{option "A"}<span title="{option}">x</span>{/listbox}',
])('still constrains real invocations in independent markup regions: %s (#363, #364)', body => {
  const diagnostics = computeDiagnostics(uri, workspace(source(body))).filter(d => d.code === 'SP107');
  expect(diagnostics).toMatchObject([{ message: 'Invalid: {option} can only be inside {outer}' }]);
});

it.each(['listbox', 'cycle'])('classifies %s values inside labels and attributes independently (#364)', control => {
  const choices = `{${control} '$x'}{option 'A'}{/${control}}`;
  for (const body of [`<span title="${choices}">x</span>`, `{link "${choices}" "Start"}x{/link}`]) {
    expect(computeDiagnostics(uri, workspace(source(body))).filter(d => d.severity === 'error')).toEqual([]);
  }
});

it('refreshes custom constraints when calls change to parent-owned values and back (#364)', () => {
  const model = workspace(source('{option}'));
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP107')).toHaveLength(1);
  model.documents.update(uri, source('{listbox "$x"}{option "A"}{/listbox}'));
  expect(computeDiagnostics(uri, model).filter(d => d.severity === 'error')).toEqual([]);
  model.documents.update(uri, source('{option}'));
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP107')).toHaveLength(1);
});
