import { afterEach, expect, it } from 'vitest';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));

function workspace(parents: string[], body: string, name = 'restricted') {
  const model = new WorkspaceModel();
  models.push(model);
  model.macros.loadConfig({ [name]: { parents } });
  model.initialize(new Map([[uri, ':: StoryVariables\n:: Code [script]\n'
    + (name === 'restricted' ? 'Story.defineMacro({name:"restricted",render(){return "Hello";}});\n' : '')
    + `:: Start\n${body}`]]));
  return model;
}

it('bounds repeated configured-parent summaries without losing diagnostics or ranges (#366)', () => {
  const count = 1000;
  const parents = Array.from({ length: count }, (_, i) => `AllowedParent${i}`);
  const model = workspace(parents, '{restricted}\n'.repeat(count));
  const diagnostics = computeDiagnostics(uri, model).filter(d => d.code === 'SP107');
  expect(diagnostics).toHaveLength(count);
  expect(diagnostics.map(d => d.range)).toEqual(Array.from({ length: count }, (_, i) => ({
    start: { line: 4 + i, character: 0 }, end: { line: 4 + i, character: 12 },
  })));
  expect(diagnostics[0].message).toContain('AllowedParent0, AllowedParent1');
  expect(diagnostics[0].message).toContain('and 995 more parents');
  expect(diagnostics.every(d => d.message.length < 500)).toBe(true);
  expect(JSON.stringify(diagnostics).length).toBeLessThan(500_000);
});

it.each(['restricted', 'option'])('bounds individual parent names for %s constraints (#366)', name => {
  const model = workspace(['LongParent' + 'x'.repeat(20_000)], `{${name}}`, name);
  const diagnostics = computeDiagnostics(uri, model).filter(d => d.code === 'SP107');
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0].message).toContain('LongParent');
  expect(diagnostics[0].message).toContain('…');
  expect(diagnostics[0].message.length).toBeLessThan(200);
  if (name === 'option') expect(diagnostics[0].message).toContain('directly inside');
});

it('checks every full parent name, including omitted names and mixed case (#366)', () => {
  const parents = [...Array.from({ length: 10 }, (_, i) => `Parent${i}`), 'nObR'];
  const model = workspace(parents, '{NOBR}{restricted}{/NOBR}');
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP107')).toEqual([]);

  const longName = 'LongParent' + 'x'.repeat(1000);
  model.macros.loadConfig({ restricted: { parents: [longName] }, [longName]: { container: true } });
  model.documents.update(uri, `:: Start\n{${longName}}{restricted}{/${longName}}`);
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP107')).toEqual([]);
});

it('refreshes the lookup and summary after configured parents change (#366)', () => {
  const model = workspace(['outer'], '{restricted}');
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP107').map(d => d.message))
    .toEqual(['Invalid: {restricted} can only be inside {outer}']);
  model.macros.loadConfig({ restricted: { parents: ['nobr'] } });
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP107').map(d => d.message))
    .toEqual(['Invalid: {restricted} can only be inside {nobr}']);
  model.documents.update(uri, ':: Start\n{nobr}{restricted}{/nobr}');
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP107')).toEqual([]);
});

it.each([
  ['else', '{if true}first{else}second{/if}'],
  ['next', '{timed 1s}first{next}second{/timed}'],
])('checks standalone discovered {%s} while pairing retains builtin branches (#413)', (name, paired) => {
  const model = workspace(['section'], `{${name}}\n${paired}`, name);
  model.documents.open('file:///macros.js', `Story.defineMacro({name:"${name}", render(){return "standalone";}});`);
  const diagnostics = computeDiagnostics(uri, model).filter(d => d.code === 'SP107');
  expect(diagnostics).toMatchObject([{
    message: `Invalid: {${name}} can only be inside {section}`, range: { start: { line: 3, character: 0 } },
  }]);
});
