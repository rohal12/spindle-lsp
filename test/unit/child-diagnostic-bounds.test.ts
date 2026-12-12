import { afterEach, expect, it } from 'vitest';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));
function workspace(name: string, body: string, constraint: { min?: number; max?: number }) {
  const model = new WorkspaceModel();
  models.push(model);
  model.macros.loadConfig({ box: { container: true, children: [{ name, ...constraint }] }, [name]: {} });
  model.initialize(new Map([[uri, `:: StoryVariables\n:: Start\n${body}`]]));
  return model;
}
const children = (model: WorkspaceModel) => computeDiagnostics(uri, model).filter(d => ['SP114', 'SP115'].includes(d.code));

it.each([128, 512, 1024])('bounds repeated missing-child names for %i invocations (#390)', count => {
  const name = 'Child' + 'x'.repeat(32 * count);
  const diagnostics = children(workspace(name, '{box}{/box}\n'.repeat(count), { min: 1 }));
  expect(diagnostics).toHaveLength(count);
  expect(diagnostics.every(d => d.message.length < 150 && d.message.includes('…'))).toBe(true);
  expect(diagnostics.map(d => d.range)).toEqual(Array.from({ length: count }, (_, i) => ({
    start: { line: 2 + i, character: 0 }, end: { line: 2 + i, character: 5 },
  })));
  expect(JSON.stringify(diagnostics).length).toBeLessThan(400 * count);
});

it.each(['child', 'Child' + 'x'.repeat(1000)])('matches full child identities for %s (#390)', name => {
  expect(children(workspace(name, `{box}{${name.toUpperCase()}}{/box}`, { min: 1, max: 1 }))).toEqual([]);
  const diagnostics = children(workspace(name, `{box}{${name}}{/box}`, { max: 0 }));
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({ code: 'SP114', message: `Too many {${name.length > 64 ? name.slice(0, 64) + '…' : name}} in {box} (max 0, found 1)` });
  expect(diagnostics[0].message.length).toBeLessThan(150);
});

it('keeps ordinary missing-child messages unchanged (#390)', () => {
  expect(children(workspace('child', '{box}{/box}', { min: 1 }))).toEqual([
    expect.objectContaining({ code: 'SP115', message: 'Too few {child} in {box} (min 1, found 0)' }),
  ]);
});
