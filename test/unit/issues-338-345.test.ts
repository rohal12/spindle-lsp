import { describe, expect, it, vi } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeRename, RenameError } from '../../src/plugins/rename.js';
import { computeCodeActions } from '../../src/plugins/code-actions.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { computeDocumentSymbols } from '../../src/plugins/document-symbol.js';
import { documentMacroHeads } from '../../src/core/markup/macro-heads.js';
import * as text from '../../src/core/text.js';

vi.mock('../../src/core/text.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/core/text.js')>();
  return { ...actual, splitLines: vi.fn(actual.splitLines), buildLineStarts: vi.fn(actual.buildLineStarts) };
});

const uri = 'file:///story.tw';

describe('#338: passage rename checks contextual invocations', () => {
  it.each([
    ['option', '{listbox "$choice"}{option "yes"}{/listbox}'],
    ['option', '{cycle "$choice"}{option "yes"}{/cycle}'],
    ['elseif', '{if false}No{elseif true}Yes{/if}'],
    ['else', '{if false}No{else}Yes{/if}'],
    ['case', '{switch "yes"}{case "yes"}Yes{/switch}'],
    ['default', '{switch "yes"}{default}Yes{/switch}'],
  ])('ignores the parent-owned %s clause in %s', (name, body) => {
    const ws = new WorkspaceModel();
    ws.macros.loadConfig({ [name]: { parameters: ['passage | string'] } });
    ws.initialize(new Map([[uri, `:: StoryVariables\n$choice = "yes"\n:: Start\n${body}\n[[Hall]]\n:: Hall\nHello`]]));
    try {
      const doc = ws.markup.get(uri)!;
      expect(documentMacroHeads(doc).filter(h => h.name === name && !h.closing).map(h => h.invocation)).toEqual([false]);
      const edits = computeRename(uri, { line: 5, character: 4 }, 'Lobby', ws).get(uri)!;
      const output = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 0, doc.text), edits);
      expect(output).toContain(`${body}\n[[Lobby]]\n:: Lobby\nHello`);

      // option also dispatches genuine calls outside its owning controls.
      for (const invocation of name === 'option' ? [`{${name} "Hall"}`, `{button "{${name} 'Hall'}"}Go{/button}`] : []) {
        ws.documents.update(uri, doc.text + '\n' + invocation);
        expect(() => computeRename(uri, { line: 5, character: 4 }, 'Lobby', ws)).toThrow(RenameError);
      }
    } finally {
      ws.dispose();
    }
  });
});

describe('#343: stray macro closer recovery', () => {
  it.each([64, 128])('bounds recovery searches for %i flat unclosed macros', count => {
    const ws = new WorkspaceModel();
    ws.initialize(new Map([[uri, ':: Start\n' + '{if true}{for @x of []}{/if}{/bogus}\n'.repeat(count)]]));
    const doc = ws.markup.get(uri)!;
    for (const passage of doc.passages) {
      void passage.pairing;
      void passage.pieces;
      void passage.invocations;
    }
    let comparisons = 0;
    const find = Array.prototype.find;
    const spy = vi.spyOn(Array.prototype, 'find').mockImplementation(function (this: unknown[], predicate, thisArg) {
      return find.call(this, (value, index, array) => {
        comparisons++;
        return predicate.call(thisArg, value, index, array);
      });
    });
    let heads;
    try {
      heads = documentMacroHeads(doc);
    } finally {
      spy.mockRestore();
      ws.dispose();
    }
    expect(heads).toHaveLength(count * 3);
    expect(heads!.some(h => h.name === 'bogus')).toBe(false);
    expect(comparisons).toBeLessThanOrEqual(count * 4);
  });

  it('preserves first eligible opener, casing and repeated stray closer attribution', () => {
    const ws = new WorkspaceModel();
    const body = '{/for}{if true}{FOR @x of []}{/if}{/for}{if true}{for @y of []}{/if}{/FOR}{/for}';
    ws.initialize(new Map([[uri, `:: Start\n${body}`]]));
    try {
      const heads = documentMacroHeads(ws.markup.get(uri)!);
      const closers = heads.filter(h => h.closing && h.name.toLowerCase() === 'for');
      expect(closers.map(h => h.start)).toEqual([
        body.indexOf('{/for}', 1) + 2, body.indexOf('{/FOR}') + 2, body.lastIndexOf('{/for}') + 2,
      ]);
      expect(closers.map(h => h.invocation)).toEqual([true, true, true]);
    } finally {
      ws.dispose();
    }
  });
});

