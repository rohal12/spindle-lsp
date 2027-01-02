import { createRequire as createCompilerRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument, isAlias, isMap, isScalar, stringify as stringifyYaml } from 'yaml';
import type { ClientCapabilities, Command, WorkspaceEdit } from 'vscode-languageserver';
import { workspaceEdit } from '../core/plugin/workspace-edit.js';
import type { Position, Range } from '../core/types.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext, StorySourceChecks } from '../core/plugin/plugin-api.js';
import { DiagnosticCode, type SpindleDiagnostic } from '../core/diagnostic-codes.js';
import { computeDiagnostics } from './diagnostics.js';
import { isDeepStrictEqual } from 'node:util';
import { findConfigFile, findConfigRoot, parseJsonConfig } from '../core/workspace/config-loader.js';
import { readRegularFile } from '../core/workspace/regular-files.js';
import { missingStoryVariablesOwner } from '../core/workspace/story-variables-owner.js';
import { isMacroSource } from '../core/workspace/macro-sources.js';
import { PassageNameEditor } from './code-actions/passage-edits.js';
import { MacroSpellingEdits } from './code-actions/macro-spelling.js';
import { buildLineStarts, offsetToPosition as textPosition, splitLines } from '../core/text.js';
import { encodePassageName } from '../core/parsing/passage-parser.js';

const QUICK_FIX = 'quickfix';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CodeAction {
  title: string;
  kind: string;
  diagnosticCodes: string[];
  /** The current diagnostics addressed by this action, filled by computeCodeActions. */
  diagnostics?: SpindleDiagnostic[];
  /** The client diagnostic when its data had to be recovered. */
  requestedDiagnostic?: SpindleDiagnostic;
  /** URI of a file that must be created (empty) before applying `edits`. */
  createFile?: string;
  /** Recompute and validate this expensive passage edit when selected. */
  deferred?: boolean;
  edits: Array<{ uri: string; range: Range; newText: string }>;
}

export interface CodeActionOptions {
  /** Workspace root (filesystem path or file:// URI) used to locate the project config. */
  workspaceRoot?: string;
  openDocument?: PluginContext['openDocument'];
  isSharedPassageSource?: PluginContext['isSharedPassageSource'];
  hasVariableDeclarationConflict?: PluginContext['hasVariableDeclarationConflict'];
  isCurrentIndexedSource?: PluginContext['isCurrentIndexedSource'];
  storySourcesCurrent?: StorySourceChecks;
  /** Rewritten passage characters to validate eagerly per project; selection uses Infinity. */
  passageEditBudget?: number;
  /** Match the published message when a client drops diagnostic data. */
  allowMissingDiagnosticData?: boolean;
}

// ---------------------------------------------------------------------------
// Core code actions function (no LSP dependency)
// ---------------------------------------------------------------------------

/**
 * Compute quick-fix code actions for the given diagnostics. What a fix needs
 * to know travels in the diagnostic's `data` (see `DiagnosticData`).
 *
 * Supported fixes:
 *  - SP100 (unknown macro) -> "Change to '{suggestion}'", "Add 'macroName' to <project config>"
 *  - SP101, SP102 (unclosed block or element) -> "Insert {/name}" at the end of the passage
 *  - SP113 (`{goto Kitchen}`) -> "Quote the passage name"
 *  - SP200 (undeclared variable) -> "Declare '$varName' in StoryVariables"
 *  - SP202 (no StoryVariables) -> "Create StoryVariables passage"
 *  - SP203 (undeclared transient) -> "Declare '%varName' in StoryTransients"
 *  - SP300 (broken link) -> "Change to '{suggestion}'", "Create passage 'Name'"
 */
export function computeCodeActions(
  uri: string,
  diagnostics: SpindleDiagnostic[],
  workspace: WorkspaceModel,
  options: CodeActionOptions = {},
): CodeAction[] {
  return workspace.withDocumentScope(uri, model => codeActionsInScope(uri, diagnostics, model, options));
}

