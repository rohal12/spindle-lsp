import { splitLines } from '../core/text.js';
import type { Position, Range } from '../core/types.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import { macroHeadAt } from '../core/markup/macro-heads.js';
import { passageRefAt } from '../core/markup/passage-refs.js';
import { isRuntimePassage } from '../core/parsing/passage-parser.js';

// ---------------------------------------------------------------------------
// Core definition function (no LSP dependency)
// ---------------------------------------------------------------------------

export interface DefinitionResult {
  uri: string;
  range: Range;
}

/**
 * Compute go-to-definition for the symbol at the given position.
 *
 * Supports:
 *  - Passage name written out ([[link]], a quoted goto/include/link/watch/dialog
 *    argument, in labels and attribute values too) -> jump to passage header
 *  - Widget name in {widgetName} -> jump to widget definition
 * Authored lookups can locate drafts and code passages. The editor uses
 * runtime passage targets when following passage references.
 */
export function getDefinition(
  uri: string,
  position: Position,
  workspace: WorkspaceModel,
  passageTargets: 'authored' | 'runtime' = 'authored',
): DefinitionResult | null {
  const text = workspace.documents.getText(uri);
  if (text === undefined || !workspace.hasPassages(uri)) return null;

  const lines = splitLines(text);
  if (position.line >= lines.length) return null;

  // --- Passage name written out: [[link]] or a quoted macro argument ---
  const passageResult = getPassageRefDefinition(uri, position, workspace, passageTargets);
  if (passageResult) return passageResult;

  // --- Widget name -> definition ---
  const widgetResult = getWidgetDefinition(uri, position, workspace);
  if (widgetResult) return widgetResult;

  return null;
}

// ---------------------------------------------------------------------------
// Sub-functions
// ---------------------------------------------------------------------------

function getPassageRefDefinition(
  uri: string,
  position: Position,
  workspace: WorkspaceModel,
  passageTargets: 'authored' | 'runtime',
): DefinitionResult | null {
  const doc = workspace.markup.get(uri);
  const ref = doc && passageRefAt(doc, position);
  if (!ref) return null;
  const passage = workspace.getEffectiveAuthoredPassage(ref.name);
  if (!passage || (passageTargets === 'runtime' && !isRuntimePassage(passage))) return null;
  return {
    uri: passage.uri,
    range: passage.headerEnd,
  };
}

function getWidgetDefinition(
  uri: string,
  position: Position,
  workspace: WorkspaceModel,
): DefinitionResult | null {
  const doc = workspace.markup.get(uri);
  const head = doc && macroHeadAt(doc, position);
  if (!head?.invocation) return null;
  if (workspace.getEffectiveMacro(head.name)) return null;
  const widget = workspace.widgets.getWidget(head.name);
  return widget?.uri ? { uri: widget.uri, range: widget.range } : null;
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

export const definitionPlugin: SpindlePlugin = {
  id: 'definition',
  capabilities: {
    definitionProvider: true,
  },
  initialize(ctx: PluginContext) {
    ctx.connection.onDefinition(({ textDocument, position }) =>
      getDefinition(textDocument.uri, position, ctx.workspace, 'runtime'));
  },
};
