import { afterEach, expect, it } from 'vitest';
import { builtinMacros, indexStrictCodeEnds, passagePieces, pieceOffset } from '@rohal12/spindle/tooling';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { normalizeEol } from '../helpers/tooling.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => { for (const model of models.splice(0)) model.dispose(); });

const targets = [
  [String.raw`T{$n + \"}\"}`, '{$n + "}"}'],
  [String.raw`T{\u0024n}`, '{$n}'],
  [String.raw`T\u007b$n\u007d`, '{$n}'],
  [String.raw`T\x7b\x24n\x7d`, '{$n}'],
  [String.raw`T\u{1f600}\u007b$n\u007d`, '{$n}'],
  [String.raw`T{$n} and {\u0024n}`, '{$n}', '{$n}'],
  ['T{\\\n$n}', '{$n}'],
] as const;

/** Put markup through the runtime's quoted-label spelling, once per level. */
function inLabel(markup: string): string {
  return `{button "${markup.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"}x{/button}`;
}

for (const eol of ['\n', '\r\n']) {
  for (const depth of [0, 1, 2]) {
    it.each(targets)('maps decoded target %j through ' + depth + ' labels with ' + JSON.stringify(eol) + ' (#325)', (target, ...blocks) => {
      let body = `{link "Go" "${target}"}{/link}`.replaceAll('\n', eol);
      for (let i = 0; i < depth; i++) body = inLabel(body);
      const text = [':: StoryVariables', '$n = 1', ':: Start', body].join(eol);
      const model = new WorkspaceModel();
      models.push(model);
      model.initialize(new Map([[uri, text]]));
      const diagnostics = computeDiagnostics(uri, model).filter(d => d.code === 'SP305');
      const doc = TextDocument.create(uri, 'twee', 0, text);

      // Read the effective target and map its complete blocks with public tooling.
      const piece = passagePieces(body, builtinMacros).find(p => p.kind === 'passage');
      expect(piece?.kind).toBe('passage');
      if (piece?.kind !== 'passage') throw new Error('missing target');
      const endAt = indexStrictCodeEnds(piece.name);
      let from = 0;
      const expected = blocks.map(block => {
        const start = piece.name.indexOf(block, from);
        expect(start).toBeGreaterThanOrEqual(from);
        const end = endAt(start + 1) + 1;
        expect(piece.name.slice(start, end)).toBe(block);
        from = end;
        const written = body.slice(pieceOffset(piece, start), pieceOffset(piece, end));
        return { written, start: text.indexOf(body) + pieceOffset(piece, start), end: text.indexOf(body) + pieceOffset(piece, end) };
      });
      expect(diagnostics).toHaveLength(expected.length);
      diagnostics.forEach((diagnostic, index) => {
        const span = expected[index];
        expect(diagnostic.range).toEqual({ start: doc.positionAt(span.start), end: doc.positionAt(span.end) });
        expect(doc.getText(diagnostic.range)).toBe(span.written);
        // Messages quote the LF-normalized body that the runtime reads.
        expect(diagnostic.message).toContain(normalizeEol(span.written).lf);
      });
    });
  }
}
