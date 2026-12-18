import { afterEach, expect, it } from 'vitest';
import { compile } from '@rohal12/twee-ts';
import { openPlaySession } from '@rohal12/spindle/play';
import { fileURLToPath } from 'node:url';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeRename, prepareRename } from '../../src/plugins/rename.js';
import { findReferences, findWidgetReferences } from '../../src/plugins/references.js';
import { getDefinition } from '../../src/plugins/definition.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { getCompletions } from '../../src/plugins/completions.js';
import { getHoverInfo } from '../../src/plugins/hover.js';
import { getSignatureHelp } from '../../src/plugins/signature.js';
import { computeInlayHints } from '../../src/plugins/inlay-hints.js';
import { computeCodeLenses } from '../../src/plugins/code-lens.js';

const uri = 'file:///story.tw';
const metadata = ':: StoryTitle\nExample\n:: StoryData\n'
  + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));
function workspace(text: string) {
  const model = new WorkspaceModel();
  models.push(model);
  model.initialize(new Map([[uri, text]]));
  return model;
}
async function play(text: string) {
  const result = await compile({
    sources: [{ filename: uri, content: text }], formatId: 'pkg',
    formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
    noRemote: true, useTweegoPath: false,
  });
  expect(result.diagnostics.filter(d => d.level === 'error')).toEqual([]);
  return openPlaySession({ html: result.output, trusted: true });
}

it.each(['listbox', 'cycle'])('preserves parent-owned %s options when renaming the option widget (#206)', async control => {
  const text = metadata + ':: StoryVariables\n$x = "A"\n:: W [widget]\n'
    + '{widget "option" @value}Widget:{@value}{/widget}\n:: Start\n{option "standalone"}\n'
    + `{${control} "$x"}{option "A"}{OpTiOn "B"}{/${control}}`;
  const model = workspace(text);
  const doc = TextDocument.create(uri, 'twee', 1, text);
  const choice = doc.positionAt(text.indexOf('{option "A"}') + 2);
  expect(prepareRename(uri, choice, model)).toBeNull();
  expect(computeRename(uri, choice, 'choose', model).size).toBe(0);
  expect(findReferences(uri, choice, model, true)).toEqual([]);
  expect(getDefinition(uri, choice, model)).toBeNull();
  expect(findWidgetReferences('option', model, false)).toHaveLength(1);
  const definition = model.widgets.getWidget('option')!;
  const call = doc.positionAt(text.indexOf('{option "standalone"}') + 2);
  expect(prepareRename(uri, call, model)?.placeholder).toBe('option');
  const edits = computeRename(uri, definition.nameRange.start, 'choose', model).get(uri)!;
  expect(computeRename(uri, call, 'choose', model).get(uri)).toEqual(edits);
  expect(edits).toHaveLength(2);
  const renamed = TextDocument.applyEdits(doc, edits);
  expect(renamed).toContain(`{${control} "$x"}{option "A"}{OpTiOn "B"}{/${control}}`);
  expect(renamed).toContain('{choose "standalone"}');
  for (const source of [text, renamed]) {
    const session = await play(source);
    try {
      const observation = await session.observe();
      expect(observation.errors).toEqual([]);
      expect(observation.text).toContain('Widget:standalone');
      expect(observation.actions.find(action => action.type === control)?.options).toEqual(['A', 'B']);
    } finally { await session.close(); }
  }
});

it('retains genuine nested, label and attribute calls and respects replacement controls (#206)', () => {
  const text = metadata + ':: StoryVariables\n$x = "A"\n:: W [widget]\n'
    + '{widget "option" @value}Widget:{@value}{/widget}\n:: Start\n'
    + '{listbox "$x"}{option "A"}<span>{option "nested"}</span>{/listbox}\n'
    + '<span title="{option \'attribute\'}">x</span>\n{button "{option \'label\'}"}x{/button}';
  const model = workspace(text);
  expect(findWidgetReferences('option', model, false)).toHaveLength(3);
  const extra = 'file:///z.tw';
  model.documents.open(extra, ':: Controls [widget]\n{widget "listbox" @name}{@children}{/widget}');
  expect(findWidgetReferences('option', model, false)).toHaveLength(4);
  model.documents.close(extra);
  expect(findWidgetReferences('option', model, false)).toHaveLength(3);
});

