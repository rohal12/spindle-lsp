import { afterEach, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { compile } from '@rohal12/twee-ts';
import { openPlaySession } from '@rohal12/spindle/play';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeRename } from '../../src/plugins/rename.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const uri = 'file:///story.tw';
const metadata = ':: StoryTitle\nRename\n:: StoryData\n'
  + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));

function workspace(source: string) {
  const model = new WorkspaceModel();
  models.push(model);
  model.initialize(new Map([[uri, source]]));
  return model;
}

function story(sigil: string, body: string) {
  return metadata + `:: StoryVariables\n${sigil === '$' ? '$x = 7\n' : ''}`
    + `:: StoryTransients\n${sigil === '%' ? '%x = 7\n' : ''}:: Start\n${body}`;
}

function rename(source: string, sigil: string, fromUsage = false, name = 'y') {
  const doc = TextDocument.create(uri, 'twee', 1, source);
  const model = workspace(source);
  const usages = sigil === '$' ? model.variables.getUsages('x') : model.variables.getTransientUsages('x');
  const at = fromUsage ? usages.at(-1)!.range.start : doc.positionAt(source.indexOf(`${sigil}x = 7`) + 1);
  return TextDocument.applyEdits(doc, computeRename(uri, at, name, model).get(uri) ?? []);
}

const forms = [
  ['literal', (id: string, _sigil: string) => `{do}_obj = {nested: { /* key */ ${id}, other: 2}};{/do}{_obj.nested.x}`],
  ['destructuring', (id: string, sigil: string) => `{do}({${id}} = {x:7});{/do}{${sigil}x}`],
  ['default target', (id: string, sigil: string) => `{do}({${id} = 7} = {});{/do}{${sigil}x}`],
  ['expression', (id: string, _sigil: string) => `{print ({${id}}).x}`],
] as const;

for (const sigil of ['$', '%']) {
  // The public grammar permits escaped story identifiers; escaped transients
  // are rejected by parseCode, so they are not executable rename fixtures.
  for (const eol of ['\n', '\r\n']) for (const spelling of sigil === '$' ? ['x', '\\u0078', '\\u{78}'] : ['x']) {
    for (const depth of [0, 1, 2]) {
      it.each(forms)(`preserves %s keys for ${sigil}${spelling}, label depth ${depth}, EOL ${eol.length} (#333)`, (_name, form) => {
        const body = form(`${sigil}${spelling}`, sigil);
        const wrap = (text: string) => {
          for (let i = 0; i < depth; i++) text = `{button ${JSON.stringify(text)}}Go{/button}`;
          return text;
        };
        const source = story(sigil, wrap(body)).replaceAll('\n', eol);
        const expected = story(sigil, wrap(body.replace(`${sigil}${spelling}`, `x: ${sigil}y`)
          .replaceAll(`${sigil}x`, `${sigil}y`))).replace(`${sigil}x = 7`, `${sigil}y = 7`).replaceAll('\n', eol);
        const changed = rename(source, sigil);
        expect(changed).toBe(expected);
        expect(computeDiagnostics(uri, workspace(changed))).toEqual([]);
      });
    }
  }

  it.each(forms)(`keeps public runtime output for ${sigil} %s before and after rename (#333)`, async (name, form) => {
    let body = form(sigil === '$' ? '$\\u0078' : '%x', sigil);
    if (name === 'expression') body = `{button ${JSON.stringify(body)}}Go{/button}`;
    const source = story(sigil, body);
    const changed = rename(source, sigil, true);
    for (const content of [source, changed]) {
      const compiled = await compile({
        sources: [{ filename: uri, content }], formatId: 'pkg',
        formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
        noRemote: true, useTweegoPath: false,
      });
      expect(compiled.diagnostics.filter(d => d.level === 'error')).toEqual([]);
      const session = await openPlaySession({ html: compiled.output, trusted: true });
      try { expect(await session.observe()).toMatchObject({ text: '7', errors: [] }); }
      finally { await session.close(); }
    }
  });

  it(`preserves separate keys and values in quoted executable code for ${sigil} (#333)`, () => {
    const source = story(sigil, `{watch "false" run "_obj = {${sigil}x, explicit: ${sigil}x}"}`);
    expect(rename(source, sigil)).toBe(source.replace(`${sigil}x = 7`, `${sigil}y = 7`)
      .replace(`{${sigil}x, explicit: ${sigil}x}`, `{x: ${sigil}y, explicit: ${sigil}y}`));
  });

  it(`keeps unchanged shorthand when renaming ${sigil}x to itself (#333)`, () => {
    const source = story(sigil, `{print ({${sigil}x}).x}`);
    expect(rename(source, sigil, false, 'x')).toBe(source);
  });
}