function codeActionsInScope(uri: string, diagnostics: SpindleDiagnostic[], workspace: WorkspaceModel, options: CodeActionOptions): CodeAction[] {
  const actions: CodeAction[] = [];
  const declarations = new Map<'$' | '%', MacroConfigAction | null>();
  const declare = (sigil: '$' | '%', name: string) => {
    if (options.storySourcesCurrent?.variableDeclarations === false) return [];
    if (!declarations.has(sigil)) declarations.set(sigil, prepareDeclaration(workspace, sigil, options));
    const action = declarations.get(sigil)?.(name);
    // Each diagnostic keeps its own action while sharing the prepared edit.
    return action ? [{ ...action }] : [];
  };
  let configAction: MacroConfigAction | null | undefined;
  const addMacro = (name: string): CodeAction | null => {
    if (configAction === undefined) configAction = prepareMacroConfig(uri, workspace, options);
    return configAction?.(name) ?? null;
  };
  const creations = new Map<string, CodeAction | undefined>();
  let appendPassage: ((body: string) => TextEdit) | undefined;
  let sharedSource: boolean | undefined;
  const createPassage = (name: string) => {
    if (sharedSource ??= options.isSharedPassageSource?.(uri, { includePendingProjects: true }) ?? false) return;
    if (!creations.has(name)) {
      if (!appendPassage) {
        const text = workspace.documents.getText(uri) ?? '';
        const eol = lineEndingFor(workspace, uri);
        const end = insertLinesAt(text, Infinity, '', eol);
        appendPassage = body => ({ range: end.range, newText: end.newText + body.replace(/\r?\n/g, eol) });
      }
      creations.set(name, passageCreation(uri, name, workspace, appendPassage));
    }
    return creations.get(name);
  };
  const byIdentity = indexDiagnostics(uri, workspace);
  const sharedDiagnostics = new Map<WorkspaceModel, ReturnType<typeof indexDiagnostics>>();
  const spelling = new MacroSpellingEdits();
  const agreesWithSharedProjects = (diag: SpindleDiagnostic, verify?: (other: WorkspaceModel, otherUri: string) => boolean) => !options.isSharedPassageSource?.(uri, {
    includePendingProjects: true,
    existingLinkTarget: diag.data?.kind === 'unknown-passage' ? diag.data.name : undefined,
    diagnosticFixApplies: (other, otherUri) => {
      if (!sharedDiagnostics.has(other)) {
        const sameText = other.documents.getText(otherUri) === workspace.documents.getText(uri);
        sharedDiagnostics.set(other, sameText ? indexDiagnostics(otherUri, other) : new Map());
      }
      const candidates = sharedDiagnostics.get(other)?.get(diagnosticIdentity(diag));
      return !!candidates?.some(candidate => sameFixDiagnostic(diag, candidate)) && (verify?.(other, otherUri) ?? true);
    },
  });
  const passageEditors = new Map<WorkspaceModel, PassageNameEditor>();
  const passageEditor = (model: WorkspaceModel, source: string) => {
    let editor = passageEditors.get(model);
    if (!editor) {
      editor = new PassageNameEditor(model.markup.get(source), options.passageEditBudget ?? 100_000, model.usesTwee2(source));
      passageEditors.set(model, editor);
    }
    return editor;
  };
  const editPassage: PassageEdit = (diag, name) => {
    const edit = passageEditor(workspace, uri).edit(diag, name);
    if (!edit) return;
    let deferred = edit === 'deferred';
    if (!agreesWithSharedProjects(diag, (other, otherUri) => {
      if (diag.code === DiagnosticCode.BrokenPassageLink && !other.hasPassageDestination(name)) return false;
      if (edit === 'deferred') return true;
      const otherEdit = passageEditor(other, otherUri).edit(diag, name);
      deferred ||= otherEdit === 'deferred';
      return otherEdit === 'deferred' || isDeepStrictEqual(edit, otherEdit);
    })) return;
    return deferred ? 'deferred' : edit;
  };

  for (const requested of diagnostics) {
    // Client diagnostic data can still contain positions from an earlier
    // publication, even when the editor has moved the visible range.
    const missingData = options.allowMissingDiagnosticData && requested.data === undefined;
    const fresh = byIdentity.get(diagnosticIdentity(requested))?.find(candidate => isDeepStrictEqual(candidate.range, requested.range)
      && (missingData ? candidate.message === requested.message : isDeepStrictEqual(candidate.data, requested.data)));
    const diag = missingData && fresh ? fresh : requested;
    // SP202 uses no saved location or data: its fix derives the owner and
    // verifies the missing declaration from the current complete workspace.
    if (!fresh && diag.code !== DiagnosticCode.NoStoryVariables) continue;
    const firstAction = actions.length;
    switch (diag.code) {
      case DiagnosticCode.UndefinedMacro:
        actions.push(...fixUndefinedMacro(uri, diag, addMacro, (range, suggestion) => {
          const edits = spelling.edit(workspace.markup.get(uri), range, suggestion);
          if (edits && agreesWithSharedProjects(diag, (other, otherUri) =>
            isDeepStrictEqual(edits, spelling.edit(other.markup.get(otherUri), range, suggestion)))) return edits;
        }));
        break;
      case DiagnosticCode.MalformedContainer:
      case DiagnosticCode.MalformedElement:
        if (diag.data?.kind === 'unclosed-block' && agreesWithSharedProjects(diag)) {
          actions.push(...fixUnclosedBlock(uri, diag));
        }
        break;
      case DiagnosticCode.UnquotedPassageName:
        actions.push(...fixUnquotedPassageName(uri, diag, editPassage));
        break;
      case DiagnosticCode.UndeclaredVariable:
        actions.push(...declareVariable(diag, '$', declare));
        break;
      case DiagnosticCode.NoStoryVariables: {
        if (options.storySourcesCurrent?.storyVariablesOwner === false) break;
        const action = fixNoStoryVariables(workspace, options);
        if (action) actions.push(action);
        break;
      }
      case DiagnosticCode.UndeclaredTransient:
        actions.push(...declareVariable(diag, '%', declare));
        break;
      case DiagnosticCode.BrokenPassageLink:
        if (options.storySourcesCurrent?.sharedDestinations !== false) {
          actions.push(...fixBrokenLink(uri, diag, editPassage, createPassage, workspace));
        }
        break;
      // No quick fix for other diagnostic codes
    }
    for (let i = firstAction; i < actions.length; i++) {
      actions[i].diagnostics = [diag];
      if (diag !== requested) actions[i].requestedDiagnostic = requested;
    }
  }

  return actions;
}

