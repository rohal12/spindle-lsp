import type { Range, WidgetDef } from '../core/types.js';
import { splitLines } from '../core/text.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import { workspaceMacroHeads } from '../core/markup/macro-heads.js';
import { documentPassageRefs, importedPassageRefs } from '../core/markup/passage-refs.js';

// ---------------------------------------------------------------------------
// Core code lens function (no LSP dependency)
// ---------------------------------------------------------------------------

export interface CodeLensItem {
  range: Range;
  command: {
    title: string;
  };
}

/**
 * Compute code lenses for a document.
 *
 * Shows:
 *  - Above passage headers: "N references"
 *  - Above widget definitions: "N usages"
 *  - Above StoryVariables declarations: "N usages"
 */
export function computeCodeLenses(uri: string, workspace: WorkspaceModel): CodeLensItem[] {
  const text = workspace.documents.getText(uri);
  if (text === undefined) return [];

  // Lines end at `\n`; a CRLF document's `\r` is part of the line break, not of the line
  const lines = splitLines(text);
  const lenses: CodeLensItem[] = [];
  const addLens = (line: number, title: string, range?: Range): void => {
    lenses.push({
      range: range ?? {
        start: { line, character: 0 },
        end: { line, character: lines[line].length },
      },
      command: { title },
    });
  };

  const variableLines = new Map<number, string>();
  for (const declaration of workspace.variables.getAllDeclarations('$')) {
    if (declaration.declarationUri === uri && declaration.declarationRange) {
      variableLines.set(declaration.declarationRange.start.line, declaration.name);
    }
  }
  const variableCounts = variableLines.size > 0 ? workspace.variables.getUsageCounts() : new Map<string, number>();
  const widgets = workspace.widgets.getAllWidgets().filter(widget => widget.uri === uri);
  const widgetsByLine = new Map<number, WidgetDef[]>();
  for (const widget of widgets) {
    const line = widget.range.start.line;
    const sameLine = widgetsByLine.get(line);
    if (sameLine) sameLine.push(widget);
    else widgetsByLine.set(line, [widget]);
  }
  const widgetCounts = new Map<string, number>();
  const effective = new Set(workspace.getEffectiveAuthoredPassages());
  let bracketLinkCount = 0;
  const passageCounts = new Map<string, number>();
  const countReference = ({ name }: { name: string }) => passageCounts.set(name, (passageCounts.get(name) ?? 0) + 1);
  for (const docUri of workspace.documents.getUris()) {
    const doc = workspace.markup.get(docUri);
    if (!doc) continue;
    for (const passage of doc.passages) {
      if (effective.has(passage.passage)) bracketLinkCount += passage.bracketLinks.length;
    }
    documentPassageRefs(doc).forEach(countReference);
  }
  for (const ref of importedPassageRefs(workspace)) countReference(ref);
  for (const { name } of widgets) {
    if (!workspace.getEffectiveMacro(name)) {
      const key = name.toLowerCase();
      widgetCounts.set(key, workspace.widgets.importedUsageCount(key) + (key === 'link' ? bracketLinkCount : 0));
    }
  }
  // Aggregate once for all widget lenses, using the tooling's invocation attribution.
  if (widgetCounts.size > 0) {
    for (const { head } of workspaceMacroHeads(workspace)) {
      if (!head.invocation || head.closing || !effective.has(head.passage.passage)) continue;
      const name = head.name.toLowerCase();
      const count = widgetCounts.get(name);
      if (count !== undefined) widgetCounts.set(name, count + 1);
    }
  }

  const headers = new Map(workspace.passages.getPassagesInDocument(uri)
    .map(passage => [passage.headerEnd.start.line, passage]));
  for (let lineNum = 0; lineNum < lines.length; lineNum++) {

    // --- Passage headers ---
    const header = headers.get(lineNum);
    if (header) {
      const passageName = header.name;
      if (passageName === 'StoryData') continue;

      // references only: a name declared twice is two declarations, not references
      const refCount = passageCounts.get(passageName) ?? 0;

      addLens(lineNum, `${refCount} reference${refCount !== 1 ? 's' : ''}`, header.headerEnd);
      continue;
    }

    // --- Widget definitions ---
    const sameLine = widgetsByLine.get(lineNum) ?? [];
    for (const widget of sameLine) {
      const usageCount = widgetCounts.get(widget.name.toLowerCase()) ?? 0;
      const title = `${usageCount} usage${usageCount !== 1 ? 's' : ''}`;
      if (sameLine.length > 1) addLens(lineNum, `${widget.name}: ${title}`, {
        start: widget.range.start,
        end: { line: lineNum, character: lines[lineNum].length },
      });
      else addLens(lineNum, title);
    }

    // --- StoryVariables declarations ---
    const varName = variableLines.get(lineNum);
    if (varName !== undefined) {
      const usageCount = variableCounts.get(varName) ?? 0;

      addLens(lineNum, `${usageCount} usage${usageCount !== 1 ? 's' : ''}`);
    }
  }

  return lenses;
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

function toLspRange(r: Range): import('vscode-languageserver').Range {
  return {
    start: { line: r.start.line, character: r.start.character },
    end: { line: r.end.line, character: r.end.character },
  };
}

export const codeLensPlugin: SpindlePlugin = {
  id: 'code-lens',
  capabilities: {
    codeLensProvider: {
      resolveProvider: false,
    },
  },
  initialize(ctx: PluginContext) {
    ctx.connection.onCodeLens((params) => {
      const lenses = computeCodeLenses(params.textDocument.uri, ctx.workspace);
      return lenses.map(l => ({
        range: toLspRange(l.range),
        command: {
          title: l.command.title,
          // Informational counts: no editor-specific navigation command is registered.
          command: '',
        },
      }));
    });
  },
};
