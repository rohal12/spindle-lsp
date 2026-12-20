import type { CompletionItem } from 'vscode-languageserver';
import { isSpecialPassage, lexJs, pieceOffset, tokenizeMarkupTolerant, type CompletionContainer } from '@rohal12/spindle/tooling';
import { widgetSources } from '../core/markup/widgets.js';
import type { Position } from '../core/types.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import { encodeStringLiteralBody } from '../core/parsing/js-string-literal.js';
import { bracketLinkMismatch } from '../core/parsing/link-runtime.js';
import { isRuntimePassage } from '../core/parsing/passage-parser.js';
import { markupAt, type MarkupCursor } from './markup-cursor.js';
import { variableUses } from './markup-symbols.js';

// ---------------------------------------------------------------------------
// Core completion function (no LSP dependency)
// ---------------------------------------------------------------------------

/**
 * Compute completion items for a given position within a document.
 *
 * Contexts:
 *  - After `{/`  -> closing macro names (open block macros above cursor)
 *  - After `{`   -> macro names + widget names
 *  - After `$`   -> story variable names
 *  - After `_`   -> temp variable names from current document
 *  - After `@`   -> local variable names from current document
 *  - After `%`   -> transient variable names
 *  - After `$var.` -> declared object fields
 *  - After `%var.` -> declared transient object fields
 *  - After `[[`  -> passage names
 *
 * Which of them applies is read from Spindle's tokens around the cursor (see
 * MarkupCursor): `{` starts a macro in an HTML attribute value or a label, as
 * it does in a passage, but not in a comment or in a macro's arguments; `[[`
 * is text there.
 */
export function getCompletions(
  uri: string,
  position: Position,
  triggerChar: string | undefined,
  workspace: WorkspaceModel,
): CompletionItem[] {
  const cursor = markupAt(workspace, uri, position);
  // The code and prose of passages Spindle does not read as markup (script,
  // stylesheet, StoryData, StoryVariables, ...) are not story syntax: offer nothing there
  if (!cursor?.passage.isMarkup) return [];
  const { passage, content, at } = cursor;

  /** The edit that replaces `[start, end)` of the passage with an item's text. */
  const editing = (items: CompletionItem[], start: number, end: number): CompletionItem[] => {
    const range = passage.range(start, end);
    // Completion text edits must stay on the cursor's line.
    if (range.start.line !== position.line || range.end.line !== position.line) return [];
    return items.map(item => ({ ...item, textEdit: { range, newText: item.insertText ?? item.label } }));
  };
  // The edit replaces the typed prefix, and the identifier characters that
  // follow the cursor, so accepting an item never duplicates what is there
  // (hyphenated names, `$` sigils and spaces are not word characters to every client).
  const typedEdit = (items: CompletionItem[], typed: number, tailPattern = /^[\w$]*/): CompletionItem[] =>
    editing(items, at - typed, at + tailPattern.exec(content.slice(at))![0].length);

  // --- Context: closing macro `{/` ---
  const head = cursor.headBeingTyped();
  if (head?.closing) {
    // The edit replaces the typed `{/name` prefix (and an already-present
    // `name}` tail) so accepting never duplicates braces or slashes.
    const tail = /^[\w-]*\}?/.exec(content.slice(at))![0].length;
    return editing(getClosingMacroCompletions(cursor, head.brace), head.brace, at + tail);
  }

  // A link target or macro head is a name, even when it contains a variable
  // sigil (such as the underscore in room_hall or my_widget).
  const target = cursor.linkTarget();
  if (target) return editing(getPassageNameCompletions(workspace), target.start, target.end);
  // `{_` starts a temporary-variable display, rather than a macro name.
  if (head && !head.typed.startsWith('_')) return typedEdit(getMacroCompletions(workspace), head.typed.length, /^[\w-]*/);

  // The runtime owns which prefixes are executable, including unfinished
  // expressions and decoded code nested in labels and attribute values.
  const context = passage.completionAt(at);
  if (context.kind !== 'code') return [];
  const identifier = context.identifier;
  if (!identifier) return [];
  const codeOffset = (index: number): number => pieceOffset(context, index);
  const end = codeOffset(identifier.end);

  // The tooling tokenizer owns both token attribution and the full escaped
  // suffix. A member only uses a declaration's fields for a direct root access.
  if (identifier.kind === 'member' && identifier.dotStart !== undefined) {
    let root: { sigil: '$' | '%'; name: string } | undefined;
    lexJs(context.code.slice(0, identifier.dotStart), {
      variable(sigil, name, _start, _nesting, end) {
        if ((sigil === '$' || sigil === '%') && end === identifier.dotStart) root = { sigil, name };
      },
    }, context.goal);
    if (!root) return [];
    return getDotPathCompletions(root.sigil, root.name, workspace).map(item => {
      const isIdentifier = /^[A-Za-z_$][\w$]*$/.test(item.label);
      const start = codeOffset(isIdentifier ? identifier.start : identifier.dotStart!);
      const optional = context.code.slice(identifier.dotStart, identifier.start).startsWith('?.') ? '?.' : '';
      return {
        ...item,
        textEdit: {
          range: passage.range(start, end),
          newText: encodeCompletion(isIdentifier ? item.label : `${optional}[${JSON.stringify(item.label)}]`, context.containers),
        },
      };
    });
  }

  if (identifier.kind === 'root') {
    const sigil = context.code[identifier.start];
    const items = sigil === '$' || sigil === '%'
      ? getVariableCompletions(sigil, workspace)
      : sigil === '_' || sigil === '@' ? getDocumentVariableCompletions(sigil, cursor, workspace) : [];
    return editing(items, codeOffset(identifier.start + 1), end);
  }

  return [];
}