function diagnosticIdentity(diag: SpindleDiagnostic): string {
  const { start, end } = diag.range;
  return JSON.stringify([diag.code, start.line, start.character, end.line, end.character]);
}

function indexDiagnostics(uri: string, workspace: WorkspaceModel): Map<string, SpindleDiagnostic[]> {
  const byIdentity = new Map<string, SpindleDiagnostic[]>();
  for (const candidate of computeDiagnostics(uri, workspace)) {
    const key = diagnosticIdentity(candidate);
    const group = byIdentity.get(key);
    if (group) group.push(candidate);
    else byIdentity.set(key, [candidate]);
  }
  return byIdentity;
}

function sameFixDiagnostic(diag: SpindleDiagnostic, candidate: SpindleDiagnostic): boolean {
  const { data } = diag;
  const other = candidate.data;
  // The same missing name can have different suggestions in each story.
  if (data?.kind === 'unknown-macro') {
    return other?.kind === 'unknown-macro' && data.name === other.name && isDeepStrictEqual(data.nameRange, other.nameRange);
  }
  if (data?.kind === 'unknown-passage') {
    return other?.kind === 'unknown-passage' && data.name === other.name && data.macro === other.macro;
  }
  return isDeepStrictEqual(data, other);
}

// ---------------------------------------------------------------------------
// Quick fix: SP100 — Add macro to the project config
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG_FILENAME = 'spindle.config.yaml';

/** Metadata written for a newly configured macro. */
const NEW_MACRO_ENTRY = { description: '' };

type TextEdit = { range: Range; newText: string };
type MacroConfigAction = (name: string) => CodeAction | null;
type MacroConfigEdit = (name: string) => TextEdit | null;

function fixUndefinedMacro(
  uri: string,
  diag: SpindleDiagnostic,
  addMacro: MacroConfigAction,
  replace: (range: Range, suggestion: string) => TextEdit[] | undefined,
): CodeAction[] {
  const data = diag.data;
  if (data?.kind !== 'unknown-macro') return [];
  const actions: CodeAction[] = [];
  for (const suggestion of data.suggestions) {
    const edits = replace(data.nameRange, suggestion);
    if (edits) actions.push({
      title: `Change to '{${suggestion}}'`, kind: QUICK_FIX, diagnosticCodes: [DiagnosticCode.UndefinedMacro],
      edits: edits.map(edit => ({ uri, ...edit })),
    });
  }
  const config = addMacro(data.name);
  if (config) actions.push(config);
  return actions;
}

/** Select and prepare one authoritative config snapshot for this request. */
function prepareMacroConfig(
  uri: string,
  workspace: WorkspaceModel,
  options: CodeActionOptions,
): MacroConfigAction | null {
  const root = resolveConfigRoot(uri, options.workspaceRoot);
  if (!root) return null;

  const existingPath = findConfigFile(root);
  const configPath = existingPath ?? join(root, DEFAULT_CONFIG_FILENAME);
  const diskUri = pathToFileURL(configPath).href;
  const editor = options.openDocument?.(diskUri);
  let configUri = editor?.uri ?? diskUri;
  const action = (macroName: string) => ({
    title: `Add '${macroName}' to ${basename(configPath)}`,
    kind: QUICK_FIX,
    diagnosticCodes: [DiagnosticCode.UndefinedMacro],
  });

  // Prefer the live editor contents when the config is open.
  let text = editor?.getText() ?? workspace.documents.getText(configUri);
  const diskOnly = text === undefined;
  if (!existingPath && text === undefined) {
    const start: Position = { line: 0, character: 0 };
    return macroName => ({
      ...action(macroName),
      createFile: configUri,
      edits: [{
        uri: configUri,
        range: { start, end: start },
        newText: stringifyYaml({ macros: { [macroName]: NEW_MACRO_ENTRY } }),
      }],
    });
  }

  if (text === undefined && existingPath) {
    try {
      // Pin a closed config's edit to the file read for its ranges.
      const target = realpathSync.native(existingPath);
      text = readRegularFile(target);
      configUri = pathToFileURL(target).href;
    } catch {
      return null;
    }
  }
  if (text === undefined) return null;
  const ambiguousFirstLine = diskOnly && text.startsWith('\uFEFF');

  try {
    const editFor = configPath.toLowerCase().endsWith('.json')
      ? prepareJsonConfig(text)
      : prepareYamlConfig(text);
    if (!editFor) return null;
    return macroName => {
      try {
        const edit = editFor(macroName);
        // The client's text model may omit the BOM on the first line.
        if (!edit || (ambiguousFirstLine && edit.range.start.line === 0)) return null;
        return { ...action(macroName), edits: [{ uri: configUri, ...edit }] };
      } catch {
        return null;
      }
    };
  } catch {
    // YAML may parse without errors but fail while resolving aliases or
    // serializing the edit. Independent spelling fixes remain valid.
    return null;
  }
}

