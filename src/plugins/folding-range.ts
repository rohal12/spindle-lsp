import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import { walkNodes } from '../core/markup/tree.js';
import { FoldingRangeKind } from 'vscode-languageserver';

// ---------------------------------------------------------------------------
// Core folding range function (no LSP dependency)
// ---------------------------------------------------------------------------

export interface FoldingRangeItem {
  startLine: number;
  endLine: number;
  endCharacter?: number;
  kind?: FoldingRangeKind;
}

/**
 * Compute folding ranges for a document.
 *
 * Returns foldable regions for:
 *  - Passages: each passage header to the end of the passage (FoldingRangeKind.Region)
 *  - Block macros: matched {if}...{/if}, {for}...{/for}, etc.
 */
export function computeFoldingRanges(uri: string, workspace: WorkspaceModel, lineFoldingOnly = true): FoldingRangeItem[] {
  if (workspace.documents.getText(uri) === undefined) return [];

  const ranges: FoldingRangeItem[] = [];

  // Passage folding ranges
  for (const passage of workspace.passages.getPassagesInDocument(uri)) {
    const startLine = passage.range.start.line;
    const endLine = passage.range.end.line;
    if (endLine > startLine) {
      ranges.push({
        startLine,
        endLine,
        kind: FoldingRangeKind.Region,
      });
    }
  }

  // Block macro folding ranges: a macro with a closer, from its opener to its closer
  for (const passage of workspace.markup.get(uri)?.passages ?? []) {
    for (const node of walkNodes(passage.pairing.nodes)) {
      const close = node.body?.close;
      if (node.token.type !== 'macro' || !close) continue;
      const startLine = passage.position(node.token.start).line;
      const end = passage.range(close.start, close.end).end;
      if (lineFoldingOnly) {
        const hasTrailingText = !/^[^\S\r\n]*(?:[\r\n]|$)/.test(passage.content.slice(close.end));
        const endLine = end.line - Number(hasTrailingText);
        if (endLine > startLine) ranges.push({ startLine, endLine });
      } else if (end.line > startLine) {
        ranges.push({ startLine, endLine: end.line, endCharacter: end.character });
      }
    }
  }

  return ranges;
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

export const foldingRangePlugin: SpindlePlugin = {
  id: 'folding-range',
  capabilities: {
    foldingRangeProvider: true,
  },
  initialize(ctx: PluginContext) {
    const lineFoldingOnly = ctx.clientCapabilities?.textDocument?.foldingRange?.lineFoldingOnly === true;
    ctx.connection.onFoldingRanges(({ textDocument: { uri } }) =>
      ctx.workspace.withDocumentScope(uri, model => computeFoldingRanges(uri, model, lineFoldingOnly)));
  },
};
