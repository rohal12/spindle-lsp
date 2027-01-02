import { fileURLToPath } from 'node:url';
import {
  builtinMacros,
  effectiveWidgetDefinitions,
  isSpecialPassage,
  lexJs,
  macroArgumentSpans,
  pairMarkup,
  parseCode,
  pieceOffset,
  splitArgs,
  validateStoryMarkup,
  validateVariableReferences,
  widgetInvocation,
  type FieldSchema,
  type MacroToken,
  type MarkupDiagnostic,
  type MarkupDiagnosticCode,
  type PairedNode,
  type ToolingMacro,
  type VariableDiagnostic,
  type VariableDiagnosticCode,
  type WidgetDefinition,
} from '@rohal12/spindle/tooling';
import { createRequire as createCompilerRequire } from 'node:module';
import type { Passage, Range } from '../core/types.js';
import { splitLines } from '../core/text.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import { DiagnosticCode, getSeverity } from '../core/diagnostic-codes.js';
import type { DiagnosticCodeValue, DiagnosticData, SpindleDiagnostic } from '../core/diagnostic-codes.js';
import type { DocumentMarkup, PassageMarkup } from '../core/markup/passage-markup.js';
import { macroTokens, markupTokens } from '../core/markup/tokens.js';
import { sourceView, viewIndex } from '../core/markup/source-view.js';
import { widgetSources } from '../core/markup/widgets.js';
import { lexArguments } from '../core/parsing/argument-lexer.js';
import { findLinkRuntimeMismatches, findLiteralLinkInterpolations } from '../core/parsing/link-parser.js';
import { isRuntimePassage, isScriptOrStylesheetPassage, parseCompilerTwee } from '../core/parsing/passage-parser.js';
import { missingStoryVariablesOwner } from '../core/workspace/story-variables-owner.js';
import { unsupportedVersionMessage, type SpindleTarget } from '../core/workspace/spindle-version.js';
import type { ImportedPassage } from '../core/workspace/story-sources.js';
import { ClosingTagEdits } from './closing-tags.js';

type CodedDiagnostic = SpindleDiagnostic & { code: DiagnosticCodeValue };

// ---------------------------------------------------------------------------
// Core diagnostic function (no LSP dependency)
// ---------------------------------------------------------------------------

/**
 * Compute all diagnostics for a single document within the workspace context.
 *
 * Spindle's own checks come from its tooling API, which applies the rules
 * the runtime applies when the story starts:
 *  - `validateStoryMarkup`: malformed markup (SP101, SP102, SP104, SP105),
 *    markup nested past Spindle's limit (SP116), unknown macros (SP100),
 *    unquoted passage names (SP113), syntax errors in code (SP106), argument
 *    errors (SP109), misplaced branches (SP107), passages that do not exist
 *    (SP300) and navigation to special passages (SP306)
 *  - `validateVariableReferences`: undeclared variables and transients, fields
 *    of primitives, reserved names (SP200, SP201, SP203, SP208)
 *  - `parseDeclarations`, through the variable tracker: declarations Spindle
 *    rejects (SP207)
 *
 * The language server adds what Spindle does not check:
 *  - macros outside the parents they need and children constraints (SP107,
 *    SP114, SP115)
 *  - arguments, against a parameter schema a project configures for a macro
 *    Spindle declares nothing for (SP108-SP111)
 *  - the Spindle version (SP001), compiler Twee syntax errors (SP002),
 *    invalid StoryData (SP003), missing or omitted entries (SP004),
 *    and a missing StoryVariables (SP202)
 *  - temporaries assigned in a loop (SP205) and array members (SP206)
 *  - widgets: argument counts, includes of widget passages, unused ones
 *    (SP301, SP302, SP303)
 *  - links the runtime reads differently (SP304, SP305)
 *  - line length (SP500)
 */
export interface DiagnosticOptions {
  maxLineLength?: number;
  /** Where to publish project diagnostics that have no editable source location. */
  projectDiagnosticOwner?: string;
  selectedDocuments?: ReadonlyMap<string, string>;
}

export function prepareBatchDiagnostics(workspace: WorkspaceModel, selected: ReadonlyMap<string, string>): DiagnosticOptions {
  const errors = workspace.macros.configuredSchemaErrors();
  if (errors.length) throw new Error(errors.join('\n'));
  return {
    selectedDocuments: selected,
    projectDiagnosticOwner: workspace.passages.getDocumentUris().find(uri => selected.has(uri))
      ?? [...selected.keys()].find(uri => !workspace.isMacroSource(uri)),
  };
}

export function computeDiagnostics(uri: string, workspace: WorkspaceModel, options?: DiagnosticOptions): SpindleDiagnostic[] {
  // Don't emit any diagnostics until the full workspace scan is done.
  // Before that, passage/variable/widget indices are incomplete and
  // would produce false positives for cross-file references.
  if (!workspace.initialized) return [];
  return workspace.withDocumentScope(uri, model => computeDocumentDiagnostics(uri, model, options));
}

