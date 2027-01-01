import { pairMarkup, pieceOffset, tokenizeMarkupTolerant, type MarkupDiagnostic, type ToolingMacro } from '@rohal12/spindle/tooling';
import type { DiagnosticData } from '../core/diagnostic-codes.js';
import type { PassageMarkup } from '../core/markup/passage-markup.js';
import { textAt, viewIndex } from '../core/markup/source-view.js';
import type { Position } from '../core/types.js';

interface PrefixResult {
  prefix: string;
  /** Openers still unclosed after inserting this single closer, in `source` coordinates. */
  unrepaired: Set<number>;
}

interface Region {
  source: string;
  at: Position;
  prefixes: Map<string, PrefixResult | undefined>;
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
      region = { source, at: passage.position(end), prefixes: new Map() };
      this.regions.set(key, region);
    }
    if (!region.prefixes.has(closer)) {
      region.prefixes.set(closer, this.prefix(region.source, closer, passage.doc.context.macros));
    }
    const result = region.prefixes.get(closer);
    if (!result) return undefined;
    // A single closer pairs with the innermost opener. Offer it only on the
    // diagnostic whose opener is actually repaired by this insertion.
    const opener = owner ? viewIndex(owner, found.start) : found.start;
    if (result.unrepaired.has(opener)) return undefined;
    return { kind: 'unclosed-block', closer, at: region.at, prefix: result.prefix };
  }

  /** Ask tooling whether the insertion forms a closer and which openers remain unclosed. */
  private prefix(source: string, closer: string, macros: readonly ToolingMacro[]): PrefixResult | undefined {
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
      const { errors } = pairMarkup(tokens, { macros });
      if (errors.some(error => error.start === start)) continue;
      return {
        prefix,
        unrepaired: new Set(errors.filter(error => error.code === 'unclosed-block').map(error => error.start)),
      };
    }
    return undefined;
  }
}
