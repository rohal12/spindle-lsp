import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { ErrorCodes, ResponseError } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { Passage, Position, Range } from '../core/types.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import { readStoryData } from '../core/workspace/story-data.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import { workspaceEdit } from '../core/plugin/workspace-edit.js';
import { lexJs, parseBoundVariable, parseCode, parseDeclarations, passagePieces, pieceOffset, type Piece, type BoundVariable } from '@rohal12/spindle/tooling';
import { collectVariableReferences, variableNameRange } from '../core/parsing/executable-refs.js';
import { positionToOffset, splitLines } from '../core/text.js';
import { bracketLinkMismatch } from '../core/parsing/link-runtime.js';
import { encodeEnclosingMarkup, importedPassageRefs, passageRefAt, type PassageRef } from '../core/markup/passage-refs.js';
import type { PassageMarkup } from '../core/markup/passage-markup.js';
import { encodeStringLiteralBody } from '../core/parsing/js-string-literal.js';
import { workspaceMacroHeads, macroHeadAt } from '../core/markup/macro-heads.js';
import { createsPassageBoundary, encodePassageName, isReservedPassageName, parseCompilerTwee } from '../core/parsing/passage-parser.js';
import {
  findPassageRefs,
  findVariableReferences,
  findTransientReferences,
  findWidgetReferences,
} from './references.js';

// ---------------------------------------------------------------------------
// Core rename functions (no LSP dependency)
// ---------------------------------------------------------------------------

export interface PrepareRenameResult {
  range: Range;
  placeholder: string;
}

export interface RenameEdit {
  range: Range;
  newText: string;
}

/**
 * Determine if the symbol at the cursor is renameable, and return its range + placeholder.
 */
export function prepareRename(
  uri: string,
  position: Position,
  workspace: WorkspaceModel,
): PrepareRenameResult | null {
  const symbol = workspace.withDocumentScope(uri, model => resolveSymbolAtCursor(uri, position, model));
  if (!symbol) return null;
  return { range: symbol.range, placeholder: symbol.name };
}

/**
 * Compute all text edits for a rename operation.
 * Returns a map of URI -> list of edits.
 */
export function computeRename(
  uri: string,
  position: Position,
  newName: string,
  workspace: WorkspaceModel,
): Map<string, RenameEdit[]> {
  return planRename(uri, position, newName, workspace).edits;
}

function planRename(uri: string, position: Position, newName: string, workspace: WorkspaceModel) {
  return workspace.withDocumentScope(uri, model => {
    const symbol = resolveSymbolAtCursor(uri, position, model);
    const edits = symbol ? renameSymbol(uri, symbol, newName, model) : new Map<string, RenameEdit[]>();
    return { symbol, edits, checkMedia: model === workspace };
  });
}