function computeDocumentDiagnostics(uri: string, workspace: WorkspaceModel, options?: DiagnosticOptions): SpindleDiagnostic[] {
  // Spindle's rules do not apply to another story format's syntax
  // (SugarCube's <</if>> is not a stray closing tag).
  if (!workspace.isSpindleProject() || workspace.isMacroSource(uri)) return [];

  const doc = workspace.markup.get(uri);
  if (!doc) return [];

  const diagnostics = workspace.isCompilerHtmlSource(uri) ? [] : [...tweeDiagnostics(doc, workspace.usesTwee2(uri))];
  // A failure in one check still lets the others report. Append outside the
  // guard, without passing an unbounded batch as function arguments.
  const attempt = (check: () => SpindleDiagnostic[]) => {
    let batch: SpindleDiagnostic[];
    try {
      batch = check();
    } catch {
      return;
    }
    for (const diagnostic of batch) diagnostics.push(diagnostic);
  };

  const story = storyReport(workspace);
  const projectOwner = options?.projectDiagnosticOwner;
  const selected = options?.selectedDocuments;
  const owner = projectOwner ?? story.diagnosticOwner;
  attempt(() => declarationDiagnostics(doc, workspace, owner, selected));
  if (uri === owner) {
    const anchor = documentAnchor(doc);
    for (const imported of story.importedMarkup) {
      diagnostics.push(makeDiag(anchor, imported.code, imported.message));
    }
    if (projectOwner || doc.passages.length || workspace.isCompilerHtmlSource(uri)) {
      attempt(() => versionDiagnostics(doc, workspace));
      attempt(() => storyVariablesDiagnostics(doc, story, workspace));
    }
  }
  const entry = story.metadata.entry;
  if (entry && (!entry.batchOnly || selected)) {
    const authored = entry.location?.uri === uri ? entry.location : undefined;
    const fallbackOwner = entry.location && (!selected || selected.has(entry.location.uri))
      ? undefined : projectOwner ?? story.metadata.entryFallbackOwner;
    if (authored || uri === fallbackOwner) {
      const range = authored?.range ?? doc.passages[0]?.passage.nameRange ?? documentAnchor(doc);
      const source = authored ? undefined : entry.location?.uri ?? entry.importedUri;
      const context = source ? `In ${fileURLToPath(source)}: ` : '';
      for (const message of entry.messages) {
        diagnostics.push(makeDiag(range, DiagnosticCode.MissingEntryPassage, context + message));
      }
    }
  }
  for (const diagnostic of story.metadata.located.get(doc) ?? []) diagnostics.push(diagnostic);
  if (uri === projectOwner && selected) {
    const range = documentAnchor(doc);
    for (const [source, errors] of story.metadata.located) {
      if (selected.has(source.uri) || errors.length === 0) continue;
      const context = `In ${fileURLToPath(source.uri)}: `;
      for (const error of errors) diagnostics.push(makeDiag(range, DiagnosticCode.InvalidStoryData, context + error.message));
    }
  }
  if (doc.passages.length === 0) return diagnostics;

  const { effective } = story;
  const parentReports: ParentReports = new Map();
  for (const passage of doc.passages) {
    if (!effective.has(passage.passage)) continue;
    attempt(() => markupDiagnostics(passage, story, workspace));
    attempt(() => variableDiagnostics(passage, story));
    attempt(() => structureDiagnostics(passage, story, workspace, parentReports));
    attempt(() => argumentDiagnostics(passage, workspace, story));
    attempt(() => widgetDiagnostics(passage, story, workspace));
    attempt(() => linkDiagnostics(passage));
  }
  attempt(() => arrayMemberDiagnostics(uri, workspace));
  attempt(() => unusedWidgetDiagnostics(doc, story, workspace));
  if (options?.maxLineLength) {
    const maxLength = options.maxLineLength;
    attempt(() => lineLengthDiagnostics(doc, maxLength));
  }

  return diagnostics.sort((a, b) =>
    a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
}

const tweeReports = new WeakMap<DocumentMarkup, SpindleDiagnostic[]>();

/** Keep tolerant editor indexing, but do not lose compiler-fatal source errors. */
function tweeDiagnostics(doc: DocumentMarkup, twee2Compat: boolean): SpindleDiagnostic[] {
  const kept = tweeReports.get(doc);
  if (kept) return kept;
  const lines = splitLines(doc.text);
  const indexed = new Set(doc.passages.map(p => p.passage.headerEnd.start.line));
  // The tolerant index does not validate optional-block syntax. Let the
  // compiler check every header with delimiters, even when it was indexed;
  // only plain indexed headers can keep the compiler lazy.
  if (!twee2Compat && !lines.some((line, i) => /^\uFEFF*::/.test(line) && (!indexed.has(i) || /[[\]{}]/.test(line)))) {
    tweeReports.set(doc, []);
    return [];
  }
  const diagnostics = parseCompilerTwee(doc.text, twee2Compat).diagnostics.filter(d => d.level === 'error').map(d => {
    const line = Math.min(Math.max((d.line ?? 1) - 1, 0), lines.length - 1);
    return makeDiag({ start: { line, character: 0 }, end: { line, character: lines[line].length } },
      DiagnosticCode.TweeSyntaxError, d.message);
  });
  tweeReports.set(doc, diagnostics);
  return diagnostics;
}

// ---------------------------------------------------------------------------
// The story as the tooling API checks it
// ---------------------------------------------------------------------------

/** A widget the story defines, and the passage that defines it. */
interface DefinedWidget {
  definition: WidgetDefinition;
  passage: PassageMarkup;
}

/**
 * What the checks of the whole story share: they depend on every document, so
 * they are computed once for each version of the workspace's markup (the
 * markup index reads a document again only when it or the project's macros
 * and widgets changed) and kept.
 */
interface StoryReport {
  readonly effective: ReadonlySet<Passage>;
  readonly destinations: ReadonlyMap<string, Passage>;
  readonly getPassageNames: () => ReadonlySet<string>;
  readonly diagnosticOwner: string | undefined;
  /** Compiler errors on every source StoryData, plus effective entry errors. */
  readonly metadata: ReturnType<typeof storyDataDiagnostics>;
  /** Compiler-effective runtime passages, in their original story slots. */
  readonly passages: readonly PassageMarkup[];
  /** The macros the story may use, with the variable an input macro binds. */
  readonly macros: readonly ToolingMacro[];
  /** Sub-macros whose parent checks belong to tooling, shared across calls. */
  readonly toolingChildren: ReadonlySet<string>;
  /** `validateStoryMarkup`'s diagnostics, by the passage they are in. */
  readonly markup: ReadonlyMap<PassageMarkup, MarkupDiagnostic[]>;
  readonly importedMarkup: readonly { code: DiagnosticCodeValue; message: string }[];
  /** The effective closed widgets, selected in runtime phase order by tooling. */
  readonly widgets: ReadonlyMap<string, DefinedWidget>;
  readonly widgetList: readonly DefinedWidget[];
  readonly widgetNamesByPassage: ReadonlyMap<Passage, readonly string[]>;
  /** What StoryVariables declares; undefined while the story has no such passage. */
  readonly variables: ReadonlyMap<string, FieldSchema | undefined> | undefined;
  /** What StoryTransients declares; undefined while the story has no such passage. */
  readonly transients: ReadonlyMap<string, FieldSchema | undefined> | undefined;
  /** `validateVariableReferences`, by passage, read when the passage is checked. */
  readonly variableDiagnostics: Map<PassageMarkup, VariableDiagnostic[]>;
}

const reports = new WeakMap<WorkspaceModel, { generation: number; report: StoryReport }>();

/** The passages the compiler turns into story attributes: the runtime never has them. */
const COMPILER_PASSAGES = new Set(['StoryTitle', 'StoryData']);

function storyReport(workspace: WorkspaceModel): StoryReport {
  const generation = workspace.markup.generation;
  const kept = reports.get(workspace);
  if (kept?.generation === generation) return kept.report;
  const documents: DocumentMarkup[] = [];
  for (const uri of workspace.passages.getDocumentUris()) {
    if (workspace.isDraft(uri) || workspace.isMacroSource(uri)) continue;
    const doc = workspace.markup.get(uri);
    if (doc) documents.push(doc);
  }
  const report = buildReport(documents, workspace);
  reports.set(workspace, { generation, report });
  return report;
}

function buildReport(documents: readonly DocumentMarkup[], workspace: WorkspaceModel): StoryReport {
  const markups = new Map<Passage, PassageMarkup>();
  for (const doc of documents) {
    for (const passage of doc.passages) {
      markups.set(passage.passage, passage);
    }
  }
  const effective = new Set(workspace.getEffectiveAuthoredPassages());
  const namedDestinations = workspace.getPassageDestinations();
  let passageNames: ReadonlySet<string> | undefined;
  const imported = new Map([...workspace.effectiveImportedMarkup()].map(({ passage, markup }) => [markup, passage]));
  const storyMarkup = workspace.getEffectiveStoryMarkup(markups);
  const validationPassages = storyMarkup.filter(({ passage }) => isRuntimePassage(passage));
  const destinations = new Map(validationPassages.map(({ passage }) => [passage.name, passage]));
  const getPassageNames = () => passageNames ??= new Set(namedDestinations.map(passage => passage.name));
  const toolingMacros = (documents[0] ?? storyMarkup[0]?.doc)?.context.macros ?? workspace.macros.toolingMacros();
  const macros = toolingMacros.map((macro) => {
    const storeVar = workspace.getEffectiveMacro(macro.name)?.storeVar;
    return storeVar ? { ...macro, storeVar } : macro;
  });
  const variables = declarationsOf(workspace, 'StoryVariables');
  const transients = declarationsOf(workspace, 'StoryTransients');

  // validateStoryMarkup hands back the `data-source-file` it was given: the index of the passage
  const markup = new Map<PassageMarkup, MarkupDiagnostic[]>();
  const importedMarkup: { code: DiagnosticCodeValue; message: string }[] = [];
  const reportImport = (html: ImportedPassage, code: DiagnosticCodeValue, message: string) => {
    importedMarkup.push({ code, message: `${html.name} in ${fileURLToPath(html.sourceUri)}: ${message}` });
  };
  // Configured positional annotations feed navigation; argumentDiagnostics
  // already checks their schema. Keep the runtime signature here so the
  // inferred roles do not add a second missing-destination warning.
  const validationMacros = toolingMacros.map(macro => workspace.macros.hasConfiguredParameters(macro.name) && !workspace.widgets.getEffectiveWidget(macro.name)
    ? { ...macro, widget: undefined } : macro);
  const found = validateStoryMarkup(
    [...validationPassages.map((passage, index) => ({
      name: passage.passage.name,
      content: passage.content,
      tags: passage.passage.tags,
      metadata: { 'data-source-file': String(index) },
    })), ...namedDestinations.filter(passage => !('uri' in passage) && !('sourceUri' in passage))
      .map(({ name, tags }) => ({ name, tags, content: '' }))],
    validationMacros,
    // Every malformed tag and pairing error, and the checks of the markup around them
    { tolerant: true },
  );
  for (const diagnostic of found) {
    const passage = validationPassages[Number(diagnostic.file)];
    if (!passage) continue;
    const html = imported.get(passage);
    if (html) reportImport(html, markupCode(passage, diagnostic, workspace), diagnostic.message);
    const list = markup.get(passage);
    if (list) list.push(diagnostic);
    else markup.set(passage, [diagnostic]);
  }
  const sources = widgetSources(storyMarkup, macros);
  const widgetList = [...sources].map(([definition, passage]) => ({ definition, passage }));
  const widgetNamesByPassage = new Map<Passage, string[]>();
  for (const { definition, passage } of widgetList) {
    const names = widgetNamesByPassage.get(passage.passage);
    if (names) names.push(definition.name);
    else widgetNamesByPassage.set(passage.passage, [definition.name]);
  }
  const widgets = new Map(effectiveWidgetDefinitions([...sources.keys()]).map(definition => [
    definition.name.toLowerCase(), { definition, passage: sources.get(definition)! },
  ]));
  const report: StoryReport = {
    effective,
    destinations,
    getPassageNames,
    diagnosticOwner: missingStoryVariablesOwner(workspace)
      ?? workspace.documents.getUris().find(uri => !workspace.isDraft(uri) && !workspace.isMacroSource(uri)),
    metadata: storyDataDiagnostics(documents, workspace),
    passages: validationPassages,
    macros,
    toolingChildren: new Set(workspace.macros.getAllMacros()
      .filter(macro => macro.source === 'user')
      .flatMap(macro => macro.subMacros.map(name => name.toLowerCase()))),
    markup,
    importedMarkup,
    widgets,
    widgetList,
    widgetNamesByPassage,
    variables,
    transients,
    variableDiagnostics: new Map(),
  };
  const parentReports: ParentReports = new Map();
  for (const [passage, html] of imported) {
    for (const diagnostic of checkVariableReferences(passage, report)) {
      reportImport(html, VARIABLE_CODES[diagnostic.code], diagnostic.message);
    }
    if (!isRuntimePassage(passage.passage)) continue;
    const diagnostics = structureDiagnostics(passage, report, workspace, parentReports)
      .concat(argumentDiagnostics(passage, workspace, report), widgetDiagnostics(passage, report, workspace),
        linkDiagnostics(passage));
    for (const diagnostic of diagnostics) {
      reportImport(html, diagnostic.code, diagnostic.message);
    }
  }
  return report;
}

interface EntryReport {
  location?: { uri: string; range: Range };
  importedUri?: string;
  messages: string[];
  batchOnly: boolean;
}

/** Keep compiler-owned decoding and effective metadata semantics, including replacements. */
function storyDataDiagnostics(documents: readonly DocumentMarkup[], workspace: WorkspaceModel) {
  const located = new Map<DocumentMarkup, SpindleDiagnostic[]>();
  const report = {
    located, entryFallbackOwner: documents[0]?.uri, entry: undefined as EntryReport | undefined,
  };
  const data = workspace.getEffectiveAuthoredPassage('StoryData');
  const implicit = workspace.getEffectiveAuthoredPassage('Start') ?? workspace.getEffectiveImportedPassage('Start');
  const imported = workspace.getEffectiveImportedPassage('StoryData');
  // Keep the compiler lazy for partial stories without metadata or an omitted
  // entry. The existing runtime-role index proves an ordinary Start usable.
  const configured = workspace.compilerStart;
  const declared = workspace.storyFormat !== undefined;
  if (!configured && !data && !imported && (implicit ? isRuntimePassage(implicit) : !declared)) return report;
  const { StoryBuilder, startPassageDiagnostics } = createCompilerRequire(import.meta.url)('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const builder = new StoryBuilder();
  const sources = new Map(documents.flatMap(doc => doc.passages.map(passage => [passage.passage, passage] as const)));
  // The compiler normalizes passage bodies before decoding special passages.
  // Match by header line so repeated declarations keep their source identity.
  const parsed = new Map(documents.map(doc => [doc, new Map(
    parseCompilerTwee(doc.text, workspace.usesTwee2(doc.uri), workspace.compilerTrim(doc.uri))
      .passages.map(passage => [passage.source?.line, passage]),
  )]));
  // Decoding errors survive replacement: the compiler reads each source,
  // then keeps the last declaration's metadata in its original story slot.
  for (const source of workspace.passages.getAllPassages()) {
    if (source.name === 'StoryData' && !workspace.includesStoryData(source.uri)) continue;
    const passage = sources.get(source);
    if (!passage) continue;
    const input = parsed.get(passage.doc)?.get(source.headerEnd.start.line + 1);
    if (!input) continue;
    const diagnostics: import('@rohal12/twee-ts').Diagnostic[] = [];
    builder.add(input, diagnostics);
    if (source.name === 'StoryData') {
      const list = located.get(passage.doc) ?? [];
      for (const diagnostic of diagnostics) {
        if (diagnostic.level === 'error') list.push(
          makeDiag(passage.range(0, passage.content.trimEnd().length), DiagnosticCode.InvalidStoryData, diagnostic.message));
      }
      located.set(passage.doc, list);
    }
  }
  if (imported) builder.add({ name: 'StoryData', tags: [], text: imported.text }, []);
  for (const passage of workspace.compilerMedia) {
    if (!builder.has(passage.name)) builder.add({ ...passage, text: '' }, []);
  }
  const story = builder.build();
  const start = configured ?? (story.twine2.start || 'Start');
  const entry = workspace.getEffectiveAuthoredPassage(start);
  const importedEntry = workspace.getEffectiveImportedPassage(start);
  // Check an absent implicit Start only for a declared story in batch mode.
  const batchOnly = !configured && !story.twine2.start && !implicit;
  if (batchOnly && !declared) return report;
  const owner = !configured && (story.twine2.start || batchOnly) ? data ?? entry : entry;
  const markup = owner && sources.get(owner);
  if (markup || configured || importedEntry || (imported && story.twine2.start) || batchOnly) {
    let compiled = story;
    if (importedEntry) {
      builder.add(importedEntry, []);
      compiled = builder.build();
    } else if (entry && workspace.tagAliases) {
      compiled = { ...story, passages: story.passages.map(p => p.name === entry.name ? { ...p, tags: entry.tags ?? [] } : p) };
    }
    const messages = startPassageDiagnostics(compiled, start).map(d => d.message);
    if (!messages.length && isSpecialPassage(start)) {
      messages.push(`Special passage "${start}" cannot be the story start.`);
    }
    if (messages.length) {
      report.entry = {
        location: markup && { uri: markup.doc.uri, range: markup.passage.nameRange },
        importedUri: (importedEntry ?? imported)?.sourceUri,
        messages,
        batchOnly,
      };
    }
  }
  return report;
}

/** The names the passage `name` declares with the shape of their default, or undefined if the story has no such passage. */
function declarationsOf(workspace: WorkspaceModel, name: 'StoryVariables' | 'StoryTransients'): Map<string, FieldSchema | undefined> | undefined {
  const markup = workspace.getVariableDefaults(name);
  if (!markup) return undefined;
  return new Map(markup.declarations.declarations.map((declaration) => [declaration.name, declaration.schema]));
}

// ---------------------------------------------------------------------------
// Markup: validateStoryMarkup
// ---------------------------------------------------------------------------

/** The code each kind of markup diagnostic has (macros and elements are told apart below). */
const MARKUP_CODES: Record<MarkupDiagnosticCode, DiagnosticCodeValue> = {
  'unknown-macro': DiagnosticCode.UndefinedMacro,
  'unclosed-block': DiagnosticCode.MalformedContainer,
  'mismatched-closer': DiagnosticCode.MalformedContainer,
  'stray-closer': DiagnosticCode.MalformedContainer,
  'misplaced-branch': DiagnosticCode.InvalidChildren,
  'nesting-limit': DiagnosticCode.NestingLimitExceeded,
  'invalid-closer': DiagnosticCode.IllegalClosingTag,
  'closer-with-selectors': DiagnosticCode.IllegalClosingTag,
  'closer-with-arguments': DiagnosticCode.IllegalClosingTag,
  'unclosed-tag': DiagnosticCode.MalformedElement,
  'unexpected-character': DiagnosticCode.MalformedElement,
  'unclosed-attribute': DiagnosticCode.MalformedElement,
  'unclosed-link': DiagnosticCode.UnclosedMarkup,
  'unclosed-expression': DiagnosticCode.UnclosedMarkup,
  'unclosed-macro': DiagnosticCode.UnclosedMarkup,
  syntax: DiagnosticCode.UnclosedMarkup,
  'argument-error': DiagnosticCode.ParameterTypeError,
  'code-syntax': DiagnosticCode.CodeSyntaxError,
  'unknown-passage': DiagnosticCode.BrokenPassageLink,
  'special-passage': DiagnosticCode.SpecialPassageNavigation,
  'unquoted-passage-name': DiagnosticCode.UnquotedPassageName,
};

const closingTagEdits = new WeakMap<DocumentMarkup, ClosingTagEdits>();

function markupCode(passage: PassageMarkup, found: MarkupDiagnostic, workspace: WorkspaceModel): DiagnosticCodeValue {
  if (found.code === 'unclosed-block' || found.code === 'mismatched-closer' || found.code === 'stray-closer') {
    if (passage.content[found.start] === '<') return DiagnosticCode.MalformedElement;
    if (found.code === 'stray-closer' && !workspace.isContainer(text(found.data?.name))) return DiagnosticCode.IllegalClosingTag;
  }
  return MARKUP_CODES[found.code];
}

function markupDiagnostics(passage: PassageMarkup, story: StoryReport, workspace: WorkspaceModel): SpindleDiagnostic[] {
  const found = story.markup.get(passage) ?? [];
  const tokens = new Map<number, MacroToken>();
  // Tooling offsets also identify macros in labels and attribute values.
  // Read their tokens once, rather than rescanning for every diagnostic.
  if (found.some(diagnostic => diagnostic.code === 'unknown-macro')) {
    for (const token of macroTokens(passage)) tokens.set(token.start, token);
  }
  let closers = closingTagEdits.get(passage.doc);
  if (!closers) {
    closers = new ClosingTagEdits();
    closingTagEdits.set(passage.doc, closers);
  }
  return found.map(diagnostic => fromMarkup(passage, diagnostic, workspace, tokens, closers));
}

function fromMarkup(passage: PassageMarkup, found: MarkupDiagnostic, workspace: WorkspaceModel, tokens: ReadonlyMap<number, MacroToken>, closers: ClosingTagEdits): SpindleDiagnostic {
  const range = passage.range(...visibleSpan(passage.content, found.start, found.end));
  const name = text(found.data?.name);
  const code = markupCode(passage, found, workspace);
  let data: DiagnosticData | undefined;

  switch (found.code) {
    case 'unknown-macro': {
      const token = tokens.get(found.start);
      data = {
        kind: 'unknown-macro',
        name,
        suggestions: list(found.data?.suggestions),
        nameRange: token ? passage.range(token.nameStart, token.nameEnd) : range,
      };
      break;
    }
    case 'unknown-passage':
      data = { kind: 'unknown-passage', name, macro: text(found.data?.macro), suggestions: list(found.data?.suggestions) };
      break;
    case 'unquoted-passage-name':
      data = { kind: 'unquoted-passage-name', name, macro: text(found.data?.macro) };
      break;
    case 'unclosed-block':
    case 'mismatched-closer':
    case 'stray-closer': {
      // `{if}` and `</div>` read alike to the pairing; the tag at the diagnostic tells them apart
      const element = passage.content[found.start] === '<';
      if (found.code === 'unclosed-block') {
        const closer = element ? `</${name}>` : `{/${name}}`;
        data = closers.insertion(passage, found, closer);
      }
      break;
    }
  }

  return makeDiag(range, code, found.message, data);
}

/**
 * The text a diagnostic underlines. One at the end of the code (`{set $x = }`,
 * "Unexpected end of code") names no text: it underlines the character before
 * it, else the one it stops at.
 */
function visibleSpan(content: string, start: number, end: number): [number, number] {
  if (end > start) return [start, end];
  const visible = (ch: string | undefined) => ch !== undefined && !/\s/.test(ch);
  if (visible(content[start - 1])) return [start - 1, start];
  if (visible(content[start])) return [start, start + 1];
  return [start, end];
}

const text = (value: string | readonly string[] | undefined): string => (typeof value === 'string' ? value : '');
const list = (value: string | readonly string[] | undefined): string[] => (typeof value === 'string' ? [value] : [...(value ?? [])]);

// ---------------------------------------------------------------------------
// Variables: validateVariableReferences (SP200, SP201, SP203, SP208)
// ---------------------------------------------------------------------------

const VARIABLE_CODES: Record<VariableDiagnosticCode, DiagnosticCodeValue> = {
  'undeclared-variable': DiagnosticCode.UndeclaredVariable,
  'undeclared-transient': DiagnosticCode.UndeclaredTransient,
  'primitive-field': DiagnosticCode.PrimitiveFieldAccess,
  'reserved-name': DiagnosticCode.ReservedVariableName,
};

function checkVariableReferences(passage: PassageMarkup, { variables, transients, macros }: Pick<StoryReport, 'variables' | 'transients' | 'macros'>): VariableDiagnostic[] {
  // Without a StoryVariables passage the story does not start (SP202); every `$name` would be undeclared
  if (!passage.isMarkup || COMPILER_PASSAGES.has(passage.passage.name) || (!variables && !transients)) return [];

  return validateVariableReferences(
    [{ name: passage.passage.name, content: passage.content, tags: passage.passage.tags }],
    { variables: variables ?? new Map(), transients },
    macros,
  ).filter(diagnostic => variables || (diagnostic.code !== 'undeclared-variable' && diagnostic.code !== 'primitive-field'));
}

function variableDiagnostics(passage: PassageMarkup, story: StoryReport): SpindleDiagnostic[] {
  let found = story.variableDiagnostics.get(passage);
  if (!found) {
    found = checkVariableReferences(passage, story);
    story.variableDiagnostics.set(passage, found);
  }

  return found.map((diagnostic) => {
    const sigil = diagnostic.code === 'undeclared-transient' ? '%' : '$';
    const data: DiagnosticData | undefined = diagnostic.code === 'undeclared-variable' || diagnostic.code === 'undeclared-transient'
      ? { kind: 'undeclared-variable', name: diagnostic.name, sigil }
      : undefined;
    return makeDiag(passage.range(diagnostic.start, diagnostic.end), VARIABLE_CODES[diagnostic.code], diagnostic.message, data);
  });
}

// ---------------------------------------------------------------------------
// StoryVariables declarations (SP202, SP207) and array members (SP206)
// ---------------------------------------------------------------------------

function storyVariablesDiagnostics(doc: DocumentMarkup, story: StoryReport, workspace: WorkspaceModel): SpindleDiagnostic[] {
  const diagnostics: SpindleDiagnostic[] = [];

  // SP202: Spindle refuses to start without a StoryVariables passage, whether
  // or not any variable is used. Reported once, on missingStoryVariablesOwner.
  // A project that does not declare its story format is still being edited,
  // so there it requires a variable usage and stays informational; a declared
  // Spindle story gets an error, since it cannot start.
  if (!workspace.variables.hasStoryVariables()) {
    const declared = workspace.storyFormat !== undefined;
    if (declared || storyUsesVariables(story)) {
      const diagnostic = makeDiag(
        doc.passages[0]?.passage.range ?? documentAnchor(doc),
        DiagnosticCode.NoStoryVariables,
        'No StoryVariables passage found. Declare all story variables with default values in a StoryVariables passage.',
      );
      if (declared) diagnostic.severity = 'error';
      diagnostics.push(diagnostic);
    }
  }
  return diagnostics;
}

function documentAnchor(doc: DocumentMarkup): Range {
  const origin = { line: 0, character: 0 };
  return doc.passages[0]?.passage.headerEnd ?? { start: origin, end: origin };
}

function declarationDiagnostics(
  doc: DocumentMarkup, workspace: WorkspaceModel, owner: string | undefined, selected?: ReadonlyMap<string, string>,
): SpindleDiagnostic[] {
  const diagnostics: SpindleDiagnostic[] = [];
  // Anchor errors without a selected source on the reporting owner.
  const anchor = documentAnchor(doc);
  for (const name of ['StoryVariables', 'StoryTransients'] as const) {
    const authored = workspace.getVariableDeclarationPassage(name);
    const local = authored?.uri === doc.uri;
    const fallback = doc.uri === owner && (authored
      ? selected && !selected.has(authored.uri) && authored.uri
      : workspace.getEffectiveImportedPassage(name)?.sourceUri);
    if (!local && !fallback) continue;
    const errors = name === 'StoryVariables' ? workspace.variables.getInvalidDeclarations()
      : workspace.variables.getInvalidTransientDeclarations();
    for (const error of errors) {
      const location = !local && fallback ? `${name} in ${fileURLToPath(fallback)}: ` : '';
      const range = local ? error.range : anchor;
      diagnostics.push(makeDiag(range, DiagnosticCode.InvalidDeclaration, `${location}${error.message} ${WILL_NOT_START}`));
    }
  }
  return diagnostics;
}

const WILL_NOT_START = 'Spindle will not start the story.';

/** Whether any ordinary passage of the story references a `$variable`. */
function storyUsesVariables(story: StoryReport): boolean {
  const excluded = new Set(['StoryVariables', 'StoryInit', 'StoryData', 'StoryScript', 'StoryInterface']);
  return story.passages.some((passage) =>
    passage.isMarkup && !excluded.has(passage.passage.name) &&
    validateVariableReferences(
      [{ name: passage.passage.name, content: passage.content }],
      { variables: new Map() },
      story.macros,
    ).some((diagnostic) => diagnostic.code === 'undeclared-variable'));
}

/**
 * SP206: `$var.name` where `$var` defaults to an array literal in StoryVariables
 * (or `%var.name` in StoryTransients) and `name` is not an array property.
 * Spindle evaluates `$var.name` as plain JavaScript property access, so the
 * result is always `undefined`.
 */
function arrayMemberDiagnostics(uri: string, workspace: WorkspaceModel): SpindleDiagnostic[] {
  return workspace.variables.getArrayMemberAccesses(uri).map((access) => {
    const passage = access.sigil === '%' ? 'StoryTransients' : 'StoryVariables';
    const ref = `${access.sigil}${access.name}`;
    return makeDiag(
      access.range,
      DiagnosticCode.ArrayMemberAccess,
      `'${ref}' is declared as an array in ${passage}, and arrays have no '${access.member}' property: ` +
        `'${ref}.${access.member}' is always undefined. ` +
        `If you meant to test membership, use ${ref}.includes("${access.member}").`,
    );
  });
}

// ---------------------------------------------------------------------------
// Target Spindle version (SP001)
// ---------------------------------------------------------------------------

/**
 * SP001: the detected Spindle is older than the oldest one supported. Reported
 * once per workspace, on the first story document in sorted URI order
 * (missingStoryVariablesOwner). An undetectable version
 * raises nothing.
 */
function versionDiagnostics(doc: DocumentMarkup, workspace: WorkspaceModel): SpindleDiagnostic[] {
  const target: SpindleTarget = workspace.target;
  if (target.supported) return [];
  const first = doc.passages[0]?.passage;
  const range = first ? { start: first.range.start, end: first.headerEnd.end } : documentAnchor(doc);
  return [makeDiag(range, DiagnosticCode.UnsupportedSpindleVersion, unsupportedVersionMessage(target))];
}

// ---------------------------------------------------------------------------
// The tree of a passage: parents and children (SP107, SP114, SP115) and loops (SP205)
// ---------------------------------------------------------------------------

/** Implicit built-in branches; custom branches come from the tooling macro metadata. */
const BRANCH_MACROS = new Set(['elseif', 'else', 'case', 'default', 'next']);

/**
 * Macros that only work as direct children of their parent: {listbox} and
 * {cycle} read their {option}s from their direct children only, so a nested
 * {option} is silently dropped. Other children, such as {stop}, reach their
 * parent through React context and may sit anywhere inside it.
 */
const DIRECT_CHILD_MACROS = new Set(['option']);

/** Containers whose body runs when the user clicks, not when the loop renders. */
const DEFERRED_CONTAINERS = new Set(['link', 'button']);

/** The macro or element a node of the tree is inside. */
interface Ancestor {
  node: PairedNode;
  /** Lower-case macro name or tag name. */
  name: string;
  element: boolean;
}

/** Prepared once per parent array during a diagnostic pass, across passages. */
type ParentReports = Map<readonly string[], { allowed: Set<string>; summary: string }>;

/** Keep configured identities intact for matching, but bound repeated messages. */
function diagnosticName(name: string): string {
  return name.length > 64 ? name.slice(0, 64) + '…' : name;
}

function structureDiagnostics(passage: PassageMarkup, story: StoryReport, workspace: WorkspaceModel, parentReports: ParentReports): CodedDiagnostic[] {
  const diagnostics: CodedDiagnostic[] = [];
  if (!passage.isMarkup) return diagnostics;
  const invocations = new Set(passage.invocations.map(token => token.start));

  const visit = (nodes: readonly PairedNode[], ancestors: readonly Ancestor[]) => {
    for (const node of nodes) {
      const token = node.token;
      if (token.type === 'macro' && !token.isClose) {
        for (const diagnostic of parentDiagnostics(passage, token, ancestors, story, workspace, invocations.has(token.start), parentReports)) diagnostics.push(diagnostic);
        for (const diagnostic of childDiagnostics(passage, node, token, workspace)) diagnostics.push(diagnostic);
        for (const diagnostic of loopDiagnostics(passage, token, ancestors, workspace)) diagnostics.push(diagnostic);
      }
      if (!node.body) continue;
      const inside = [...ancestors, {
        node,
        name: (token.type === 'macro' ? token.name : token.type === 'html' ? token.tag : '').toLowerCase(),
        element: token.type === 'html',
      }];
      visit(node.body.children, inside);
      for (const branch of node.body.branches) visit(branch.children, inside);
    }
  };
  visit(passage.pairing.nodes, []);
  for (const piece of passage.pieces) {
    if (piece.kind !== 'text') continue;
    // Each evaluated label/attribute is a separate markup region: its
    // ancestors do not include containers surrounding the source string.
    visit(pairMarkup(piece.tokens, { macros: passage.doc.context.macros, isBlock: name => workspace.isContainer(name) }).nodes, []);
  }
  return diagnostics;
}

/** SP107: a macro outside the parents the registry says it needs. */
function parentDiagnostics(passage: PassageMarkup, token: MacroToken, ancestors: readonly Ancestor[], story: StoryReport, workspace: WorkspaceModel, invocation: boolean, parentReports: ParentReports): CodedDiagnostic[] {
  const name = token.name.toLowerCase();
  // Builtin value children have supplemental metadata, rather than their own
  // builtin implementation. A discovered replacement loses their placement
  // rule, and its configured constraints apply only when it is invoked.
  const direct = DIRECT_CHILD_MACROS.has(name) && !workspace.macros.hasDiscoveredMacro(name);
  if (!invocation && !direct) return [];
  const parents = workspace.getEffectiveMacro(name)?.parents;
  if (!parents || parents.length === 0) return [];
  // Tooling reports placement for builtin branches. A discovered macro
  // with the same name is a separate dispatch when pairing leaves it standalone.
  if (BRANCH_MACROS.has(name) && !workspace.macros.hasDiscoveredMacro(name)) return [];
  // Tooling owns the sub-macros of discovered macros, also those of a
  // project's own listbox. Built-in value children and configured-only
  // constraints stay here.
  if (story.toolingChildren.has(name)) return [];

  let report = parentReports.get(parents);
  if (!report) {
    // Bound both the count and the length of displayed names: repeating a
    // configured list at every call must not overwhelm diagnostic transports.
    const sample = parents.slice(0, 5);
    const names = sample.map(diagnosticName).join(', ');
    const omitted = parents.length - sample.length;
    report = {
      allowed: new Set(parents.map(parent => parent.toLowerCase())),
      summary: names + (omitted ? `, and ${omitted} more parents` : ''),
    };
    parentReports.set(parents, report);
  }
  const { allowed, summary: parentList } = report;
  const range = passage.range(token.start, token.end);
  if (direct) {
    const parent = ancestors[ancestors.length - 1];
    if (parent && !parent.element && allowed.has(parent.name)) return [];
    const where = parent ? (parent.element ? `, not inside <${parent.name}>` : `, not inside {${parent.name}}`) : '';
    return [makeDiag(range, DiagnosticCode.InvalidChildren, `Invalid: {${token.name}} can only be directly inside {${parentList}}${where}`)];
  }
  if (ancestors.some((ancestor) => !ancestor.element && allowed.has(ancestor.name))) return [];
  return [makeDiag(range, DiagnosticCode.InvalidChildren, `Invalid: {${token.name}} can only be inside {${parentList}}`)];
}

/** SP114, SP115: the children a container needs or allows, by the registry's constraints. */
function childDiagnostics(passage: PassageMarkup, node: PairedNode, token: MacroToken, workspace: WorkspaceModel): CodedDiagnostic[] {
  const macro = workspace.getEffectiveMacro(token.name);
  const constraints = macro?.children;
  // A container that is never closed is reported as such
  if (!constraints || constraints.length === 0 || !node.body?.close) return [];

  // The macros directly in the body (also after a branch such as {else}); those in an element or a nested container are its own
  const direct: PairedNode[] = [...node.body.children];
  for (const branch of node.body.branches) {
    direct.push({ token: branch.tag, start: branch.tag.start, end: branch.tag.end });
    for (const child of branch.children) direct.push(child);
  }
  const branchTags = new Set(node.body.branches.map(branch => branch.tag));
  const consumesOptions = macro?.source === 'builtin' && ['listbox', 'cycle'].includes(token.name.toLowerCase());
  const counts: Record<string, number> = Object.create(null);
  for (const child of direct) {
    if (child.token.type !== 'macro' || child.token.isClose) continue;
    const key = child.token.name.toLowerCase();
    // Paired branches and control option values belong to the parent, before widget dispatch.
    if (branchTags.has(child.token) || (consumesOptions && key === 'option') || workspace.getEffectiveMacro(key)
      || workspace.widgets.getEffectiveWidget(key)) counts[key] = (counts[key] ?? 0) + 1;
  }

  const diagnostics: CodedDiagnostic[] = [];
  const range = passage.range(token.start, token.end);
  for (const constraint of constraints) {
    const count = counts[constraint.name.toLowerCase()] ?? 0;
    const name = diagnosticName(constraint.name);
    if (constraint.max !== undefined && count > constraint.max) {
      diagnostics.push(makeDiag(range, DiagnosticCode.ChildMaxExceeded,
        `Too many {${name}} in {${token.name}} (max ${constraint.max}, found ${count})`));
    }
    if (constraint.min !== undefined && count < constraint.min) {
      diagnostics.push(makeDiag(range, DiagnosticCode.ChildMinNotMet,
        `Too few {${name}} in {${token.name}} (min ${constraint.min}, found ${count})`));
    }
  }
  return diagnostics;
}

// ---------------------------------------------------------------------------
// Temporaries assigned inside {for} (SP205)
// ---------------------------------------------------------------------------

interface TemporaryTarget {
  /** Name without the `_` sigil. */
  name: string;
  /** Offset of the `_` within the macro's raw arguments. */
  offset: number;
  /** Exclusive boundary within the macro's raw arguments. */
  end: number;
}

/**
 * Mask literals/comments for the advisory's operator and delimiter scan, and
 * keep the public lexer's temporary references separately. Member properties
 * remain code, but never become temporary references. Keep identifier source
 * spellings in the mask: decoded names need not have the same length.
 */
function temporaryCode(code: string): { code: string; refs: TemporaryTarget[] } {
  const chars: string[] = code.split('').map(ch => (ch === '\n' ? '\n' : ' '));
  const refs: TemporaryTarget[] = [];
  lexJs(code, {
    code: (ch, index) => { chars[index] = ch; },
    variable: (sigil, name, offset, _nesting, end) => {
      for (let i = offset; i < end; i++) chars[i] = code[i];
      if (sigil === '_') refs.push({ name, offset, end });
    },
  }, 'statements');
  return { code: chars.join(''), refs };
}

const computedParameters = builtinMacros.find(macro => macro.name === 'computed')!.parameters!;

/** The computed target's runtime argument boundary and decoded reference. */
function computedTemporaryTarget(rawArgs: string): TemporaryTarget[] {
  const spans = macroArgumentSpans(rawArgs, computedParameters);
  const target = spans.find(span => span.parameter.name === 'target');
  if (!target || !spans.some(span => span.parameter.type === 'separator')) return [];
  try {
    const code = rawArgs.slice(target.start, target.end);
    const refs = parseCode(code).refs;
    const ref = refs[0];
    if (refs.length === 1 && ref.sigil === '_' && ref.start === 0 && ref.end === code.length) {
      return [{ name: ref.name, offset: target.start, end: target.end }];
    }
  } catch {
    // The runtime's syntax diagnostics own malformed targets.
  }
  return [];
}

/**
 * Plain `_name = expr` assignments in a `{set}` expression. Accumulators are
 * skipped: compound operators (`_n += 1`), `++`/`--`, and assignments whose
 * right-hand side reads the same temporary (`_n = _n + @x`) all deliberately
 * carry a value from one iteration to the next.
 */
function setTemporaryTargets(rawArgs: string): TemporaryTarget[] {
  const { code, refs } = temporaryCode(rawArgs);
  const operator = /\s*=(?![=>])/y;
  const assignments = refs.flatMap(target => {
    operator.lastIndex = target.end;
    return operator.test(code) ? [{ ...target, rhsStart: operator.lastIndex }] : [];
  });
  if (!assignments.length) return [];
  const nextRef = new Map<string, number>();
  let assignment = assignments.length - 1;
  let ref = refs.length - 1;
  let depth = 0;
  for (const ch of code) depth += bracketChange(ch);

  // Walk once from the right. An earlier delimiter hides later ones at the
  // same or greater depth; the surviving depths increase, so a binary search
  // finds the first delimiter at or below each assignment's starting depth.
  // This preserves the advisory's relative-depth boundaries even for code
  // which tooling will diagnose as malformed.
  const ends: Array<{ offset: number; depth: number }> = [];
  const targets: TemporaryTarget[] = [];
  for (let i = code.length; i >= 0 && assignment >= 0; i--) {
    const ch = code[i];
    depth -= bracketChange(ch);
    if (ch === ';' || ch === ',') {
      while (ends.length && ends[ends.length - 1].depth >= depth) ends.pop();
      ends.push({ offset: i, depth });
    }
    if (ref >= 0 && refs[ref].offset === i) {
      nextRef.set(refs[ref].name, i);
      ref--;
    }
    const m = assignments[assignment];
    if (i !== m.rhsStart) continue;
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (ends[mid].depth <= depth) low = mid + 1;
      else high = mid;
    }
    const end = ends[low - 1]?.offset ?? code.length;
    if ((nextRef.get(m.name) ?? code.length) >= end) targets.push(m);
    assignment--;
  }
  return targets.reverse();
}

/** Delimiter depth in code already masked by the public JavaScript lexer. */
function bracketChange(ch: string | undefined): number {
  if (ch === '(' || ch === '[' || ch === '{') return 1;
  if (ch === ')' || ch === ']' || ch === '}') return -1;
  return 0;
}

/**
 * SP205: a `_temporary` assigned by `{computed}` or `{set}` inside a `{for}`
 * body and read elsewhere in that body.
 *
 * Spindle keeps temporaries in one store-wide map (`setTemporary`), while
 * `@locals` set inside a loop live in that iteration's own scope. Every
 * iteration therefore writes the same `_name`, and once the passage
 * re-renders all iterations read whichever value was written last.
 * Assignments whose temporary is not read inside the loop (a flag or value
 * handed out to code after the loop) are not reported, nor is one inside a
 * `{link}` or `{button}` between the assignment and the loop: that body runs on
 * click, not once per iteration.
 */
function loopDiagnostics(passage: PassageMarkup, token: MacroToken, ancestors: readonly Ancestor[], workspace: WorkspaceModel): CodedDiagnostic[] {
  const macro = token.name.toLowerCase();
  if ((macro !== 'computed' && macro !== 'set') || !token.rawArgs || workspace.getEffectiveMacro(macro)?.source !== 'builtin') return [];

  let loop: Ancestor | undefined;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const ancestor = ancestors[i];
    if (ancestor.element || workspace.getEffectiveMacro(ancestor.name)?.source !== 'builtin') continue;
    if (DEFERRED_CONTAINERS.has(ancestor.name)) return [];
    if (ancestor.name === 'for') {
      loop = ancestor;
      break;
    }
  }
  const close = loop?.node.body?.close;
  if (!loop || !close) return [];

  const targets = macro === 'computed' ? computedTemporaryTarget(token.rawArgs) : setTemporaryTargets(token.rawArgs);
  let view: ReturnType<typeof sourceView> | undefined;
  const bodyStart = loop.node.token.end;
  const diagnostics: CodedDiagnostic[] = [];
  for (const target of targets) {
    if (!isReadInBody(passage, bodyStart, close.start, target.name, token.start, token.end)) continue;
    view ??= sourceView(passage, token.argsStart, token.argsEnd);
    const argsStart = viewIndex(view, token.argsStart);
    diagnostics.push(makeDiag(
      passage.range(pieceOffset(view, argsStart + target.offset), pieceOffset(view, argsStart + target.end)),
      DiagnosticCode.TemporaryAssignedInLoop,
      `Temporary '_${target.name}' is assigned inside {${loop.name}} and read in the loop body. ` +
        'Temporaries are shared by every iteration, so all iterations end up seeing the value ' +
        `assigned by the last one. Use the iteration-local '@${target.name}' instead, ` +
        'or assign it once before the loop if the value does not depend on the iteration.',
    ));
  }
  return diagnostics;
}