it.each(['listbox', 'cycle'])('only shows option widget help on genuine invocations inside %s (#234)', control => {
  const text = metadata + ':: StoryVariables\n$x = "A"\n:: W [widget]\n'
    + '{widget "option" @widgetOnly}Widget:{@widgetOnly}{/widget}\n:: Start\n'
    + '{option "standalone"}\n'
    + `{${control} "$x"}{option "A"}{OpTiOn "B"}<span>{option "nested"}</span>{/${control}}\n`
    + '<span title="{option \'attribute\'}">x</span>\n{button "{option \'label\'}"}x{/button}';
  const model = workspace(text);
  const doc = TextDocument.create(uri, 'twee', 1, text);
  for (const value of ['"A"', '"B"']) {
    const start = text.indexOf(value, text.indexOf(`{${control}`));
    expect(getHoverInfo(uri, doc.positionAt(start - 3), model)?.contents ?? '').not.toContain('widgetOnly');
    expect(getSignatureHelp(uri, doc.positionAt(start + 1), model)).toBeNull();
  }
  const range = { start: doc.positionAt(text.indexOf(':: Start')), end: doc.positionAt(text.length) };
  expect(computeInlayHints(uri, range, model).filter(h => h.label === '@widgetOnly:')).toHaveLength(4);
  for (const value of ['"standalone"', '"nested"', "'attribute'", "'label'"]) {
    const start = text.indexOf(value);
    expect(getHoverInfo(uri, doc.positionAt(start - 3), model)?.contents).toContain('widgetOnly');
    expect(getSignatureHelp(uri, doc.positionAt(start + 1), model)?.signatures[0].label).toContain('@widgetOnly');
  }
  // Replacing the built-in control makes its former option clause a widget call.
  model.documents.open('file:///z.tw', `:: Controls [widget]\n{widget "${control}" @name}{@children}{/widget}`);
  const option = text.indexOf('"A"', text.indexOf(`{${control}`));
  expect(getSignatureHelp(uri, doc.positionAt(option + 1), model)?.signatures[0].label).toContain('@widgetOnly');
  expect(computeInlayHints(uri, range, model).filter(h => h.label === '@widgetOnly:')).toHaveLength(6);
  model.documents.close('file:///z.tw');
  expect(getSignatureHelp(uri, doc.positionAt(option + 1), model)).toBeNull();
});

it.each(['\n', '\r\n'])('preserves registration syntax for a widget named widget (EOL %j, #229)', async eol => {
  const text = (metadata + ':: StoryVariables\n:: W [widget]\n'
    + '{widget "widget" @value}Output:{@value}:{@children}{/widget}\n'
    + '{widget "other"}Other{/widget}\n:: Start\n{widget "hello"}Body{/widget}').replaceAll('\n', eol);
  const model = workspace(text);
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP301')).toEqual([]);
  const doc = TextDocument.create(uri, 'twee', 1, text);
  const registration = doc.positionAt(text.indexOf('{widget "other"}') + 2);
  expect(prepareRename(uri, registration, model)).toBeNull();
  expect(findReferences(uri, registration, model, false)).toEqual([]);
  expect(findWidgetReferences('widget', model, false, false)).toHaveLength(1);
  expect(findWidgetReferences('widget', model, false)).toHaveLength(2);
  const edits = computeRename(uri, model.widgets.getWidget('widget')!.nameRange.start, 'renamed', model).get(uri)!;
  expect(edits).toHaveLength(3);
  const renamed = TextDocument.applyEdits(doc, edits);
  expect(renamed).toContain('{widget "renamed" @value}Output:{@value}:{@children}{/widget}');
  expect(renamed).toContain('{widget "other"}Other{/widget}');
  expect(renamed).toContain('{renamed "hello"}Body{/renamed}');
  for (const source of [text, renamed]) {
    const session = await play(source);
    try {
      const observation = await session.observe();
      expect(observation.errors).toEqual([]);
      expect(observation.text).toContain('Output:hello:');
      expect(observation.text).toContain('Body');
    } finally { await session.close(); }
  }
  model.documents.update(uri, text.slice(0, text.indexOf(':: Start')) + ':: Start\nNo calls');
  expect(model.widgets.isInvoked('widget')).toBe(false);
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP303').map(d => d.message)).toContain('Widget "widget" is defined but never invoked in the workspace');
});

