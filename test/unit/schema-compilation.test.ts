import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { computeRename, RenameError } from '../../src/plugins/rename.js';

const { compiled, summarized } = vi.hoisted(() => ({ compiled: vi.fn(), summarized: vi.fn() }));
vi.mock('../../src/core/parsing/parameter-validator.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/core/parsing/parameter-validator.js')>();
  return { ...actual, Parameters: class extends actual.Parameters {
    constructor(variants: string[]) { compiled(variants); super(variants); }
    passagePositions() { summarized(this); return super.passagePositions(); }
  } };
});

const uri = 'file:///schema.tw';
let model: WorkspaceModel;
afterEach(() => { model?.dispose(); vi.clearAllMocks(); });
function workspace(body: string, parameters: string[]) {
  model = new WorkspaceModel();
  model.macros.loadConfig({ demo: { parameters } });
  model.initialize(new Map([[uri, `:: Hall\nHello\n:: StoryVariables\n:: Start\n${body}`]]));
  return model;
}
const errors = () => computeDiagnostics(uri, model).filter(d => /^SP1(08|09|10|11)$/.test(d.code));
const rename = () => computeRename(uri, { line: 0, character: 4 }, 'Lobby', model);
const compilations = (schema: string[]) => compiled.mock.calls.filter(([variants]) => variants === schema).length;

it.each([8, 16, 32])('compiles once across %i calls, diagnostics, passage summaries and rename (#403)', count => {
  const literal = 'A'.repeat(count * 1000) + 'end';
  const schema = [JSON.stringify(literal)];
  workspace('{demo "bad"}\n'.repeat(count) + `{demo ${JSON.stringify(literal)}}`, schema);
  for (let request = 0; request < 2; request++) {
    expect(errors()).toHaveLength(count);
    expect(rename().get(uri)).toHaveLength(1);
    model.macros.toolingMacros();
  }
  expect(compilations(schema)).toBe(1);
  const parameters = model.macros.getParameters('DEMO');
  expect(summarized.mock.calls.filter(([value]) => value === parameters)).toHaveLength(1);
  // Discovery creates fresh MacroInfo objects without changing the configured schema.
  model.documents.open('file:///macro.js', 'Story.defineMacro({name:"demo",render(){return null;}});');
  expect(errors()).toHaveLength(count);
  expect(rename().get(uri)).toHaveLength(1);
  expect(compilations(schema)).toBe(1);
});

it('refreshes literal matching, empty schemas and supplement fallback after config changes (#403)', () => {
  workspace('{demo "old"}', ['"old"']);
  model.macros.loadConfig({});
  model.macros.loadSupplements({ demo: { parameters: ['"fallback"'] } });
  model.macros.loadConfig({ demo: { parameters: ['"old"'] } });
  expect(errors()).toEqual([]);
  model.macros.loadConfig({ demo: { parameters: ['"new"'] } });
  expect(errors()).toMatchObject([{ code: 'SP109', message: '{demo}: Expected literal \'new\'' }]);
  model.macros.loadConfig({ demo: { parameters: [] } });
  expect(errors()).toMatchObject([{ code: 'SP108' }]);
  model.macros.loadConfig({});
  expect(errors()).toMatchObject([{ code: 'SP109', message: '{demo}: Expected literal \'fallback\'' }]);
  model.macros.loadSupplements({ demo: { parameters: ['text'] } });
  expect(errors()).toEqual([]);
  model.macros.addMacro({ name: 'demo', parameters: ['number'] });
  expect(errors()).toMatchObject([{ code: 'SP109', message: '{demo}: Argument is not a number' }]);
});

it('refreshes passage roles on replacement and removal, including ambiguous summaries (#403)', () => {
  workspace('{demo "Hall"}', ['string']);
  expect(rename().get(uri)).toHaveLength(1);
  model.macros.loadConfig({ demo: { parameters: ['passage'] } });
  expect(rename().get(uri)).toHaveLength(2);
  model.macros.loadConfig({ demo: { parameters: ['...passage'] } });
  for (let request = 0; request < 2; request++) expect(rename).toThrow(RenameError);
  model.macros.loadConfig({});
  expect(rename().get(uri)).toHaveLength(1);
});

it('remembers malformed schemas without suppressing independent errors and recovers on replacement (#403)', () => {
  const schema = ['nosuchtype'];
  workspace('{demo 1}\n'.repeat(32) + '{other "wrong"}', schema);
  model.macros.loadConfig({ demo: { parameters: schema }, other: { parameters: ['number'] } });
  const before = compilations(schema);
  for (let request = 0; request < 2; request++) {
    expect(errors()).toMatchObject([{ code: 'SP109', message: '{other}: Argument is not a number' }]);
    expect(rename).toThrow(RenameError);
  }
  expect(compilations(schema) - before).toBe(1);
  model.macros.loadConfig({ demo: { parameters: ['number'] } });
  expect(errors()).toEqual([]);
  expect(rename().get(uri)).toHaveLength(1);
});