const temporaryReadIndexes = new WeakMap<PassageMarkup, Map<string, number[]>>();

/**
 * Index public tooling's proven reads once. Passage identities include both
 * the text version and effective macro metadata, so neither can leave stale reads.
 */
function temporaryReads(passage: PassageMarkup): Map<string, number[]> {
  const cached = temporaryReadIndexes.get(passage);
  if (cached) return cached;
  const reads = new Map<string, number[]>();
  const add = (name: string, offset: number) => {
    const offsets = reads.get(name);
    if (offsets) offsets.push(offset);
    else reads.set(name, [offset]);
  };
  for (const token of markupTokens(passage)) {
    if (token.type === 'variable' && token.scope === 'temporary') add(token.name.split('.')[0], token.start);
  }
  for (const piece of passage.pieces) {
    if (piece.kind !== 'code') continue;
    try {
      for (const ref of parseCode(piece.code, piece.goal).refs) {
        if (ref.sigil === '_' && ref.read) add(ref.name, pieceOffset(piece, ref.start));
      }
    } catch {
      // Syntax diagnostics own malformed code; it provides no proven read.
    }
  }
  for (const offsets of reads.values()) offsets.sort((a, b) => a - b);
  temporaryReadIndexes.set(passage, reads);
  return reads;
}