function renameSymbol(uri: string, symbol: SymbolInfo, newName: string, workspace: WorkspaceModel): Map<string, RenameEdit[]> {
  const edits = new Map<string, RenameEdit[]>();
  const inScope = (target: string) => workspace.sharesStoryScope(uri, target);

  function addEdit(editUri: string, range: Range, text: string) {
    const existing = edits.get(editUri) ?? [];
    existing.push({ range, newText: text });
    edits.set(editUri, existing);
  }

  switch (symbol.kind) {
    case 'passage': {
      // Each reference spells its name in its own context (bracket link,
      // JavaScript string, text); encode per reference and fail before
      // returning any edit when a spelling cannot hold the name. The error
      // names the reference that cannot.
      // Renaming to its own name changes nothing; re-spelling references
      // could only alter their meaning.
      if (newName === symbol.name) return new Map();
      // A name another passage already holds would merge the two passages
      // (duplicate headers, every link ambiguous): reject before any edit.
      if (workspace.passages.getPassages(newName).some(passage => inScope(passage.uri))
        || workspace.hasCompilerPassageName(newName)) {
        throw new RenameError(`Cannot rename to ${JSON.stringify(newName)}: a passage with that name already exists.`).at(uri, symbol.range);
      }
      if (workspace.getEffectiveImportedPassage(symbol.name)) {
        throw new RenameError('The effective passage is in a compiler-selected HTML source. Update its name in the source project.').at(uri, symbol.range);
      }
      for (const { uri: documentUri, head } of workspaceMacroHeads(workspace)) {
        if (inScope(documentUri) && !head.closing && head.invocation && workspace.getEffectiveMacro(head.name) && workspace.macros.hasUnsafeConfiguredPassages(head.name)) {
          throw new RenameError(`Cannot rename: {${head.name}} has configured passage parameters whose positions are ambiguous, repeated or conflict with its runtime signature.`)
            .at(documentUri, head.range);
        }
      }
      for (const ref of importedPassageRefs(workspace)) {
        if (ref.name === symbol.name) throw importedReferenceError(ref.sourceUri).at(uri, symbol.range);
      }
      const refEdits: Array<{ uri: string; ref: PassageRef; text: string }> = [];
      for (const { uri: refUri, ref } of findPassageRefs(symbol.name, workspace)) {
        if (!inScope(refUri)) continue;
        try {
          refEdits.push({ uri: refUri, ref, text: encodePassageRefName(ref, newName) });
        } catch (error) {
          if (error instanceof RenameError) throw error.at(refUri, ref.range);
          throw error;
        }
      }
      // What each spelling means is the tooling API's to say: read the
      // rewritten passages back before any edit is returned
      for (const [passage, edits] of groupByPassage(refEdits)) {
        const broken = misreadRewrite(passage, edits, symbol.name, newName, workspace.usesTwee2(passage.doc.uri));
        if (broken) {
          const refUri = refEdits.find(edit => edit.ref === broken)!.uri;
          throw unrepresentable(newName, describeRef(broken)).at(refUri, broken.range);
        }
      }
      // The header spells the name with Twee escapes (`A\[B`); links and
      // macro arguments use the plain name.
      if (isReservedPassageName(newName)) {
        throw new RenameError(`Cannot rename to ${JSON.stringify(newName)}: it is a reserved passage name with a fixed meaning.`).at(uri, symbol.range);
      }
      const encoded = encodePassageName(newName);
      for (const declaration of workspace.passages.getPassages(symbol.name)) {
        if (!inScope(declaration.uri)) continue;
        if (encoded === undefined || (workspace.usesTwee2(declaration.uri) &&
          !legacyHeaderPreserved(declaration, encoded, newName, workspace))) {
          const reason = /[\r\n]/.test(newName) ? 'a passage header is a single line' : 'a passage header cannot represent that name exactly';
          throw new RenameError(`Cannot rename to ${JSON.stringify(newName)}: ${reason}.`).at(declaration.uri, declaration.nameRange);
        }
        addEdit(declaration.uri, declaration.nameRange, encoded);
      }
      for (const { uri: refUri, ref, text } of refEdits) addEdit(refUri, ref.range, text);
      preserveEntryPassage(symbol.name, newName, workspace, addEdit, inScope);
      break;
    }

    case 'variable': {
      const bareName = newName.startsWith('$') ? newName.slice(1) :
                       newName.startsWith('%') ? newName.slice(1) : newName;
      // Spindle's grammar is the sigil followed by word characters
      // (`declarationRegex` in story-variables, `[\w.]` in the tokenizer):
      // digit-leading names are valid and an internal `$` is not.
      if (!/^\w+$/.test(bareName)) {
        throw new RenameError(
          `Cannot rename to ${JSON.stringify(newName)}: a variable name must be word characters only (letters, digits and _; no \`$\`, \`%\`, \`.\` or spaces).`,
        ).at(uri, symbol.range);
      }
      // In code `%5` is the modulo operator, not a transient (`transform('%5')`
      // throws), so a transient cannot be named by digits first.
      if (symbol.sigil === '%' && /^\d/.test(bareName)) {
        throw new RenameError(
          `Cannot rename to ${JSON.stringify(newName)}: a transient name cannot start with a digit, \`%5\` is the modulo operator in code.`,
        ).at(uri, symbol.range);
      }
      const declaration = parseDeclarations(`${symbol.sigil}${bareName} = 0`, symbol.sigil);
      if (declaration.errors.length || declaration.declarations[0]?.name !== bareName) {
        throw new RenameError(`Cannot rename to ${JSON.stringify(newName)}: ${declaration.errors[0]?.message ?? 'invalid variable name'}.`).at(uri, symbol.range);
      }
      if (bareName === symbol.name) return new Map();
      if (workspace.variables.getDeclared().has(bareName) || workspace.variables.getDeclaredTransient().has(bareName)) {
        throw new RenameError(`Cannot rename to ${JSON.stringify(newName)}: a variable with that name already exists.`).at(uri, symbol.range);
      }
      for (const { passage, markup } of workspace.effectiveImportedMarkup()) {
        if (collectVariableReferences(markup).some(ref => ref.sigil === symbol.sigil && ref.name === symbol.name)) {
          throw importedReferenceError(passage.sourceUri).at(uri, symbol.range);
        }
      }
      const refs = symbol.sigil === '%'
        ? findTransientReferences(symbol.name, workspace, true)
        : findVariableReferences(symbol.name, workspace, true);
      // Input bindings supply editable roots; code references retain their
      // sigil and any property path. Read each passage's binding spans once.
      const bindings = new Map<PassageMarkup, Map<number, BoundVariable>>();
      const shorthands = new Map<PassageMarkup, Map<number, number>>();
      for (const ref of refs) {
        if (!inScope(ref.uri)) continue;
        const doc = workspace.markup.get(ref.uri)!;
        const passage = doc.passageAt(ref.range.start)!;
        const start = passage.contentOffset(positionToOffset(ref.range.start, doc.lineStarts));
        const end = passage.contentOffset(positionToOffset(ref.range.end, doc.lineStarts));
        let byStart = bindings.get(passage);
        if (!byStart) {
          byStart = new Map(collectVariableReferences(passage).flatMap(ref => ref.binding ? [[ref.start, ref.binding] as const] : []));
          bindings.set(passage, byStart);
          shorthands.set(passage, shorthandSpans(passage));
        }
        const binding = byStart.get(start);
        if (binding && binding.end === end) {
          let spelling = bareName;
          if (!binding.explicitSigil) {
            // Some story-variable names need a literal $ in an input binding.
            // Let the runtime reader decide whether the sigilless form works.
            try { parseBoundVariable(spelling); }
            catch { spelling = `$${spelling}`; }
          }
          addEdit(ref.uri, passage.range(binding.nameStart, binding.nameEnd), spelling);
          continue;
        }
        if (shorthands.get(passage)?.get(start) === end) {
          // Spindle emits the decoded, unsigilled name as the property key.
          // Keep that key for both object literals and destructuring targets.
          const key = /^\d/.test(symbol.name) ? JSON.stringify(symbol.name) : symbol.name;
          const spelling = `${key}: ${symbol.sigil}${bareName}`;
          addEdit(ref.uri, ref.range, encodeEnclosingMarkup(passage, start, end, spelling));
          continue;
        }
        const base = variableNameRange(passage, { start, end, sigil: symbol.sigil, name: symbol.name });
        if (!base) throw new RenameError('Cannot locate the variable name safely.').at(ref.uri, ref.range);
        addEdit(ref.uri, base, bareName);
      }
      break;
    }

    case 'widget': {
      if (!/^[A-Za-z][\w-]*$/.test(newName)) {
        throw new RenameError(
          `Cannot rename to ${JSON.stringify(newName)}: a widget name must start with a letter and contain only letters, digits, _ and - to be called as {name}.`,
        ).at(uri, symbol.range);
      }
      if (newName.toLowerCase() !== symbol.name.toLowerCase() && workspace.macros.getMacro(newName)) {
        throw new RenameError(
          `Cannot rename to ${JSON.stringify(newName)}: a macro of that name already exists.`,
        ).at(uri, symbol.range);
      }
      const destination = workspace.widgets.getWidget(newName);
      if (destination && inScope(destination.uri) && destination.name.toLowerCase() !== symbol.name.toLowerCase()) {
        throw new RenameError(`Cannot rename to ${JSON.stringify(newName)}: a widget with that name already exists.`).at(uri, symbol.range);
      }
      const lowerName = symbol.name.toLowerCase();
      if (newName.toLowerCase() !== lowerName) {
        for (const { passage, markup } of workspace.effectiveImportedMarkup()) {
          if ((lowerName === 'link' && markup.bracketLinks.length > 0) ||
            markup.invocations.some(call => call.name.toLowerCase() === lowerName)) {
            throw importedReferenceError(passage.sourceUri).at(uri, symbol.range);
          }
        }
      }
      // Rename invocations
      const invocationRefs = findWidgetReferences(symbol.name, workspace, false).filter(ref => inScope(ref.uri));
      // Brackets dispatch to the fixed name `link`. There is no widget name
      // to edit, so changing dispatch would silently leave these calls behind.
      const implicit = invocationRefs.find(ref => ref.implicit);
      if (implicit && newName.toLowerCase() !== symbol.name.toLowerCase()) {
        throw new RenameError('Cannot rename a link widget while bracket links implicitly invoke it. Replace those bracket links with explicit widget calls first.')
          .at(implicit.uri, implicit.range);
      }
      for (const ref of invocationRefs) {
        if (ref.implicit) continue;
        const doc = workspace.markup.get(ref.uri)!;
        const start = positionToOffset(ref.range.start, doc.lineStarts);
        const end = positionToOffset(ref.range.end, doc.lineStarts);
        if (doc.text.slice(start, end) !== newName) addEdit(ref.uri, ref.range, newName);
      }

      // Rename definition (just the name, keeping any quotes)
      const widget = workspace.widgets.getWidget(symbol.name);
      if (widget && widget.name !== newName && inScope(widget.uri)) {
        addEdit(widget.uri, widget.nameRange, newName);
      }
      break;
    }
  }

  return edits;
}