/** Encode through the runtime's enclosing contexts, including unfinished labels. */
function encodeCompletion(spelling: string, containers: readonly CompletionContainer[] = []): string {
  for (const container of [...containers].reverse()) {
    if (container.kind === 'string') spelling = encodeStringLiteralBody(spelling, container.quote);
  }
  return spelling;
}

// ---------------------------------------------------------------------------
// Sub-functions
// ---------------------------------------------------------------------------

/** `{/name}` for each block macro left open at the `{`, innermost first. */
function getClosingMacroCompletions(cursor: MarkupCursor, brace: number): CompletionItem[] {
  const names = [...new Set(cursor.openBlocks(brace).map(macro => macro.name))];
  return names.map((name, idx) => ({
    label: `{/${name}}`,
    kind: 14, // CompletionItemKind.Keyword
    detail: `Close {${name}}`,
    sortText: String(idx).padStart(3, '0'),
    filterText: `{/${name}}`,
    insertText: `{/${name}}`,
  }));
}

function getMacroCompletions(workspace: WorkspaceModel): CompletionItem[] {
  const items: CompletionItem[] = [];

  for (const macro of workspace.macros.getAllMacros()) {
    if (workspace.widgets.getEffectiveWidget(macro.name)) continue;
    items.push({
      label: macro.name,
      kind: 3, // CompletionItemKind.Function
      detail: macro.block ? `(container macro) ${macro.name}` : `(macro) ${macro.name}`,
      documentation: macro.description ?? undefined,
    });
  }

  for (const widget of workspace.widgets.getAllWidgets()) {
    items.push({
      label: widget.name,
      kind: 3, // CompletionItemKind.Function
      detail: `(widget) ${widget.name}`,
      documentation: widget.params.length > 0
        ? `Parameters: ${widget.params.join(', ')}`
        : undefined,
    });
  }

  return items;
}

const VARIABLE_DETAIL = { $: 'story variable', '%': 'transient variable', _: 'temporary variable', '@': 'local/parameter variable' } as const;

/** The declared `$` story variables or `%` transient variables. */
function getVariableCompletions(sigil: '$' | '%', workspace: WorkspaceModel): CompletionItem[] {
  const declared = sigil === '$' ? workspace.variables.getDeclared() : workspace.variables.getDeclaredTransient();
  return [...declared].map(([name, decl]) => ({
    label: `${sigil}${name}`,
    kind: 6, // CompletionItemKind.Variable
    detail: VARIABLE_DETAIL[sigil],
    insertText: name,
    documentation: decl.fields && decl.fields.length > 0
      ? `Fields: ${decl.fields.join(', ')}`
      : undefined,
  }));
}

/**
 * The `_temp` or `@local` variables the document's markup uses, and the
 * parameters of the widgets it defines.
 */
function getDocumentVariableCompletions(sigil: '_' | '@', cursor: MarkupCursor, workspace: WorkspaceModel): CompletionItem[] {
  const { doc } = cursor.passage;
  const names = new Set<string>();
  for (const passage of doc.passages) {
    for (const use of variableUses(passage, workspace)) if (use.sigil === sigil) names.add(use.name);
  }
  for (const definition of widgetSources(doc.passages, doc.context.macros).keys()) {
    for (const param of definition.params) if (param[0] === sigil) names.add(param.slice(1));
  }
  return [...names].map(name => ({
    label: `${sigil}${name}`,
    kind: 6, // CompletionItemKind.Variable
    detail: VARIABLE_DETAIL[sigil],
    insertText: name,
  }));
}

function getDotPathCompletions(sigil: '$' | '%', varName: string, workspace: WorkspaceModel): CompletionItem[] {
  const declared = sigil === '$' ? workspace.variables.getDeclared() : workspace.variables.getDeclaredTransient();
  const decl = declared.get(varName);
  if (!decl || !decl.fields || decl.fields.length === 0) return [];

  return decl.fields.map(field => ({
    label: field,
    kind: 5, // CompletionItemKind.Field
    detail: `field of ${sigil}${varName}`,
  }));
}

/**
 * Whether `[[name]]` reads back as a link to `name`: a name with `|`, `->`,
 * `<-`, `]]` or edge whitespace names another passage (or none), and one
 * the link macro cannot carry sends the click elsewhere. Such a passage
 * cannot be linked with brackets, so it is not offered there.
 */
function linkable(name: string): boolean {
  const { tokens } = tokenizeMarkupTolerant(`[[${name}]]`);
  const [link] = tokens;
  return tokens.length === 1 && link.type === 'link' && link.target === name && !bracketLinkMismatch('label', name);
}

function getPassageNameCompletions(workspace: WorkspaceModel): CompletionItem[] {
  const passages = workspace.passages.getEffectivePassages();
  const authored = new Set(passages.map(passage => passage.name));
  const media = workspace.compilerMedia.filter(passage => !authored.has(passage.name));
  return [...passages, ...media].filter(p => isRuntimePassage(p) && !isSpecialPassage(p.name) && linkable(p.name)).map(p => ({
    label: p.name,
    kind: 18, // CompletionItemKind.Reference
    detail: 'uri' in p ? p.uri : 'Compiler-generated media',
  }));
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

export const completionsPlugin: SpindlePlugin = {
  id: 'completions',
  capabilities: {
    completionProvider: {
      triggerCharacters: ['{', '$', '_', '@', '%', '[', '.'],
    },
  },
  initialize(ctx: PluginContext) {
    ctx.connection.onCompletion((params) => {
      const uri = params.textDocument.uri;
      const position: Position = {
        line: params.position.line,
        character: params.position.character,
      };
      const triggerChar = params.context?.triggerCharacter;
      return getCompletions(uri, position, triggerChar, ctx.workspace);
    });
  },
};