/** Whether `_name` is read in the loop body outside the assigning macro. */
function isReadInBody(passage: PassageMarkup, bodyStart: number, bodyEnd: number, name: string, macroStart: number, macroEnd: number): boolean {
  const offsets = temporaryReads(passage).get(name);
  if (!offsets) return false;
  const firstAt = (start: number) => {
    let low = 0;
    let high = offsets.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (offsets[mid] < start) low = mid + 1;
      else high = mid;
    }
    return offsets[low] ?? Infinity;
  };
  const first = firstAt(bodyStart);
  return (first >= macroStart && first < macroEnd ? firstAt(macroEnd) : first) < bodyEnd;
}

// ---------------------------------------------------------------------------
// Arguments against a configured parameter schema (SP108-SP111)
// ---------------------------------------------------------------------------

/** Unchanged runtime definitions, including their branches, own argument validation. */
const SPINDLE_MACROS: ReadonlySet<string> = new Set([
  ...builtinMacros.flatMap(macro => [macro.name, ...macro.subMacros]).map(name => name.toLowerCase()),
  ...BRANCH_MACROS,
]);

/**
 * Explicit project schemas can constrain values that Spindle accepts. When
 * Spindle already reported an argument error or a missing destination,
 * preserve that diagnostic and its argument range.
 */
