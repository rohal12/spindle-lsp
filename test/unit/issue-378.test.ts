import { afterEach, expect, it } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { computeInlayHints } from '../../src/plugins/inlay-hints.js';
import { getSignatureHelp } from '../../src/plugins/signature.js';
import { findPassageReferences } from '../../src/plugins/references.js';
import { openPlaySession } from '@rohal12/spindle/play';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));

it.each(['@children @label @target:passage', '@label @children @target:passage', '@label @target:passage @children', '@label @target:passage'])(
  'uses positional invocation parameters for %s (#378)', params => {
    const text = `:: StoryVariables\n:: Widgets [widget]\n{widget "box" ${params}}{@label}:{@target}:{@children}{/widget}\n:: Start\n{box "Title" "Hall"}Body{/box}\n:: Hall\nDestination`;
    const model = new WorkspaceModel();
    models.push(model);
    model.initialize(new Map([[uri, text]]));
    expect(computeDiagnostics(uri, model).filter(d => ['SP301', 'SP300'].includes(d.code))).toEqual([]);
    expect(model.widgets.getWidget('box')?.params).toEqual(['@label', '@target']);
    expect(model.widgets.getWidget('box')?.tooling.params).toEqual(params.split(' ').map(p => p.split(':')[0]));
    const hints = computeInlayHints(uri, { start: { line: 4, character: 0 }, end: { line: 5, character: 0 } }, model);
    expect(hints.filter(h => h.kind === 'parameter').map(h => h.label)).toEqual(['@label:', '@target:']);
    const at = TextDocument.create(uri, 'twee', 0, text).positionAt(text.indexOf('"Title"') + 3);
    const help = getSignatureHelp(uri, at, model)!;
    expect(help.signatures[0].label).toBe('{box @label, @target}');
    expect(help.activeParameter).toBe(0);
    expect(findPassageReferences('Hall', model, false)).toHaveLength(1);
    model.documents.update(uri, text.replace('{box "Title" "Hall"}', '{box "Title"}'));
    expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP301').map(d => d.message)).toEqual(['Widget {box} expects 2 argument(s), got 1']);
  },
);

it('accepts an implicit-children-only widget with no positional arguments (#378)', () => {
  const model = new WorkspaceModel();
  models.push(model);
  model.initialize(new Map([[uri, ':: StoryVariables\n:: Widgets [widget]\n{widget "box" @children}{@children}{/widget}\n:: Start\n{box}Body{/box}']]));
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP301')).toEqual([]);
});

it.each(['@children @label @target:passage', '@label @children @target:passage', '@children'])(
  'agrees with public runtime bindings for %s (#378)', async params => {
  const onlyChildren = params === '@children';
  const body = onlyChildren ? '{@children}' : '{@label}:{@target}:{@children}';
  const args = onlyChildren ? '' : ' "Title" "Hall"';
  const session = await openPlaySession({ html: `<tw-storydata name="Children" ifid="W378" startnode="3"><tw-passagedata pid="1" name="StoryVariables"></tw-passagedata><tw-passagedata pid="2" name="Widgets" tags="widget">{widget "box" ${params}}${body}{/widget}</tw-passagedata><tw-passagedata pid="3" name="Start">{box${args}}Body{/box}</tw-passagedata><tw-passagedata pid="4" name="Hall">Destination</tw-passagedata></tw-storydata>`, trusted: true });
  try {
    const observed = await session.observe();
    expect(observed.errors).toEqual([]);
    if (!onlyChildren) expect(observed.text).toContain('Title:Hall:');
    expect(observed.text).toContain('Body');
  } finally { await session.close(); }
});