it('offers navigable bracket destinations while retaining special passages for includes (#202)', async () => {
  const text = metadata + ':: StoryVariables\n:: StoryInit\n:: Start\n[[Ha]]\n:: Hall\nNormal';
  const model = workspace(text);
  const doc = TextDocument.create(uri, 'twee', 1, text);
  const position = doc.positionAt(text.indexOf('[[Ha]]') + 4);
  const items = getCompletions(uri, position, undefined, model);
  expect(items.map(item => item.label)).toContain('Hall');
  expect(items.map(item => item.label)).not.toContain('StoryInit');
  expect(items.map(item => item.label)).not.toContain('StoryVariables');
  const item = items.find(item => item.label === 'Hall')!;
  const applied = TextDocument.applyEdits(doc, [{
    range: { start: doc.positionAt(text.indexOf('[[Ha]]') + 2), end: position },
    newText: item.insertText ?? item.label,
  }]);
  const session = await play(applied);
  try {
    const observation = await session.observe();
    const action = observation.actions.find(action => action.type === 'link')!;
    const next = await session.step(action.id);
    expect(next.passage).toBe('Hall');
    expect(next.errors).toEqual([]);
  } finally { await session.close(); }
  model.documents.update(uri, applied.replace('[[Hall]]', '{include "StoryInit"}'));
  expect(computeDiagnostics(uri, model).filter(d => d.severity === 'error')).toEqual([]);
});

it.each(['listbox', 'cycle'])('uses runtime ownership for unfinished %s option signatures (#234)', control => {
  const header = metadata + ':: StoryVariables\n$x = "A"\n:: W [widget]\n'
    + '{widget "option" @widgetOnly}Widget:{@widgetOnly}{/widget}\n:: Start\n';
  for (const [body, invocation] of [
    ['{option "A', true],
    [`{${control} "$x"}{option "A`, false],
    [`{${control} "$x"}{OpTiOn "A`, false],
    [`{${control} "$x"}{button "label"}{option "A`, true],
    [`{${control} "$x"}{button "{option \\"A`, true],
    [`{${control} "$x"}<span title='{option "A`, true],
    [`<span title='{${control} "$x"}{option "A`, false],
    [`{${control} "$x"}[[{option "A`, true],
  ] as const) {
    const text = header + body;
    const model = workspace(text);
    const doc = TextDocument.create(uri, 'twee', 1, text);
    const help = () => getSignatureHelp(uri, doc.positionAt(text.length), model);
    if (invocation) expect(help()?.signatures[0].label, body).toBe(body.includes('OpTiOn') ? '{OpTiOn @widgetOnly}' : '{option @widgetOnly}');
    else expect(help(), body).toBeNull();
    // Effective widget replacement removes the built-in parent's ownership.
    model.documents.open('file:///control.tw', `:: Controls [widget]\n{widget "${control}" @name}{@children}{/widget}`);
    expect(help()?.signatures[0].label, body).toBe(body.includes('OpTiOn') ? '{OpTiOn @widgetOnly}' : '{option @widgetOnly}');
    model.documents.close('file:///control.tw');
    if (!invocation) expect(help(), body).toBeNull();
  }
});