function importedReferenceError(sourceUri: string): RenameError {
  return new RenameError(`Cannot rename: a reference in compiler-selected HTML source ${fileURLToPath(sourceUri)} needs to be updated in the source project.`);
}

function legacyHeaderPreserved(declaration: Passage, encoded: string, name: string, workspace: WorkspaceModel): boolean {
  const line = splitLines(workspace.documents.getText(declaration.uri)!)[declaration.nameRange.start.line];
  const { start, end } = declaration.nameRange;
  const before = parseCompilerTwee(line, true).passages[0];
  const result = parseCompilerTwee(line.slice(0, start.character) + encoded + line.slice(end.character), true);
  const after = result.passages[0];
  return result.passages.length === 1 && after.name === name
    && isDeepStrictEqual(after.tags, before.tags) && isDeepStrictEqual(after.metadata, before.metadata)
    && !result.diagnostics.some(diagnostic => diagnostic.level === 'error');
}

/** Public parser attribution, indexed once per passage in source coordinates. */
function shorthandSpans(passage: PassageMarkup): Map<number, number> {
  const spans = new Map<number, number>();
  for (const piece of passage.pieces) {
    if (piece.kind !== 'code') continue;
    try {
      for (const ref of parseCode(piece.code, piece.goal).refs) {
        if (ref.shorthand) spans.set(pieceOffset(piece, ref.start), pieceOffset(piece, ref.end));
      }
    } catch {
      // Malformed code has no authoritative shorthand attribution.
    }
  }
  return spans;
}