/**
 * Determine the directory whose config the quick fix should target.
 * Walks up from the workspace folder or, without one, the document's
 * directory. The starting folder is the fallback when no config exists.
 */
function resolveConfigRoot(uri: string, workspaceRoot: string | undefined): string | null {
  if (workspaceRoot) {
    return findConfigRoot(workspaceRoot.startsWith('file:') ? fileURLToPath(workspaceRoot) : workspaceRoot);
  }
  if (!uri.startsWith('file:')) return null;

  return findConfigRoot(dirname(fileURLToPath(uri)));
}

/** Key path of the `macros` mapping, honouring the legacy `spindle-0` wrapper (see config-loader). */
function macrosPath(root: unknown): string[] {
  const legacy = (root as Record<string, unknown> | null)?.['spindle-0'];
  return legacy !== null && typeof legacy === 'object' ? ['spindle-0', 'macros'] : ['macros'];
}

function configuredMacroNames(macros: unknown): Set<string> {
  return new Set(macros !== null && typeof macros === 'object'
    ? Object.keys(macros).map(name => name.toLowerCase()) : []);
}

/**
 * Prepare independent edits under the `macros` mapping of a YAML config.
 * When `macros` is a non-empty block mapping, the entry is inserted right after
 * its last item, matching its indentation and leaving the rest of the file
 * untouched. Otherwise the document is updated through the YAML library and
 * only the changed span is replaced. Returns null when the config is not valid
 * YAML, is not a mapping, or already defines the macro.
 */
function prepareYamlConfig(text: string): MacroConfigEdit | null {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return null;
  if (doc.contents !== null && !isMap(doc.contents)) return null;

  const path = macrosPath(doc.toJS());
  for (let depth = 1; depth <= path.length; depth++) {
    const prefix = path.slice(0, depth);
    const node = doc.getIn(prefix, true);
    if (isAlias(node)) {
      // Materialize only this reference, including aliased ancestors such as
      // spindle-0; other users of each anchor stay unchanged.
      let value = node.toJS(doc);
      if (depth < path.length && isMap(node.resolve(doc))) {
        const key = path[depth];
        const child = value[key];
        if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
          // Detach the next mapping before createNode recreates shared anchors.
          value = { ...value, [key]: { ...child } };
        }
      }
      doc.setIn(prefix, doc.createNode(value));
    }
  }
  const parent = path.length > 1 ? doc.getIn(path.slice(0, -1), true) : doc.contents;
  const macros = doc.getIn(path, true);
  const names = configuredMacroNames(isMap(macros) ? macros.toJS(doc) : undefined);
  const eol = detectLineEnding(text) ?? '\n';

  if (isMap(parent) && isMap(macros) && !macros.flow && macros.items.length > 0 && macros.range) {
    const macrosKey = parent.items.find(p => isScalar(p.key) && p.key.value === 'macros')?.key;
    const firstKey = macros.items[0].key;
    if (isScalar(macrosKey) && macrosKey.range && isScalar(firstKey) && firstKey.range) {
      const indent = columnOf(text, firstKey.range[0]);
      const step = Math.max(indent - columnOf(text, macrosKey.range[0]), 1);
      // Insert at the start of the line following the end of the last item
      let offset = macros.range[1];
      if (offset > 0 && text[offset - 1] !== '\n') {
        const nl = text.indexOf('\n', offset);
        offset = nl === -1 ? text.length : nl + 1;
      }
      const lead = offset === text.length && text.length > 0 && !/[\r\n]$/.test(text) ? eol : '';
      const pos = offsetToPosition(text, offset);
      return macroName => {
        if (names.has(macroName.toLowerCase())) return null;
        const entry = stringifyYaml({ [macroName]: NEW_MACRO_ENTRY }, { indent: step })
          .replace(/^(?=.)/gm, ' '.repeat(indent));
        return { range: { start: pos, end: pos }, newText: lead + entry.replace(/\n/g, eol) };
      };
    }
  }

  return macroName => {
    if (names.has(macroName.toLowerCase())) return null;
    // Each action is applied on its own to the original editor snapshot.
    const updated = doc.clone();
    const mapping = updated.getIn(path, true);
    if (isMap(mapping)) mapping.set(macroName, updated.createNode(NEW_MACRO_ENTRY));
    else updated.setIn(path, updated.createNode({ [macroName]: NEW_MACRO_ENTRY }));
    return minimalEdit(text, updated.toString({ lineWidth: 0 }).replace(/\n/g, eol));
  };
}

