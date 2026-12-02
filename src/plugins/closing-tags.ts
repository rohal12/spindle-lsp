import { pieceOffset, tokenizeMarkupTolerant, type MarkupDiagnostic, type ToolingMacro } from '@rohal12/spindle/tooling';
import type { DiagnosticData } from '../core/diagnostic-codes.js';
import type { PassageMarkup } from '../core/markup/passage-markup.js';
import { textAt } from '../core/markup/source-view.js';
import type { Position } from '../core/types.js';

interface Region {
  source: string;
  at: Position;
  prefixes: Map<string, string | undefined>;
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
    const prefix = region.prefixes.get(closer);
    return prefix === undefined ? undefined : { kind: 'unclosed-block', closer, at: region.at, prefix };
  }

  /** Ask tooling whether the insertion is a closer, outside any trailing escape. */
  private prefix(source: string, closer: string, macros: readonly ToolingMacro[]): string | undefined {
    for (const prefix of ['', ' ']) {
      const start = source.length + prefix.length;
      const end = start + closer.length;
      // Distinct unclosed tags must not trigger quadratic re-tokenization.
      // Keep their diagnostics, omitting edits we cannot validate within budget.
      if (end > this.remaining) return undefined;
      this.remaining -= end;
      const last = tokenizeMarkupTolerant(source + prefix + closer, { macros }).tokens.at(-1);
      if (last && (last.type === 'macro' || last.type === 'html') && last.isClose
          && last.start === start && last.end === end) return prefix;
    }
    return undefined;
  }
}
