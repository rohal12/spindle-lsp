import { pairMarkup, pieceOffset, tokenizeMarkupTolerant, type MarkupDiagnostic, type ToolingMacro } from '@rohal12/spindle/tooling';
import type { DiagnosticData } from '../core/diagnostic-codes.js';
import type { PassageMarkup } from '../core/markup/passage-markup.js';
import { textAt } from '../core/markup/source-view.js';
import { walkNodes } from '../core/markup/tree.js';
import type { Position } from '../core/types.js';

interface Region {
  source: string;
  at: Position;
  edits: Map<string, { prefix: string; opener: number } | undefined>;
}

/** Shared, bounded validation of closing-tag edits for one document version. */
export class ClosingTagEdits {
  private readonly regions = new Map<object, Region>();
  private remaining = 1_000_000;

  insertion(passage: PassageMarkup, found: MarkupDiagnostic, closer: string): DiagnosticData | undefined {
    const owner = textAt(passage, found.start, found.end);
    const key = owner ?? passage;
    let region = this.regions.get(key);
    if (!region) {
      const source = (owner?.text ?? passage.content).trimEnd();
      const end = owner ? pieceOffset(owner, source.length) : source.length;
      region = { source, at: passage.position(end), edits: new Map() };
      this.regions.set(key, region);
    }
    if (!region.edits.has(closer)) {
      region.edits.set(closer, this.validate(region.source, closer, passage.doc.context.macros));
    }
    const edit = region.edits.get(closer);
    if (!edit || (owner ? pieceOffset(owner, edit.opener) : edit.opener) !== found.start) return undefined;
    return { kind: 'unclosed-block', closer, at: region.at, prefix: edit.prefix };
  }

  /** Ask tooling which opener the inserted closer actually repairs. */
  private validate(source: string, closer: string, macros: readonly ToolingMacro[]): { prefix: string; opener: number } | undefined {
    for (const prefix of ['', ' ']) {
      const start = source.length + prefix.length;
      const end = start + closer.length;
      // Distinct unclosed tags must not trigger quadratic markup analysis.
      // Keep their diagnostics, omitting edits we cannot validate within budget.
      if (end > this.remaining) return undefined;
      this.remaining -= end;
      const edited = source + prefix + closer;
      const { tokens } = tokenizeMarkupTolerant(edited, { macros });
      const last = tokens.at(-1);
      if (!last || (last.type !== 'macro' && last.type !== 'html') || !last.isClose
          || last.start !== start || last.end !== end) continue;
      const { nodes, errors } = pairMarkup(tokens, { macros });
      if (errors.some(error => error.start === start)) return undefined;
      for (const node of walkNodes(nodes)) {
        if (node.body?.close?.start === start) return { prefix, opener: node.token.start };
      }
      return undefined;
    }
    return undefined;
  }
}