function argumentDiagnostics(passage: PassageMarkup, workspace: WorkspaceModel, { markup, getPassageNames }: StoryReport): CodedDiagnostic[] {
  const diagnostics: CodedDiagnostic[] = [];
  const runtimeErrors = new Set<number>();
  const runtimeDestinations = new Set<number>();
  for (const diagnostic of markup.get(passage) ?? []) {
    if (diagnostic.code === 'argument-error') runtimeErrors.add(diagnostic.start);
    if (diagnostic.code === 'unknown-passage' || diagnostic.code === 'special-passage') {
      runtimeDestinations.add(diagnostic.start);
    }
  }

  for (const token of passage.invocations) {
    const info = workspace.getEffectiveMacro(token.name);
    if (!info?.parameters || info.skipArgs || runtimeErrors.has(token.argsStart)) continue;
    if (!workspace.macros.hasConfiguredParameters(token.name) && (info.parameterDefs?.length
      || (SPINDLE_MACROS.has(token.name.toLowerCase()) && !workspace.macros.hasDiscoveredMacro(token.name)))) continue;

    const params = workspace.macros.getParameters(token.name);
    if (!params) continue;
    const range = passage.range(token.start, token.end);
    try {
      const args = lexArguments(token.rawArgs);

      // SP108: no parameters, but arguments
      if (params.isEmpty()) {
        if (args.length > 0) {
          diagnostics.push(makeDiag(range, DiagnosticCode.ExpectedNoArguments, `Expected no arguments for {${token.name}}, got ${args.length}`));
        }
        continue;
      }

      const result = params.validate(args, { passages: getPassageNames() });
      if (result.variantIndex === null) continue;
      for (const error of result.errors) {
        const code = error.message.startsWith('Too many arguments') ? DiagnosticCode.TooManyArguments : DiagnosticCode.ParameterTypeError;
        diagnostics.push(makeDiag(range, code, `{${token.name}}: ${error.message}`));
      }
      if (result.warnings.length) {
        const view = runtimeDestinations.size ? sourceView(passage, token.argsStart, token.argsEnd) : undefined;
        const argsStart = view ? viewIndex(view, token.argsStart) : 0;
        for (const warning of result.warnings) {
          if (view && runtimeDestinations.has(pieceOffset(view, argsStart + args[warning.argIndex].start))) continue;
          diagnostics.push(makeDiag(range, DiagnosticCode.ParameterWarning, `{${token.name}}: ${warning.message}`));
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      diagnostics.push(makeDiag(range, DiagnosticCode.ParameterTypeError, `{${token.name}}: Unable to validate arguments: ${reason}`));
    }
  }
  return diagnostics;
}

// ---------------------------------------------------------------------------
// Widgets (SP301, SP302, SP303)
// ---------------------------------------------------------------------------

// Repeated includes must not repeat an unbounded list or an unbounded name.
const WIDGET_SUMMARY_LIMIT = 5;
const WIDGET_NAME_LIMIT = 80;

/** SP301 (argument count of an invocation) and SP302 ({include} of a passage that defines widgets). */
function widgetDiagnostics(passage: PassageMarkup, story: StoryReport, workspace: WorkspaceModel): CodedDiagnostic[] {
  if (!passage.isMarkup) return [];
  const diagnostics: CodedDiagnostic[] = [];

  for (const token of passage.invocations) {
    // Only an effective widget owns the invocation
    if (workspace.getEffectiveMacro(token.name)) continue;
    const widget = story.widgets.get(token.name.toLowerCase());
    if (!widget) continue;
    // The runtime splits the arguments of an invocation with splitArgs
    const got = token.rawArgs ? splitArgs(token.rawArgs).length : 0;
    const expected = widgetInvocation(widget.definition).params.length;
    if (got !== expected) {
      diagnostics.push(makeDiag(
        passage.range(token.start, token.end),
        DiagnosticCode.WidgetArgCountMismatch,
        `Widget {${token.name}} expects ${expected} argument(s), got ${got}`,
      ));
    }
  }

  // SP302: Spindle registers the {widget} definitions of a [widget] passage at
  // startup; when the passage is included, each {widget} macro renders
  // nothing, so none of the widgets' output appears. (A passage that defines
  // no widgets renders its content like any other and is not reported.) Only a
  // passage name written out is a target: a bare `{include Other}` is an
  // expression.
  if (workspace.getEffectiveMacro('include')?.source !== 'builtin') return diagnostics;
  // Tooling spans include calls in labels and attribute values. Index them
  // in source order once; each passage piece then needs only a span lookup.
  const includes = [...macroTokens(passage)]
    .filter(token => !token.isClose && token.name.toLowerCase() === 'include')
    .sort((a, b) => a.start - b.start);
  for (const piece of passage.pieces) {
    if (piece.kind !== 'passage' || piece.macro !== 'include') continue;
    const target = story.destinations.get(piece.name);
    if (!target?.tags?.includes('widget')) continue;
    const defined = story.widgetNamesByPassage.get(target) ?? [];
    if (defined.length === 0) continue;
    let low = 0;
    let high = includes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (includes[mid].start <= piece.offset) low = mid + 1;
      else high = mid;
    }
    const include = includes[low - 1];
    if (!include || piece.offset >= include.end) continue;

    const sample = defined.slice(0, WIDGET_SUMMARY_LIMIT);
    const names = sample.map(name => `{${name.length > WIDGET_NAME_LIMIT ? name.slice(0, WIDGET_NAME_LIMIT) + '…' : name}}`).join(', ');
    const omitted = defined.length - sample.length;
    const summary = names + (omitted ? `, and ${omitted} more widgets` : '');
    const advice = defined[0].length <= WIDGET_NAME_LIMIT
      ? `Invoke the widget instead, e.g. {${defined[0]}}.`
      : 'Invoke a widget by name instead.';
    diagnostics.push(makeDiag(
      passage.range(include.start, include.end),
      DiagnosticCode.IncludeWidgetPassage,
      `{include}: passage "${piece.name}" is tagged [widget] and defines ${summary}. ` +
        `Including it does not invoke ${defined.length === 1 ? 'it' : 'them'}: {widget} definitions render nothing. ` +
        advice,
    ));
  }
  return diagnostics;
}

/**
 * SP303: a widget defined in this document that no passage of the workspace
 * invokes as `{name}`. Matching is case-insensitive, like Spindle's widget
 * lookup. Invocations from JavaScript-generated markup cannot be seen, hence
 * hint severity.
 */
function unusedWidgetDiagnostics(doc: DocumentMarkup, story: StoryReport, workspace: WorkspaceModel): SpindleDiagnostic[] {
  const diagnostics: SpindleDiagnostic[] = [];
  for (const { definition, passage } of story.widgetList) {
    if (passage.doc !== doc || story.widgets.get(definition.name.toLowerCase())?.definition !== definition) continue;
    if (workspace.widgets.isInvoked(definition.name)) continue;
    diagnostics.push(makeDiag(
      passage.range(definition.start, definition.end),
      DiagnosticCode.UnusedWidget,
      `Widget "${definition.name}" is defined but never invoked in the workspace`,
    ));
  }
  return diagnostics;
}

// ---------------------------------------------------------------------------
// Links the runtime reads differently (SP304, SP305)
// ---------------------------------------------------------------------------

/** How a click on a link navigates, for a message. */
function describeNavigation(passage: string | null): string {
  if (passage === null) return 'navigates nowhere';
  if (passage === '') return 'navigates nowhere (the passage name it reads is empty)';
  return `navigates to ${JSON.stringify(passage)}`;
}

function linkDiagnostics(passage: PassageMarkup): CodedDiagnostic[] {
  const diagnostics: CodedDiagnostic[] = [];

  // SP304: the link macro, which renders every bracket link, reads its quoted
  // arguments as JavaScript string literals; a target with a line break is none,
  // and a click on the link fails (see core/parsing/link-runtime.ts).
  for (const link of findLinkRuntimeMismatches(passage)) {
    diagnostics.push(makeDiag(
      link.range,
      DiagnosticCode.LinkRuntimeMismatch,
      'Spindle reads this link differently from how it is written: the link macro reads ' +
        `the label as ${JSON.stringify(link.runtime.display)} and a click ${describeNavigation(link.runtime.passage)}, ` +
        `not to ${JSON.stringify(link.target)}.`,
    ));
  }

  // SP305: the link macro prints the label and navigates to the passage exactly
  // as written. It interpolates the link's `.class#id` selectors and the markup
  // of its label, but not the passage name: `[[Go->T{$n}]]` goes to a passage
  // named `T{$n}`.
  for (const found of findLiteralLinkInterpolations(passage)) {
    diagnostics.push(makeDiag(
      found.range,
      DiagnosticCode.LiteralLinkInterpolation,
      `Spindle does not interpolate ${found.block} in the passage name of a link: the passage name a click navigates to ` +
        'contains it as written, braces included. The label, the class/id selectors and HTML attributes of a link ' +
        'are interpolated; to build a passage name from a variable use an expression, as in `{link "Go" "T" + $n}`, ' +
        'or write the name as plain text.',
    ));
  }
  return diagnostics;
}

// ---------------------------------------------------------------------------
// Line-length validation (SP500)
// ---------------------------------------------------------------------------

function lineLengthDiagnostics(doc: DocumentMarkup, maxLength: number): SpindleDiagnostic[] {
  // Reuse indexed headers, including compact and BOM-prefixed spellings.
  // Script/stylesheet bodies have their own formatting rules.
  const excludedLines = new Set<number>();
  for (const { passage } of doc.passages) {
    excludedLines.add(passage.headerEnd.start.line);
    if (isScriptOrStylesheetPassage(passage)) {
      for (let i = passage.range.start.line; i <= passage.range.end.line; i++) excludedLines.add(i);
    }
  }

  const diagnostics: SpindleDiagnostic[] = [];
  const lines = splitLines(doc.text);
  for (let i = 0; i < lines.length; i++) {
    if (excludedLines.has(i)) continue;
    const line = lines[i];
    // Skip HTML-heavy lines (tags with attributes)
    if (/^\s*<[a-zA-Z]/.test(line)) continue;

    if (line.length > maxLength) {
      diagnostics.push(makeDiag(
        { start: { line: i, character: maxLength }, end: { line: i, character: line.length } },
        DiagnosticCode.LineTooLong,
        `Line exceeds ${maxLength} characters (${line.length})`,
      ));
    }
  }
  return diagnostics;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDiag(range: Range, code: DiagnosticCodeValue, message: string, data?: DiagnosticData): CodedDiagnostic {
  const diagnostic: CodedDiagnostic = {
    range,
    message,
    severity: getSeverity(code),
    code,
    source: 'spindle',
  };
  if (data) diagnostic.data = data;
  return diagnostic;
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

function toLspDiagnostic(d: SpindleDiagnostic): import('vscode-languageserver').Diagnostic {
  const severityMap = {
    error: 1,
    warning: 2,
    info: 3,
    hint: 4,
  } as const;

  return {
    range: {
      start: { line: d.range.start.line, character: d.range.start.character },
      end: { line: d.range.end.line, character: d.range.end.character },
    },
    severity: severityMap[d.severity],
    code: d.code,
    source: d.source,
    message: d.message,
    data: d.data,
  };
}

export const diagnosticsPlugin: SpindlePlugin = {
  id: 'diagnostics',
  capabilities: {},
  initialize(ctx: PluginContext) {
    // Per-code enable/disable map, e.g. { SP100: false }
    const isEnabled = (d: SpindleDiagnostic) => ctx.config.diagnostics?.[d.code] !== false;
    const publish = ctx.publishDiagnostics ?? (params => ctx.connection.sendDiagnostics(params));
    const active = ctx.diagnosticsActive ?? (() => true);
    const publishedProblems = new Set<string>();

    const publishAll = () => {
      if (!active()) return;
      for (const uri of ctx.workspace.documents.getUris()) {
        if (ctx.workspace.isMacroSource(uri) && !publishedProblems.has(uri)) continue;
        const diagnostics = computeDiagnostics(uri, ctx.workspace).filter(isEnabled).map(toLspDiagnostic);
        if (diagnostics.length) publishedProblems.add(uri);
        else publishedProblems.delete(uri);
        publish({ uri, diagnostics });
      }
    };

    ctx.workspace.on('modelReady', () => {
      if (!active()) return;
      const media = ctx.workspace.isSpindleProject() && ctx.workspace.refreshMediaDestinations();
      if (media) void media.then(publishAll);
      else publishAll();
    });
    // modelReady follows coalesced analysis, including story format changes.
    // Publishing on each documentChanged would force that work per keystroke.
    // A document that left the store won't be republished — clear its
    // diagnostics so the editor drops stale problems.
    ctx.workspace.on('documentClosed', (uri: string) => {
      publishedProblems.delete(uri);
      publish({ uri, diagnostics: [] });
    });
  },
};
