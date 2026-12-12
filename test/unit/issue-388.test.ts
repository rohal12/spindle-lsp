import { afterEach, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { compile } from '@rohal12/twee-ts';
import { openPlaySession } from '@rohal12/spindle/play';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeRename } from '../../src/plugins/rename.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));
function workspace(source: string) {
  const model = new WorkspaceModel();
  models.push(model);
  model.initialize(new Map([[uri, source]]));
  return model;
}
const cases = ['1a', '1e2', '01'].flatMap(name =>
  ['literal', 'target', 'default'].flatMap(form => [0, 1, 2].map(depth => ({ name, form, depth }))),
);
function renamed({ name, form, depth }: typeof cases[number]) {
  const spelling = name === '1a' ? '$\\u0031a' : `$${name}`;
  let body = form === 'literal' ? `{print ({${spelling}})["${name}"]}`
    : form === 'target' ? `{print (({${spelling}} = {"${name}":7}), $${name})}`
    : `{print (({${spelling} = 7} = {}), $${name})}`;
  let expectedBody = body.replace(spelling, `${JSON.stringify(name)}: $renamed`).replaceAll(`$${name}`, '$renamed');
  for (let i = 0; i < depth; i++) {
    body = `{button ${JSON.stringify(body)}}Go{/button}`;
    expectedBody = `{button ${JSON.stringify(expectedBody)}}Go{/button}`;
  }
  const source = ':: StoryTitle\nRename\n:: StoryData\n'
    + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n'
    + `:: StoryVariables\n$${name} = 7\n:: Start\n${body}`;
  const doc = TextDocument.create(uri, 'twee', 1, source);
  const edits = computeRename(uri, doc.positionAt(source.indexOf(`$${name} = 7`) + 1), 'renamed', workspace(source));
  const changed = TextDocument.applyEdits(doc, edits.get(uri) ?? []);
  expect(changed).toBe(source.replace(`$${name} = 7`, '$renamed = 7').replace(body, expectedBody));
  expect(computeDiagnostics(uri, workspace(changed))).toEqual([]);
  return { source, changed };
}

it.each(cases)('quotes $name keys in $form at label depth $depth (#388)', data => { renamed(data); });

// A single label renders its expression as text. Nested buttons have no text
// representation, so their composed encodings are covered by the exact edits above.
it.each(cases.filter(data => data.depth <= 1))(
  'preserves runtime output for $name in $form at label depth $depth (#388)', async data => {
    const { source, changed } = renamed(data);
    for (const content of [source, changed]) {
      const compiled = await compile({ sources: [{ filename: uri, content }], formatId: 'pkg',
        formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
        noRemote: true, useTweegoPath: false });
      expect(compiled.diagnostics.filter(d => d.level === 'error')).toEqual([]);
      const session = await openPlaySession({ html: compiled.output, trusted: true });
      try { expect(await session.observe()).toMatchObject({ text: '7', errors: [] }); }
      finally { await session.close(); }
    }
  },
);