it.each(['[[Hall]]', '[[Go->Hall]]', '[[Hall<-Go]]', '[[Go|Hall]]', '[[.choice Go->Hall]]'])(
  'counts %s as an implicit link widget call and refuses a partial rename (#405)', async bracket => {
    const text = metadata + ':: StoryVariables\n:: W [widget]\n'
      + '{widget "LiNk" @a @b}OVERRIDE:{@a}:{@b}{/widget}\n:: Start\n' + bracket + '\n:: Hall\nRoom';
    const model = workspace(text);
    const widget = model.widgets.getWidget('link')!;
    const doc = TextDocument.create(uri, 'twee', 1, text);
    expect(findWidgetReferences('link', model, false)).toEqual([{
      uri, range: { start: doc.positionAt(text.indexOf(bracket)), end: doc.positionAt(text.indexOf(bracket) + bracket.length) },
      implicit: true,
    }]);
    expect(findReferences(uri, widget.nameRange.start, model, true)).toHaveLength(2);
    expect(model.widgets.isInvoked('link')).toBe(true);
    expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP303')).toEqual([]);
    expect(computeCodeLenses(uri, model).find(lens => lens.range.start.line === widget.range.start.line)?.command.title).toBe('1 usage');
    expect(() => computeRename(uri, widget.nameRange.start, 'customlink', model)).toThrow(/bracket/i);
    // A case-only rename keeps the implicit dispatch and edits only the declaration.
    const edits = computeRename(uri, widget.nameRange.start, 'link', model).get(uri)!;
    expect(edits).toHaveLength(1);
    const changed = TextDocument.applyEdits(doc, edits);
    for (const source of [text, changed]) {
      const session = await play(source);
      try {
        const observation = await session.observe();
        expect(observation.errors).toEqual([]);
        expect(observation.text).toBe(`OVERRIDE:${bracket === '[[Hall]]' ? 'Hall' : 'Go'}:Hall`);
        expect(observation.actions).toEqual([]);
      } finally { await session.close(); }
    }
  },
);

it('counts mixed calls across documents, rejects rename from either origin, and invalidates on changes (#405)', () => {
  const text = metadata + ':: StoryVariables\n:: W [widget]\n'
    + '{widget "link" @a @b}{@a}:{@b}{/widget}\n:: Start\n{link "Go" "Hall"}\n:: Hall\nRoom';
  const model = workspace(text);
  const widget = model.widgets.getWidget('link')!;
  const extra = 'file:///other.tw';
  model.documents.open(extra, ':: Other\r\n[[.choice Go->Hall]]');
  expect(findWidgetReferences('link', model, false)).toHaveLength(2);
  expect(findWidgetReferences('link', model, false).find(ref => ref.uri === extra)?.range).toEqual({
    start: { line: 1, character: 0 }, end: { line: 1, character: 20 },
  });
  const call = TextDocument.create(uri, 'twee', 1, text).positionAt(text.indexOf('{link "Go"') + 2);
  for (const position of [widget.nameRange.start, call]) {
    expect(() => computeRename(uri, position, 'customlink', model)).toThrow(/bracket/i);
  }
  const edits = computeRename(uri, call, 'LINK', model).get(uri)!;
  expect(edits).toHaveLength(2);
  model.documents.update(extra, ':: Other\nNo links');
  expect(findWidgetReferences('link', model, false)).toHaveLength(1);
  expect(computeRename(uri, call, 'customlink', model).get(uri)).toHaveLength(2);
  model.documents.update(uri, text.replace('{link "Go" "Hall"}', 'No links'));
  expect(model.widgets.isInvoked('link')).toBe(false);
  expect(computeDiagnostics(uri, model).filter(d => d.code === 'SP303')).toHaveLength(1);
});