/** Preserve the compiler's explicit StoryData start, or its implicit Start. */
function preserveEntryPassage(
  oldName: string,
  newName: string,
  workspace: WorkspaceModel,
  addEdit: (uri: string, range: Range, text: string) => void,
  inScope: (uri: string) => boolean,
): void {
  if (workspace.compilerStart) {
    if (oldName === workspace.compilerStart) {
      throw new RenameError('Cannot rename the configured starting passage. Update startPassage in twee-ts.config.json along with the passage name.');
    }
    return;
  }
  const imported = workspace.getEffectiveImportedStoryData();
  if (imported !== undefined) {
    if (oldName === (readStoryData(imported, false).start || 'Start')) {
      throw new RenameError('Cannot rename the starting passage selected by imported StoryData. Set startPassage in twee-ts.config.json along with the passage name, or update the imported story’s entry metadata.');
    }
    return;
  }
  const effective = workspace.getEffectiveAuthoredPassage('StoryData');
  if (!effective) {
    if (oldName !== 'Start') return;
    const sources = new Set(workspace.passages.getPassages(oldName).map(passage => passage.uri));
    for (const uri of [...sources].reverse()) {
      if (!inScope(uri) || !workspace.includesStoryData(uri)) continue;
      const text = workspace.documents.getText(uri)!;
      const parsed = parseCompilerTwee(text, workspace.usesTwee2(uri));
      const start = parsed.passages.filter(passage => passage.name === oldName).at(-1);
      if (!start?.source?.line) continue;
      // Place metadata before the accepted Start so a later malformed header cannot hide it.
      const line = start.source.line - 1;
      const character = line === 0 ? text.match(/^\uFEFF+/)?.[0].length ?? 0 : 0;
      const position = { line, character };
      const eol = /\r\n|[\r\n]/.exec(text)?.[0] ?? '\n';
      addEdit(uri, { start: position, end: position }, `:: StoryData${eol}${JSON.stringify({ start: newName })}${eol}${eol}`);
      return;
    }
    throw new RenameError('Cannot preserve the entry passage: the compiler did not accept a Start passage in the project.');
  }

  const current = workspace.markup.get(effective.uri)!.passages.find(p => p.passage === effective)!;
  const entry = renameEntryMetadata(current, workspace.passages.getStoryDataText(effective));
  if (!entry) {
    throw new RenameError('Cannot preserve the entry passage: StoryData must contain a valid JSON object.').at(effective.uri, effective.nameRange);
  }
  if (entry.start !== oldName) return;
  if (!entry.validStart) {
    throw new RenameError('Cannot preserve the entry passage: StoryData.start must be a string.').at(effective.uri, effective.nameRange);
  }

  // Keep valid fallback declarations in sync if the effective entry moves.
  const declarations = workspace.passages.getPassages('StoryData').filter(passage =>
    workspace.includesStoryData(passage.uri) && workspace.passages.getStoryDataText(passage) !== undefined);
  const byPassage = new Map<Passage, PassageMarkup>();
  for (const uri of new Set(declarations.map(declaration => declaration.uri))) {
    for (const passage of workspace.markup.get(uri)!.passages) byPassage.set(passage.passage, passage);
  }
  for (const declaration of declarations) {
    const passage = byPassage.get(declaration)!;
    const metadata = declaration === effective ? entry : renameEntryMetadata(passage, workspace.passages.getStoryDataText(declaration));
    if (!metadata?.validStart || metadata.start !== oldName) continue;

    for (const range of metadata.values) addEdit(declaration.uri, range, JSON.stringify(newName));
    if (!metadata.values.length) {
      const index = metadata.objectStart + 1;
      addEdit(declaration.uri, passage.range(index, index), `"start":${JSON.stringify(newName)}${Object.keys(metadata.data).length ? ',' : ''}`);
    }
  }
}