describe('#344: repeated declaration passage outlines', () => {
  it.each([64, 128])('bounds passage identity reads for %i declarations', count => {
    const ws = new WorkspaceModel();
    const source = Array.from({ length: count }, (_, i) => `:: StoryVariables\n$v${i} = ${i}\n`).join('');
    ws.initialize(new Map([[uri, source]]));
    const doc = ws.markup.get(uri)!;
    let visits = 0;
    for (const markup of doc.passages) {
      void markup.declarations;
      const passage = markup.passage;
      Object.defineProperty(markup, 'passage', { get() { visits++; return passage; } });
    }
    try {
      const symbols = computeDocumentSymbols(uri, ws);
      expect(symbols.map(s => s.children!.map(c => c.name))).toEqual(
        Array.from({ length: count }, (_, i) => i === count - 1 ? [`$v${i}`] : []),
      );
      expect(symbols[count - 1].children![0].selectionRange).toEqual({
        start: { line: count * 2 - 1, character: 0 }, end: { line: count * 2 - 1, character: `$v${count - 1}`.length },
      });
      expect(visits).toBeLessThanOrEqual(count * 3);
      ws.documents.update(uri, ':: StoryVariables\n$fresh = 1');
      expect(computeDocumentSymbols(uri, ws)[0].children!.map(c => c.name)).toEqual(['$fresh']);
    } finally {
      ws.dispose();
    }
  });
});

describe('#345: shared declaration quick-fix preparation', () => {
  it.each([
    ['$', 'StoryVariables'], ['%', 'StoryTransients'],
  ])('prepares %s insertions once per request for repeated and distinct names', (sigil, passage) => {
    for (const eol of ['\n', '\r\n', '\r']) {
      for (const atEnd of [true, false]) {
        const ws = new WorkspaceModel();
        const body = Array.from({ length: 64 }, (_, i) => `{${sigil}missing}${i % 2 ? `{${sigil}v${i}}` : ''}`).join('');
        const source = (atEnd ? `:: Start\n${body}\n:: ${passage}` : `:: ${passage}\n:: Start\n${body}`).replace(/\n/g, eol);
        ws.initialize(new Map([[uri, source]]));
        try {
          const diagnostics = computeDiagnostics(uri, ws).filter(d => d.code === (sigil === '$' ? 'SP200' : 'SP203'));
          expect(diagnostics).toHaveLength(96);
          vi.mocked(text.splitLines).mockClear();
          vi.mocked(text.buildLineStarts).mockClear();
          const actions = computeCodeActions(uri, diagnostics, ws);
          expect(actions).toHaveLength(diagnostics.length);
          expect(vi.mocked(text.splitLines).mock.calls.filter(([value]) => value === source).length).toBeLessThanOrEqual(2);
          expect(vi.mocked(text.buildLineStarts).mock.calls.filter(([value]) => value === source).length).toBeLessThanOrEqual(2);
          expect(actions.map(a => a.diagnostics)).toEqual(diagnostics.map(d => [d]));
          expect(actions[0]).not.toBe(actions[1]);
          expect(actions[0].edits).toBe(actions[1].edits);
          for (const index of [0, 2]) {
            const updated = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 0, source), actions[index].edits);
            expect(updated).toContain(`${sigil}${index === 0 ? 'missing' : 'v1'} = 0${eol}`);
            ws.documents.update(uri, updated);
            expect(computeDiagnostics(uri, ws).filter(d => d.code === diagnostics[index].code && d.message === diagnostics[index].message)).toEqual([]);
            ws.documents.update(uri, source);
          }
          // A later request must recompute positions against its new snapshot.
          const moved = ':: Padding' + eol + 'Text' + eol + source;
          ws.documents.update(uri, moved);
          const fresh = computeDiagnostics(uri, ws).filter(d => d.code === diagnostics[0].code);
          const action = computeCodeActions(uri, fresh.slice(0, 1), ws)[0];
          const changed = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 0, moved), action.edits);
          ws.documents.update(uri, changed);
          expect(computeDiagnostics(uri, ws).filter(d => d.code === fresh[0].code && d.message === fresh[0].message)).toEqual([]);
        } finally {
          ws.dispose();
        }
      }
    }
  });
});