it.each([false, true])('allows link widget rename with a superseded bracket call, cross-file=%s (#416)', crossFile => {
  const setup = ':: W [widget]\n{widget "link" @a @b}{@a}:{@b}{/widget}\n:: Start\n[[Go->Hall]]\n';
  const live = ':: Start\n{link "Go" "Hall"}\n:: Hall\nRoom';
  const model = workspace(setup + (crossFile ? '' : live));
  const liveUri = crossFile ? 'file:///z.tw' : uri;
  if (crossFile) model.documents.open(liveUri, live);
  const widget = model.widgets.getWidget('link')!;
  const counts = () => computeCodeLenses(uri, model).find(lens => lens.range.start.line === widget.range.start.line)?.command.title;
  expect(counts()).toBe('1 usage');
  const edits = computeRename(uri, widget.nameRange.start, 'customlink', model);
  const changed = TextDocument.applyEdits(TextDocument.create(liveUri, 'twee', 1, model.documents.getText(liveUri)!), edits.get(liveUri)!);
  expect(changed).toContain('{customlink "Go" "Hall"}');
  expect(findWidgetReferences('link', model, false)).toHaveLength(1);
  model.documents.update(liveUri, (crossFile ? '' : setup) + live.replace('{link "Go" "Hall"}', '[[Go->Hall]]'));
  expect(() => computeRename(uri, widget.nameRange.start, 'customlink', model)).toThrow(/bracket/i);
});

it('retains literal brackets in comments, raw code, labels and attributes (#405)', async () => {
  const text = metadata + ':: StoryVariables\n$x = 1\n:: W [widget]\n'
    + '{widget "link" @a @b}{@a}:{@b}{/widget}\n:: Start\n'
    + '<!-- [[Hall]] -->\n{do}const x = "[[Hall]]";{/do}\n'
    + '{button "[[Hall]]"}body{/button}\n<span title="[[Hall]]">body</span>\n'
    + '{button "{$x} [[Go->Hall]]"}body{/button}\n<span title="{$x} [[Go->Hall]]">body</span>\n'
    + '[[Real->Hall]]\n:: Hall\nRoom';
  const model = workspace(text);
  const doc = TextDocument.create(uri, 'twee', 1, text);
  expect(findWidgetReferences('link', model, false).map(ref => doc.getText(ref.range))).toEqual(['[[Real->Hall]]']);
  const widget = model.widgets.getWidget('link')!;
  expect(computeCodeLenses(uri, model).find(lens => lens.range.start.line === widget.range.start.line)?.command.title).toBe('1 usage');
  expect(() => computeRename(uri, widget.nameRange.start, 'customlink', model)).toThrow(/bracket/i);
  const literalOnly = text.replace('[[Real->Hall]]', '');
  model.documents.update(uri, literalOnly);
  expect(findWidgetReferences('link', model, false)).toEqual([]);
  const edits = computeRename(uri, widget.nameRange.start, 'customlink', model).get(uri)!;
  expect(edits).toHaveLength(1);
  const changed = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, literalOnly), edits);
  for (const source of [literalOnly, changed]) {
    const session = await play(source);
    try {
      const observation = await session.observe();
      expect(observation.errors).toEqual([]);
      expect(observation.actions.map(action => action.label)).toEqual(['[[Hall]]', '1 [[Go->Hall]]']);
    } finally { await session.close(); }
  }
});

it('retains builtin bracket navigation without a link widget (#405)', async () => {
  const text = metadata + ':: StoryVariables\n:: Start\n[[Go->Hall]]\n:: Hall\nRoom';
  const model = workspace(text);
  expect(findWidgetReferences('link', model, false)).toEqual([]);
  const session = await play(text);
  try {
    const observation = await session.observe();
    expect(observation.errors).toEqual([]);
    expect(observation.text).toBe('Go');
    expect(observation.actions).toEqual([expect.objectContaining({ type: 'link', target: 'Hall' })]);
  } finally { await session.close(); }
});

it('rejects a rename onto link that would capture existing bracket calls (#405)', () => {
  const text = metadata + ':: StoryVariables\n:: W [widget]\n'
    + '{widget "caption" @a @b}{@a}:{@b}{/widget}\n:: Start\n[[Hall]]\n:: Hall\nRoom';
  const model = workspace(text);
  // Configuring link's signature must retain the existing macro-name collision guard.
  model.macros.loadConfig({ link: { parameters: [] } });
  expect(() => computeRename(uri, model.widgets.getWidget('caption')!.nameRange.start, 'link', model)).toThrow();
});