function renameEntryMetadata(passage: PassageMarkup, body: string | undefined) {
  if (body === undefined) return undefined;
  try {
    const data: Record<string, unknown> = JSON.parse(body);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;

    // The editor can extend this passage past a header the compiler rejected.
    // Map the compiler's JSON object into the editor's LF-normalized body.
    const objectText = body.trim();
    const objectStart = passage.content.indexOf('{');
    if (objectStart < 0 || !passage.content.startsWith(objectText, objectStart)) return undefined;

    // Use the lexer to locate top-level fields, including repeated keys and
    // escaped spellings that would be lost in the decoded JSON object.
    let depth = 0;
    let startValue = false;
    let entryFields = 0;
    let nullValue: Range | undefined;
    const values: Range[] = [];
    lexJs(objectText, {
      code(ch) {
        if (ch === '{' || ch === '[') depth++;
        if (ch === '}' || ch === ']') depth--;
        if (ch === ',') startValue = false;
      },
      literal(text, index) {
        if (depth !== 1 || !text.startsWith('"')) return;
        const end = index + text.length;
        const colon = /^\s*:\s*/.exec(objectText.slice(end));
        if (colon) {
          startValue = isEntryField(JSON.parse(text));
          if (!startValue) return;
          entryFields++;
          const offset = end + colon[0].length;
          if (objectText.startsWith('null', offset)) {
            nullValue = passage.range(objectStart + offset, objectStart + offset + 4);
          }
        } else if (startValue) {
          values.push(passage.range(objectStart + index, objectStart + end));
        }
      },
    });
    const singleNull = entryFields === 1 && nullValue;
    if (singleNull) values.push(singleNull);
    return {
      data,
      objectStart,
      values,
      start: readStoryData(body, false).start || 'Start',
      validStart: !!singleNull || !Object.entries(data).some(([key, value]) => isEntryField(key) && typeof value !== 'string'),
    };
  } catch {
    return undefined;
  }
}