/**
 * Prepare independent edits under the `macros` object of a JSON config,
 * keeping the file's indentation. Returns null when the config is not a valid
 * JSON object or already defines the macro.
 */
function prepareJsonConfig(text: string): MacroConfigEdit | null {
  let raw: unknown;
  try {
    raw = text.trim() ? parseJsonConfig(text) : {};
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const path = macrosPath(raw);
  const container = path.length > 1
    ? (raw as Record<string, Record<string, unknown>>)[path[0]]
    : raw as Record<string, unknown>;
  const macros = container.macros;
  const names = configuredMacroNames(macros);
  const entries = macros !== null && typeof macros === 'object' && !Array.isArray(macros) ? macros : {};

  const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? '  ';
  const newline = /[\r\n]$/.test(text) || !text.trim() ? '\n' : '';
  const eol = detectLineEnding(text) ?? '\n';
  const bom = text.startsWith('\uFEFF') ? text[0] : '';
  return macroName => {
    if (names.has(macroName.toLowerCase())) return null;
    const updated = { ...container, macros: { ...entries, [macroName]: NEW_MACRO_ENTRY } };
    const root = path.length > 1 ? { ...raw, [path[0]]: updated } : updated;
    return minimalEdit(text, bom + (JSON.stringify(root, null, indent) + newline).replace(/\n/g, eol));
  };
}

/** Zero-based column of `offset` within its line. */
function columnOf(text: string, offset: number): number {
  return offsetToPosition(text, offset).character;
}

function offsetToPosition(text: string, offset: number): Position {
  return textPosition(offset, buildLineStarts(text));
}

/** A single edit turning `oldText` into `newText` that spans only the differing region. */
function minimalEdit(oldText: string, newText: string): TextEdit {
  const max = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < max && oldText[prefix] === newText[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < max - prefix
    && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) suffix++;

  return {
    range: {
      start: offsetToPosition(oldText, prefix),
      end: offsetToPosition(oldText, oldText.length - suffix),
    },
    newText: newText.slice(prefix, newText.length - suffix),
  };
}

/**
 * Insert `body` (one or more complete lines, `\n`-terminated) at line index
 * `line`. When `line` lies past the last line (EOF), the edit targets the real
 * end of the text and a separator is prepended unless EOF is already at a line
 * boundary. `eol` is the line ending to write (see {@link lineEndingFor}).
 */
function insertLinesAt(text: string, line: number, body: string, eol: string): { range: Range; newText: string } {
  const lines = splitLines(text);
  const normalized = body.replace(/\r?\n/g, eol);
  if (line < lines.length) {
    const pos = { line, character: 0 };
    return { range: { start: pos, end: pos }, newText: normalized };
  }
  const end = offsetToPosition(text, text.length);
  const atBoundary = text.length === 0 || /[\r\n]$/.test(text);
  return { range: { start: end, end }, newText: (atBoundary ? '' : eol) + normalized };
}

/**
 * The line ending to write into document `uri`: its own when it has a line
 * break (CRLF if it uses any, otherwise LF or CR), otherwise (empty or header-only, nothing to
 * detect) that of the first other story document, in sorted URI order, that
 * has one, otherwise LF.
 */
function lineEndingFor(workspace: WorkspaceModel, uri: string): string {
  const fromOwn = detectLineEnding(workspace.documents.getText(uri) ?? '');
  if (fromOwn) return fromOwn;
  for (const other of [...workspace.documents.getUris()].sort()) {
    if (other === uri || isMacroSource(other)) continue;
    const found = detectLineEnding(workspace.documents.getText(other) ?? '');
    if (found) return found;
  }
  return '\n';
}

function detectLineEnding(text: string): string | undefined {
  if (text.includes('\r\n')) return '\r\n';
  if (text.includes('\n')) return '\n';
  return text.includes('\r') ? '\r' : undefined;
}

// ---------------------------------------------------------------------------
// Quick fix: SP200, SP203 — Declare a variable in StoryVariables or StoryTransients
// ---------------------------------------------------------------------------

function declareVariable(diag: SpindleDiagnostic, sigil: '$' | '%', declare: (sigil: '$' | '%', name: string) => CodeAction[]): CodeAction[] {
  if (diag.data?.kind !== 'undeclared-variable' || diag.data.sigil !== sigil) return [];
  return declare(sigil, diag.data.name);
}

/** Prepare one declaration destination per scope and request snapshot. */
function prepareDeclaration(workspace: WorkspaceModel, sigil: '$' | '%', options: CodeActionOptions): MacroConfigAction | null {
  const opposite = sigil === '$' ? workspace.variables.getDeclaredTransient() : workspace.variables.getDeclared();
  const passage = workspace.getVariableDeclarationPassage(sigil === '$' ? 'StoryVariables' : 'StoryTransients');
  if (!passage || options.isCurrentIndexedSource?.(passage.uri) === false) return null;
  const text = workspace.documents.getText(passage.uri);
  if (text === undefined) return null;

  const markup = workspace.markup.get(passage.uri)?.passages.find(p => p.passage === passage);
  if (!markup) return null;
  const boundary = markup.bodyEnd === text.length ? Infinity : markup.position(markup.content.length).line;
  const eol = lineEndingFor(workspace, passage.uri);
  const insertion = insertLinesAt(text, boundary, '', eol);
  const byName = new Map<string, CodeAction>();
  return name => {
    let action = byName.get(name);
    if (!action) {
      if (opposite.has(name) || options.hasVariableDeclarationConflict?.(passage, name)) return null;
      action = {
        title: `Declare '${sigil}${name}' in ${sigil === '$' ? 'StoryVariables' : 'StoryTransients'}`,
        kind: QUICK_FIX,
        diagnosticCodes: [sigil === '$' ? DiagnosticCode.UndeclaredVariable : DiagnosticCode.UndeclaredTransient],
        edits: [{ uri: passage.uri, range: insertion.range, newText: insertion.newText + `${sigil}${name} = 0${eol}` }],
      };
      byName.set(name, action);
    }
    return action;
  };
}

// ---------------------------------------------------------------------------
// Quick fix: SP202 — Create StoryVariables passage
// ---------------------------------------------------------------------------

function fixNoStoryVariables(
  workspace: WorkspaceModel,
  options: CodeActionOptions,
): CodeAction | null {
  // A source declaration with an omitted runtime role must be repaired in
  // place; appending a duplicate would replace its original body.
  if (workspace.hasPassageName('StoryVariables')) return null;
  // Same owner as the SP202 diagnostic, so applying the fix clears it.
  const targetUri = missingStoryVariablesOwner(workspace);
  if (targetUri === undefined || options.isSharedPassageSource?.(targetUri, { includePendingProjects: true })) return null;

  const text = workspace.documents.getText(targetUri);
  if (text === undefined) return null;

  const edit = insertLinesAt(text, splitLines(text).length, '\n:: StoryVariables\n', lineEndingFor(workspace, targetUri));

  return {
    title: 'Create StoryVariables passage',
    kind: QUICK_FIX,
    diagnosticCodes: [DiagnosticCode.NoStoryVariables],
    edits: [{ uri: targetUri, ...edit }],
  };
}

// ---------------------------------------------------------------------------
// Quick fix: SP101, SP102 — Close an unclosed block or element
// ---------------------------------------------------------------------------

/** Insert the missing closing tag where the passage ends. */
function fixUnclosedBlock(uri: string, diag: SpindleDiagnostic): CodeAction[] {
  if (diag.data?.kind !== 'unclosed-block') return [];
  const { closer, at, prefix = '' } = diag.data;
  return [{
    title: `Insert ${closer}`,
    kind: QUICK_FIX,
    diagnosticCodes: [diag.code],
    edits: [{ uri, range: { start: at, end: at }, newText: prefix + closer }],
  }];
}

// ---------------------------------------------------------------------------
// Quick fix: SP113 — Quote a passage name
// ---------------------------------------------------------------------------

type PassageEdit = (diag: SpindleDiagnostic, name: string) => ReturnType<PassageNameEditor['edit']>;

function passageAction(uri: string, diag: SpindleDiagnostic, name: string, title: string, editPassage: PassageEdit): CodeAction | undefined {
  const edit = editPassage(diag, name);
  if (!edit) return;
  return {
    title, kind: QUICK_FIX, diagnosticCodes: [diag.code],
    ...(edit === 'deferred' ? { deferred: true, edits: [] } : { edits: [{ uri, ...edit }] }),
  };
}

function fixUnquotedPassageName(uri: string, diag: SpindleDiagnostic, editPassage: PassageEdit): CodeAction[] {
  if (diag.data?.kind !== 'unquoted-passage-name') return [];
  const action = passageAction(uri, diag, diag.data.name, `Quote the passage name: ${JSON.stringify(diag.data.name)}`, editPassage);
  return action ? [action] : [];
}

// ---------------------------------------------------------------------------
// Quick fix: SP300 — Change a broken link to a close passage, or create the passage
// ---------------------------------------------------------------------------

function fixBrokenLink(uri: string, diag: SpindleDiagnostic, editPassage: PassageEdit,
  createPassage: (name: string) => CodeAction | undefined, workspace: WorkspaceModel,
): CodeAction[] {
  if (diag.data?.kind !== 'unknown-passage') return [];
  const { name, suggestions } = diag.data;
  if (workspace.hasPassageDestination(name)) return [];
  const actions: CodeAction[] = [];
  for (const suggestion of suggestions) {
    if (!workspace.hasPassageDestination(suggestion)) continue;
    const action = passageAction(uri, diag, suggestion, `Change to '${suggestion}'`, editPassage);
    if (action) actions.push(action);
  }
  const creation = createPassage(name);
  // Each action receives its own originating diagnostic below.
  if (creation) actions.push({ ...creation });
  return actions;
}

function passageCreation(uri: string, name: string, workspace: WorkspaceModel, append: (body: string) => TextEdit): CodeAction | undefined {
  const text = workspace.documents.getText(uri);
  const encoded = encodePassageName(name, workspace.usesTwee2(uri));
  if (text === undefined || workspace.hasPassageName(name) || encoded === undefined || !emptyPassageIsDestination(name)) return;
  const edit = append(`\n:: ${encoded}\n`);
  return {
    title: `Create passage '${name}'`, kind: QUICK_FIX,
    diagnosticCodes: [DiagnosticCode.BrokenPassageLink], edits: [{ uri, ...edit }],
  };
}

/** The compiler decides whether this proposed empty body is emitted as a destination. */
function emptyPassageIsDestination(name: string): boolean {
  const { StoryBuilder, passageOmission } = createCompilerRequire(import.meta.url)('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const passage = { name, text: '', tags: [] };
  const builder = new StoryBuilder();
  builder.add(passage, []);
  return passageOmission(builder.build(), passage, 'twine2') === undefined;
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

const APPLY_CODE_ACTION = 'spindle.applyCodeAction';

function supportsCodeActionLiterals(client?: ClientCapabilities): boolean {
  return client?.textDocument?.codeAction?.codeActionLiteralSupport !== undefined;
}

function codeActionEdit(action: CodeAction, documentVersion: PluginContext['documentVersion']): WorkspaceEdit {
  const byUri = new Map<string, TextEdit[]>();
  for (const { uri, range, newText } of action.edits) {
    const edits = byUri.get(uri);
    const edit = { range, newText };
    if (edits) edits.push(edit);
    else byUri.set(uri, [edit]);
  }
  return workspaceEdit(byUri, documentVersion, action.createFile);
}

function isSavedDiagnostic(value: unknown): value is SpindleDiagnostic {
  if (!value || typeof value !== 'object') return false;
  const diagnostic = value as SpindleDiagnostic;
  const position = (p: Position | undefined) => p && Number.isInteger(p.line) && p.line >= 0
    && Number.isInteger(p.character) && p.character >= 0;
  return typeof diagnostic.code === 'string' && !!position(diagnostic.range?.start) && !!position(diagnostic.range?.end);
}

export const codeActionsPlugin: SpindlePlugin = {
  id: 'code-actions',
  capabilities: client => ({
    codeActionProvider: supportsCodeActionLiterals(client) ? { codeActionKinds: [QUICK_FIX] } : true,
    ...(client.workspace?.applyEdit ? { executeCommandProvider: { commands: [APPLY_CODE_ACTION] } } : {}),
  }),
  initialize(ctx: PluginContext) {
    const isCurrentTarget = ctx.isCurrentEditTarget ?? (() => true);
    const isCurrentSource = (uri: string) => isCurrentTarget(uri) && ctx.isCurrentIndexedSource?.(uri, 'edit') !== false;
    const isCurrentActionTarget = (uri: string) => ctx.workspace.documents.has(uri) ? isCurrentSource(uri) : isCurrentTarget(uri);
    const literals = supportsCodeActionLiterals(ctx.clientCapabilities);
    const compute = (uri: string, diagnostics: SpindleDiagnostic[],
      options: Pick<CodeActionOptions, 'passageEditBudget' | 'allowMissingDiagnosticData' | 'storySourcesCurrent'>) =>
      computeCodeActions(uri, ctx.isCurrentMacroConfig?.(true) === false
        ? diagnostics.filter(diag => diag.code === DiagnosticCode.NoStoryVariables) : diagnostics, ctx.workspace, {
        workspaceRoot: ctx.projectRoot?.() ?? ctx.config.workspaceRoot,
        openDocument: ctx.openDocument,
        isSharedPassageSource: ctx.isSharedPassageSource,
        hasVariableDeclarationConflict: ctx.hasVariableDeclarationConflict,
        isCurrentIndexedSource: ctx.isCurrentIndexedSource,
        ...options,
      });
    const canApply = (action: CodeAction, canEdit: (uri: string) => boolean) =>
      (!action.createFile || ctx.canCreateFile) && action.edits.every(edit => canEdit(edit.uri));
    const checkStorySources = (uri: string, diagnostics: SpindleDiagnostic[]) => {
      const sharedDestinations = diagnostics.some(diag => diag.code === DiagnosticCode.BrokenPassageLink);
      const storyVariablesOwner = diagnostics.some(diag => diag.code === DiagnosticCode.NoStoryVariables);
      const variableDeclarations = diagnostics.some(diag => diag.code === DiagnosticCode.UndeclaredVariable
        || diag.code === DiagnosticCode.UndeclaredTransient);
      if (sharedDestinations || storyVariablesOwner || variableDeclarations) {
        return ctx.checkStorySources?.(uri, { sharedDestinations, storyVariablesOwner, variableDeclarations });
      }
    };

    ctx.connection.onExecuteCommand(async params => {
      if (params.command !== APPLY_CODE_ACTION || !ctx.canApplyEdit) return null;
      const [uri, diagnostic, title] = params.arguments ?? [];
      if (typeof uri !== 'string' || typeof title !== 'string' || !isSavedDiagnostic(diagnostic)) return null;
      const storySourcesCurrent = await checkStorySources(uri, [diagnostic]);
      if (storySourcesCurrent === null || !isCurrentSource(uri)) return null;
      const action = compute(uri, [diagnostic], { passageEditBudget: Infinity, storySourcesCurrent })
        .find(action => action.title === title);
      if (action && canApply(action, target => target === uri || isCurrentActionTarget(target))) {
        await ctx.connection.workspace.applyEdit(codeActionEdit(action, ctx.documentVersion));
      }
      return null;
    });
    ctx.connection.onCodeAction((params) => {
      const { only } = params.context;
      if (only && !only.some(kind => kind === QUICK_FIX || kind === '')) return [];
      const { uri } = params.textDocument;
      if ((!literals && !ctx.canApplyEdit) || !isCurrentTarget(uri)) return [];
      // Convert LSP diagnostics back to our Diagnostic type
      const originals = new Map<SpindleDiagnostic, typeof params.context.diagnostics[number]>();
      const diagnostics: SpindleDiagnostic[] = params.context.diagnostics
        .filter(d => d.source === 'spindle')
        .map(d => {
          const diagnostic: SpindleDiagnostic = {
            range: {
              start: { line: d.range.start.line, character: d.range.start.character },
              end: { line: d.range.end.line, character: d.range.end.character },
            },
            // LSP 3.18 lets a message be markup; our diagnostics are always plain text
            message: typeof d.message === 'string' ? d.message : d.message.value,
            severity: d.severity === 1 ? 'error' as const
              : d.severity === 2 ? 'warning' as const
              : d.severity === 3 ? 'info' as const
              : 'hint' as const,
            code: String(d.code ?? ''),
            source: d.source ?? 'spindle',
            data: d.data as SpindleDiagnostic['data'],
          };
          originals.set(diagnostic, d);
          return diagnostic;
        });

      const respond = (storySourcesCurrent?: StorySourceChecks | null) => {
        if (storySourcesCurrent === null) return null;
        if (!isCurrentSource(uri)) return [];
        // Clients without server-applied edits need complete direct edits.
        const actions = compute(uri, diagnostics, {
          passageEditBudget: ctx.canApplyEdit ? undefined : Infinity,
          allowMissingDiagnosticData: ctx.clientCapabilities?.textDocument?.publishDiagnostics?.dataSupport !== true,
          storySourcesCurrent,
        });
        const currentTargets = new Map([[uri, true]]);
        const canEdit = (uri: string) => {
          const current = currentTargets.get(uri) ?? isCurrentActionTarget(uri);
          currentTargets.set(uri, current);
          return current;
        };
        return actions.filter(action => canApply(action, canEdit)).map(action => {
          const { title, kind } = action;
          const command: Command = { title, command: APPLY_CODE_ACTION, arguments: [uri, action.diagnostics![0], title] };
          if (!literals) return command;
          // Refresh coordinates for closed files when the user accepts the fix.
          const diagnosticKind = action.diagnostics![0].data?.kind;
          const recheckTarget = ctx.canApplyEdit && action.edits.some(edit => edit.uri !== uri && (
            (diagnosticKind === 'undeclared-variable' && ctx.documentVersion?.(edit.uri) == null)
            || (diagnosticKind === 'unknown-macro' && !action.createFile && !ctx.openDocument?.(edit.uri))
          ));
          return {
            title, kind,
            diagnostics: [originals.get(action.requestedDiagnostic ?? action.diagnostics![0])!],
            ...(action.deferred || recheckTarget ? { command } : { edit: codeActionEdit(action, ctx.documentVersion) }),
          };
        });
      };
      const check = checkStorySources(uri, diagnostics);
      return check ? check.then(respond) : respond();
    });
  },
};
