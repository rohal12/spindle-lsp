import { afterEach, expect, it } from 'vitest';
import { compile } from '@rohal12/twee-ts';
import { openPlaySession } from '@rohal12/spindle/play';
import { fileURLToPath } from 'node:url';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));
const script = 'Story.defineMacro({name:"outer",block:true,render(props,ctx){return ctx.renderNodes(props.children);}});';
function source(body: string, implementation: string) {
  return ':: StoryTitle\nChildren\n:: StoryData\n{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n:: StoryVariables\n'
    + `:: Code [script]\n${script}\n${implementation}\n:: Start\n{outer}${body}{/outer}`;
}
it.each(['widget', 'macro'])('counts direct %s invocations with min/max and casing controls (#358)', implementation => {
  for (const [body, codes] of [
    ['', ['SP115']], ['{inner}', []], ['{InNeR}', []],
    ['{inner}{INNER}', ['SP114']], ['{if true}{inner}{/if}', ['SP115']],
    ['<span>{inner}</span>', ['SP115']],
  ] as const) {
    const definition = implementation === 'widget'
      ? ':: Widgets [widget]\n{widget "inner"}Works{/widget}'
      : 'Story.defineMacro({name:"inner",render(){return "Works";}});';
    const model = new WorkspaceModel();
    models.push(model);
    model.macros.loadConfig({ outer: { children: [{ name: 'INNER', min: 1, max: 1 }] } });
    model.initialize(new Map([[uri, source(body, definition)]]));
    expect(computeDiagnostics(uri, model).filter(d => ['SP114', 'SP115'].includes(d.code)).map(d => d.code)).toEqual(codes);
  }
});
it('agrees with the public runtime for an effective widget child (#358)', async () => {
  const text = source('{inner}', ':: Widgets [widget]\n{widget "inner"}Works{/widget}');
  const compiled = await compile({ sources: [{ filename: uri, content: text }], formatId: 'pkg',
    formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))], noRemote: true, useTweegoPath: false });
  expect(compiled.diagnostics.filter(d => d.level === 'error')).toEqual([]);
  const session = await openPlaySession({ html: compiled.output, trusted: true });
  try { expect(await session.observe()).toMatchObject({ text: 'Works', errors: [] }); }
  finally { await session.close(); }
});