/** Ask the compiler which source keys name the entry, including Unicode case variants. */
function isEntryField(key: string): boolean {
  return readStoryData(JSON.stringify({ [key]: 'Start' })).start === 'Start';
}

/**
 * A rename that cannot be applied without corrupting a reference. The whole
 * request fails (a partial WorkspaceEdit would leave the story inconsistent);
 * `uri` and `range` locate the offending reference or declaration.
 */
export class RenameError extends Error {
  uri?: string;
  range?: Range;

  /** The same error, naming the 1-based position it concerns. */
  at(uri: string, range: Range): RenameError {
    const located = new RenameError(
      `${this.message} (at ${uri}:${range.start.line + 1}:${range.start.character + 1})`,
    );
    located.uri = uri;
    located.range = range;
    return located;
  }
}

function unrepresentable(newName: string, where: string): RenameError {
  return new RenameError(`Cannot rename to ${JSON.stringify(newName)}: it cannot be written inside ${where}.`);
}

/** Where a reference is written, for a message. */
function describeRef(ref: PassageRef): string {
  switch (ref.form) {
    case 'bracket': return 'a [[link]] (it cannot contain |, ->, <-, [[, ]], a line break, or leading/trailing whitespace)';
    case 'text': return `the text of {${ref.macro}}`;
    case 'quoted': return `a ${ref.quote ?? '"'}-quoted {${ref.macro}} argument`;
  }
}

/**
 * Spell `newName` for the reference's context so that Spindle reads the
 * same name back: a bracket link target as written, a quoted argument as a
 * JavaScript string literal (the escapes of quote, backslash and line breaks
 * included; `passageTarget` reads it), and, inside the quoted argument of
 * another macro (a label), once more with that string's escapes. Throws
 * RenameError when the context cannot represent it. computeRename also reads
 * the rewritten passage back, which decides what only the markup can (a name
 * with `->` in a link, a quote in an attribute value).
 */
export function encodePassageRefName(ref: PassageRef, newName: string): string {
  let spelling: string;
  switch (ref.form) {
    case 'bracket':
      // The link macro that renders the link must carry the name: a line
      // break makes its quoted target an expression, and the click fails
      if (bracketLinkMismatch('label', newName)) throw unrepresentable(newName, describeRef(ref));
      spelling = newName;
      break;
    case 'quoted':
      spelling = encodeStringLiteralBody(newName, ref.quote ?? '"');
      break;
    case 'text':
      spelling = newName;
      break;
  }
  return encodeEnclosingMarkup(ref.passage, ref.start, ref.end, spelling);
}

function groupByPassage(edits: Array<{ ref: PassageRef; text: string }>): Map<PassageMarkup, Array<{ ref: PassageRef; text: string }>> {
  const groups = new Map<PassageMarkup, Array<{ ref: PassageRef; text: string }>>();
  for (const edit of edits) {
    const group = groups.get(edit.ref.passage);
    if (group) group.push(edit);
    else groups.set(edit.ref.passage, [edit]);
  }
  return groups;
}

/** What a piece is, for comparing a passage before and after a rename (`rename` maps passage names). */
function signature(piece: Piece, rename: (name: string) => string): string {
  switch (piece.kind) {
    case 'passage': return `passage ${piece.macro} ${rename(piece.name)}`;
    case 'code': return `code ${piece.goal} ${piece.macro ?? ''} ${piece.code}`;
    case 'text': return `text ${piece.where}`;
    case 'argument-error': return `error ${piece.macro}`;
  }
}

/**
 * Apply the edits to the passage and read it back with the tooling API: the
 * rewrite must name `newName` where it named `oldName` and read every other
 * piece as before. Returns the first reference that does not, else null.
 */
function misreadRewrite(
  passage: PassageMarkup,
  edits: Array<{ ref: PassageRef; text: string }>,
  oldName: string,
  newName: string,
  twee2Compat: boolean,
): PassageRef | null {
  const parts: string[] = [];
  let cursor = 0;
  for (const { ref, text } of [...edits].sort((a, b) => a.ref.start - b.ref.start)) {
    parts.push(passage.content.slice(cursor, ref.start), text);
    cursor = ref.end;
  }
  parts.push(passage.content.slice(cursor));
  const content = parts.join('');
  if (createsPassageBoundary(passage.content, content, twee2Compat)) {
    throw new RenameError(`Cannot rename to ${JSON.stringify(newName)}: the rewritten reference would change the Twee passage boundaries.`)
      .at(passage.doc.uri, passage.passage.nameRange);
  }
  const before = passage.pieces.map(piece => signature(piece, name => (name === oldName ? newName : name)));
  const after = passagePieces(content, passage.doc.context.macros).map(piece => signature(piece, name => name));
  const at = before.findIndex((sig, index) => sig !== after[index]);
  if (at === -1 && before.length === after.length) return null;
  const index = at === -1 ? before.length : at;
  const owner = edits.filter(edit => edit.ref.piece <= index).at(-1) ?? edits[0];
  return owner.ref;
}

// ---------------------------------------------------------------------------
// Symbol resolution
// ---------------------------------------------------------------------------

type SymbolInfo = {
  name: string;
  range: Range;
} & ({ kind: 'passage' | 'widget' } | { kind: 'variable'; sigil: '$' | '%' });

function resolveSymbolAtCursor(
  uri: string,
  position: Position,
  workspace: WorkspaceModel,
): SymbolInfo | null {
  const header = workspace.passages.nameAt(uri, position);
  if (header) {
    return isReservedPassageName(header.name) ? null : { kind: 'passage', name: header.name, range: header.nameRange };
  }

  // --- $variable / %transient ---
  const variable = workspace.variables.referenceAt(uri, position, true);
  if (variable) {
    const declarations = variable.sigil === '%' ? workspace.variables.getDeclaredTransient() : workspace.variables.getDeclared();
    if (declarations.has(variable.name) && !declarations.get(variable.name)?.declarationUri) return null;
    return { kind: 'variable', name: variable.name, sigil: variable.sigil, range: variable.range };
  }

  // --- Widget definition: {widget "name" ...} ---
  const declaration = workspace.widgets.definitionAt(uri, position);
  if (declaration) return { kind: 'widget', name: declaration.name, range: declaration.nameRange };

  // --- Widget invocation: {widgetName ...} or block widget closing tag {/widgetName} ---
  const doc = workspace.markup.get(uri);
  const head = doc && macroHeadAt(doc, position);
  if (head?.invocation) {
    const widget = workspace.widgets.getWidget(head.name);
    if (widget?.uri && workspace.sharesStoryScope(uri, widget.uri) && !workspace.getEffectiveMacro(head.name)
      && (!head.closing || workspace.isContainer(head.name))) {
      return { kind: 'widget', name: head.name, range: head.range };
    }
  }

  // --- Passage name written out: [[link]] or a quoted macro argument ---
  const passageRef = doc && passageRefAt(doc, position);
  if (passageRef && !isReservedPassageName(passageRef.name) && workspace.passages.getPassages(passageRef.name)
    .some(passage => workspace.sharesStoryScope(uri, passage.uri))) {
    return { kind: 'passage', name: passageRef.name, range: passageRef.range };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

function conflictingRenameTargets(
  edits: ReadonlyMap<string, RenameEdit[]>,
  { isCurrentEditTarget, openDocument, workspace }: PluginContext,
): ResponseError<void> | undefined {
  const byFile = new Map<string, string>();
  for (const [uri, changes] of edits) {
    if (isCurrentEditTarget && !isCurrentEditTarget(uri)) {
      return new ResponseError(ErrorCodes.InvalidParams,
        `Cannot rename: the source path for ${uri} changed. Reopen the source before renaming.`);
    }
    if (!uri.startsWith('file:')) continue;
    // A closed file has no client text snapshot. An editor may omit the BOM
    // from its text model, making first-line edits in disk coordinates unsafe.
    if (changes.some(({ range }) => range.start.line === 0) && workspace.documents.getText(uri)?.startsWith('\uFEFF')
      && openDocument?.(uri)?.uri !== uri) {
      return new ResponseError(ErrorCodes.InvalidParams,
        `Cannot rename: open ${uri} so the editor can provide the first-line coordinates of the file with a byte order mark.`);
    }
    if (edits.size < 2) continue;
    const path = fileURLToPath(uri);
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const identity = `${stat.dev}:${stat.ino}`;
    const previous = byFile.get(identity);
    if (previous !== undefined) {
      return new ResponseError(ErrorCodes.InvalidParams,
        `Cannot rename: ${previous} and ${path} refer to the same file. Resolve the hard links or aliases before renaming.`);
    }
    byFile.set(identity, path);
  }
}

export const renamePlugin: SpindlePlugin = {
  id: 'rename',
  capabilities: {
    renameProvider: {
      prepareProvider: true,
    },
  },
  initialize(ctx: PluginContext) {
    ctx.connection.onPrepareRename((params) => {
      const result = prepareRename(
        params.textDocument.uri,
        { line: params.position.line, character: params.position.character },
        ctx.workspace,
      );
      if (!result) return null;
      return {
        range: result.range,
        placeholder: result.placeholder,
      };
    });

    ctx.connection.onRenameRequest(({ textDocument: { uri }, position, newName }) => {
      const workspace = ctx.workspace;
      try {
        const { symbol, edits, checkMedia } = planRename(uri, position, newName, workspace);
        const edit = workspaceEdit(edits, ctx.documentVersion);
        const generation = workspace.markup.generation;
        const editedSources = [...edits.keys()];
        const finish = (newPeer = false) => {
          if (generation !== workspace.markup.generation) {
            return new ResponseError(ErrorCodes.InvalidParams, 'The story changed while checking the rename. Retry with the current sources.');
          }
          if (edits.size && ctx.isCurrentMacroConfig?.() === false) {
            return new ResponseError(ErrorCodes.InvalidParams,
              'Cannot rename: The macro configuration changed or could not be read. Wait for it to be indexed.');
          }
          if (newPeer || editedSources.some(uri => ctx.isSharedPassageSource?.(uri))) {
            return new ResponseError(ErrorCodes.InvalidParams, 'Cannot rename: an edited source also belongs to another active story project.');
          }
          const isCurrentSource = ctx.isCurrentIndexedSource;
          if (edits.size && isCurrentSource) {
            // Even a source without a planned edit can have gained a reference or declaration.
            const changed = workspace.documents.getUris().find(source =>
              workspace.sharesStoryScope(uri, source) && !isCurrentSource(source, edits.has(source) ? 'edit' : undefined));
            if (changed !== undefined) {
              return new ResponseError(ErrorCodes.InvalidParams,
                `Cannot rename: ${changed} changed or could not be read. Open the source in the editor to provide current text and coordinates.`);
            }
          }
          return conflictingRenameTargets(edits, ctx) ?? edit;
        };
        const checkPeers = () => edits.size && ctx.hasNewSharedSources
          ? ctx.hasNewSharedSources(editedSources).then(finish)
          : finish();
        if (symbol?.kind === 'passage' && edits.size && checkMedia && workspace.compilerMedia.length) {
          const updated = new Map([...edits].map(([uri, changes]) => {
            const doc = TextDocument.create(uri, 'twee', 0, workspace.documents.getText(uri)!);
            return [uri, TextDocument.applyEdits(doc, changes)];
          }));
          return workspace.movedMediaDestination(updated).then(moved => {
            if (generation !== workspace.markup.generation) return finish();
            if (moved !== undefined) {
              const error = new RenameError(`Cannot rename: the compiler would change the generated media destination ${JSON.stringify(moved)}.`)
                .at(uri, symbol.range);
              return new ResponseError(ErrorCodes.InvalidParams, error.message);
            }
            return checkPeers();
          });
        }
        return checkPeers();
      } catch (error) {
        if (error instanceof RenameError) {
          return new ResponseError(ErrorCodes.InvalidParams, error.message);
        }
        throw error;
      }
    });
  },
};
