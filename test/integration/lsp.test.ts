import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { existsSync, linkSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { compile, parseTwee } from '@rohal12/twee-ts';
import { openPlaySession } from '@rohal12/spindle/play';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { parse as parseYaml } from 'yaml';
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  ResponseError,
  ErrorCodes,
  CompletionTriggerKind,
  WatchKind,
  type MessageConnection,
  type Diagnostic as LspDiagnostic,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { CodeAction, Command, CodeLens, CompletionItem, DidChangeWatchedFilesRegistrationOptions, DocumentLink, DocumentSymbol, FileSystemWatcher, Hover, InitializeResult, InlayHint, Location, RegistrationParams, SignatureHelp, SymbolInformation, TextEdit, WorkspaceEdit } from 'vscode-languageserver';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { TWEE_SOURCE_GLOB } from '../../src/core/workspace/compiler-project.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { getCompletions } from '../../src/plugins/completions.js';
import { findReferences, findPassageReferences } from '../../src/plugins/references.js';
import { computeRename, prepareRename } from '../../src/plugins/rename.js';
import { getDefinition } from '../../src/plugins/definition.js';
import { getHoverInfo } from '../../src/plugins/hover.js';
import { runCheck } from '../../src/cli/check.js';

const fixturesDir = join(import.meta.dirname, '..', 'fixtures');

function readFixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf-8');
}

/** Build a full workspace from multiple fixture-like files. */
function buildWorkspace(
  files: Record<string, string>,
): WorkspaceModel {
  const model = new WorkspaceModel();
  const contents = new Map<string, string>();
  for (const [name, text] of Object.entries(files)) {
    contents.set(`file:///${name}`, text);
  }
  model.initialize(contents);
  return model;
}

// Helper: capture stdout during a function call
async function captureStdout(fn: () => Promise<number>): Promise<{ exitCode: number; output: string }> {
  const writes: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    writes.push(args.map(String).join(' '));
  };
  try {
    const exitCode = await fn();
    return { exitCode, output: writes.join('\n') };
  } finally {
    console.log = originalLog;
  }
}

// =========================================================================
// Full-workspace integration tests
// =========================================================================

describe('Integration: Full workspace workflow', () => {
  let workspace: WorkspaceModel;

  const validStory = readFixture('valid-story.tw');
  const errorsFile = readFixture('errors.tw');
  const widgetsFile = readFixture('widgets.tw');
  const variablesFile = readFixture('variables.tw');

  afterEach(() => {
    workspace?.dispose();
  });

  // -----------------------------------------------------------------------
  // 1. Diagnostics: error file vs valid file
  // -----------------------------------------------------------------------

  it('produces diagnostics for error file but not for valid file in same workspace', () => {
    workspace = buildWorkspace({
      'valid-story.tw': validStory,
      'errors.tw': errorsFile,
    });

    const validDiags = computeDiagnostics('file:///valid-story.tw', workspace);
    const errorDiags = computeDiagnostics('file:///errors.tw', workspace);

    // Valid story should have zero error-severity diagnostics
    const validErrors = validDiags.filter(d => d.severity === 'error');
    expect(validErrors).toHaveLength(0);

    // Error file should have at least one diagnostic
    expect(errorDiags.length).toBeGreaterThan(0);

    // Error file should have at least SP100 (undefined macro) and SP101 (unmatched container)
    const codes = new Set(errorDiags.map(d => d.code));
    expect(codes.has('SP100')).toBe(true);
    expect(codes.has('SP101')).toBe(true);
  });

  // -----------------------------------------------------------------------
  // 2. Cross-plugin: Completions suggest same macros diagnostics validates
  // -----------------------------------------------------------------------

  it('completions suggest the same macros that diagnostics validates against', () => {
    workspace = buildWorkspace({
      'valid-story.tw': validStory,
    });

    // Get all available macro completions (simulating cursor after `{` on a line)
    // Line 6 of valid-story.tw: "{set $health = 100}" → position after opening `{`
    const completions = getCompletions(
      'file:///valid-story.tw',
      { line: 6, character: 1 }, // after '{'
      '{',
      workspace,
    );

    // Extract macro names from completions
    const completionNames = new Set(completions.map(c => c.label));

    // "if" and "set" should be available as completions
    expect(completionNames.has('if')).toBe(true);
    expect(completionNames.has('set')).toBe(true);

    // Now verify that using these macros does NOT produce SP100 diagnostics
    const diags = computeDiagnostics('file:///valid-story.tw', workspace);
    const sp100 = diags.filter(d => d.code === 'SP100');

    // The valid file uses {set} and {if}, which are in completions,
    // so no SP100 should exist for them
    expect(sp100.some(d => d.message.includes('{set}'))).toBe(false);
    expect(sp100.some(d => d.message.includes('{if}'))).toBe(false);

    // Conversely, "unknownMacro" should NOT be in completions
    expect(completionNames.has('unknownMacro')).toBe(false);
  });

  // -----------------------------------------------------------------------
  // 3. Cross-plugin: Widgets in completions, diagnostics, and hover
  // -----------------------------------------------------------------------

  it('widgets appear in completions and are not flagged by diagnostics', () => {
    const storyWithWidget = `:: Start
{greeting "Alice"}
[[Next]]

:: Next
{counter 1 "score"}
`;
    workspace = buildWorkspace({
      'widgets.tw': widgetsFile,
      'story.tw': storyWithWidget,
    });

    // Widget "greeting" should appear in macro completions
    const completions = getCompletions(
      'file:///story.tw',
      { line: 1, character: 1 },
      '{',
      workspace,
    );
    const completionLabels = completions.map(c => c.label);
    expect(completionLabels).toContain('greeting');
    expect(completionLabels).toContain('counter');

    // Using the widget correctly should not produce SP100 (undefined macro)
    const diags = computeDiagnostics('file:///story.tw', workspace);
    const sp100 = diags.filter(d => d.code === 'SP100');
    expect(sp100.some(d => d.message.includes('greeting'))).toBe(false);
    expect(sp100.some(d => d.message.includes('counter'))).toBe(false);

    // Hover on the widget name should provide widget info
    const hover = getHoverInfo(
      'file:///story.tw',
      { line: 1, character: 2 }, // on "greeting"
      workspace,
    );
    expect(hover).not.toBeNull();
    expect(hover!.contents).toContain('greeting');
  });

  // -----------------------------------------------------------------------
  // 4. Cross-plugin: Rename updates all references found by references plugin
  // -----------------------------------------------------------------------

  it('renaming a passage updates all references found by references plugin', () => {
    const multiFile = `:: StoryVariables
$x = 1

:: Start
Welcome!
[[Kitchen]]
{goto "Kitchen"}

:: Kitchen
You see a table.
[[Start]]
`;
    workspace = buildWorkspace({
      'story.tw': multiFile,
    });

    // First, find all references to "Kitchen" via the references plugin
    // "Kitchen" passage header is at line 8, character 3
    const refs = findPassageReferences('Kitchen', workspace, true);

    // Should find the declaration (line 8) + at least the [[Kitchen]] link (line 5)
    // and the {goto "Kitchen"} reference (line 6)
    expect(refs.length).toBeGreaterThanOrEqual(2);

    // Now compute a rename of "Kitchen" to "DiningRoom"
    // Position the cursor on the "Kitchen" header (line 8, char 3)
    const renameEdits = computeRename(
      'file:///story.tw',
      { line: 8, character: 3 },
      'DiningRoom',
      workspace,
    );

    // Rename should produce edits
    expect(renameEdits.size).toBeGreaterThan(0);

    const edits = renameEdits.get('file:///story.tw') ?? [];

    // Every reference location should have a corresponding rename edit
    // (the rename plugin uses findPassageReferences internally)
    expect(edits.length).toBe(refs.length);

    // All rename edits should have the new name
    for (const edit of edits) {
      expect(edit.newText).toBe('DiningRoom');
    }
  });

  // -----------------------------------------------------------------------
  // 5. Cross-plugin: Definition and references are consistent
  // -----------------------------------------------------------------------

  it('definition points to the same passage that references includes as declaration', () => {
    const story = `:: Start
Go to [[Kitchen]]

:: Kitchen
The kitchen is warm.
`;
    workspace = buildWorkspace({
      'story.tw': story,
    });

    // Get definition from the [[Kitchen]] link on line 1
    // The link text "Kitchen" starts after "[[" (character 8)
    const def = getDefinition(
      'file:///story.tw',
      { line: 1, character: 10 }, // inside "Kitchen" in [[Kitchen]]
      workspace,
    );

    expect(def).not.toBeNull();

    // Get references for Kitchen including declaration
    const refs = findPassageReferences('Kitchen', workspace, true);

    // The definition target should match the declaration reference
    const declRef = refs.find(r =>
      r.range.start.line === def!.range.start.line &&
      r.uri === def!.uri,
    );
    expect(declRef).toBeDefined();
  });

  // -----------------------------------------------------------------------
  // 6. Multi-file workspace: diagnostics account for cross-file passages
  // -----------------------------------------------------------------------

  it('diagnostics account for passages across multiple files', () => {
    const file1 = `:: Start
[[PageTwo]]
`;
    const file2 = `:: PageTwo
Content here.
`;

    workspace = buildWorkspace({
      'file1.tw': file1,
      'file2.tw': file2,
    });

    // file1 links to PageTwo which is in file2 — no broken link
    const diags = computeDiagnostics('file:///file1.tw', workspace);
    const sp300 = diags.filter(d => d.code === 'SP300');
    expect(sp300).toHaveLength(0);

    // Now test with a missing target
    const file3 = `:: Orphan
[[MissingPage]]
`;
    const workspace2 = buildWorkspace({
      'file1.tw': file1,
      'file2.tw': file2,
      'file3.tw': file3,
    });

    const diags3 = computeDiagnostics('file:///file3.tw', workspace2);
    const sp300b = diags3.filter(d => d.code === 'SP300');
    expect(sp300b.length).toBeGreaterThan(0);
    expect(sp300b[0].message).toContain('MissingPage');

    workspace2.dispose();
  });

  // -----------------------------------------------------------------------
  // 6b. SP300: cross-file passage existence
  // -----------------------------------------------------------------------

  it('SP300: passage parameter resolves across files (issue #9)', () => {
    // Simulate a macro with a "passage" parameter type (e.g. {choice})
    const file1 = `:: arrival-docking [intro]
{goto "arrival-alma-flickers"}
`;
    const file2 = `:: arrival-alma-flickers [intro]
Content here.
`;

    workspace = buildWorkspace({
      'docking.tw': file1,
      'alma-flickers.tw': file2,
    });

    // Override goto's parameter to use "passage" type (simulates user-defined macro config)

    const diags = computeDiagnostics('file:///docking.tw', workspace);
    const sp300 = diags.filter(d => d.code === 'SP300');
    // Passage exists in another file — no SP300 expected
    expect(sp300).toHaveLength(0);
  });

  // -----------------------------------------------------------------------
  // 6c. Cross-file passages after document close (LSP flow)
  // -----------------------------------------------------------------------

  it('closing a document removes its passages (server re-reads from disk)', () => {
    const file1 = `:: Start
{goto "PageTwo"}
`;
    const file2 = `:: PageTwo
Content.
`;

    workspace = buildWorkspace({
      'file1.tw': file1,
      'file2.tw': file2,
    });


    // Initially correct — no SP300
    let diags = computeDiagnostics('file:///file1.tw', workspace);
    let sp300 = diags.filter(d => d.code === 'SP300');
    expect(sp300).toHaveLength(0);

    // At the WorkspaceModel level, close() removes passages (expected).
    // The server's onDidCloseTextDocument handler is responsible for
    // re-reading from disk to preserve workspace-scanned files.
    workspace.documents.close('file:///file2.tw');

    diags = computeDiagnostics('file:///file1.tw', workspace);
    sp300 = diags.filter(d => d.code === 'SP300');
    // After close, the document store no longer has file2, so SP300 fires.
    // In the real LSP server, onDidCloseTextDocument re-reads from disk.
    expect(sp300.length).toBeGreaterThan(0);
  });

  // -----------------------------------------------------------------------
  // 6d. LSP flow: didOpen before workspace scan, then scan completes
  // -----------------------------------------------------------------------

  it('SP300: editor opens file before workspace scan, scan completes later', async () => {
    // Simulate LSP flow: workspace not yet initialized, editor opens a file
    workspace = new WorkspaceModel();

    const file1 = `:: Start
{goto "PageTwo"}
`;
    const file2 = `:: PageTwo
Content.
`;

    // Step 1: Editor opens file1 before scan (workspace not initialized)
    workspace.documents.open('file:///file1.tw', file1);

    // Diagnostics should be empty (initialized = false guard)
    let diags = computeDiagnostics('file:///file1.tw', workspace);
    expect(diags).toHaveLength(0);

    // Step 2: Workspace scan completes — initialize with all files
    const allFiles = new Map([
      ['file:///file1.tw', file1],
      ['file:///file2.tw', file2],
    ]);
    workspace.initialize(allFiles);

    // Step 3: After initialization, diagnostics should be correct
    diags = computeDiagnostics('file:///file1.tw', workspace);
    const sp300 = diags.filter(d => d.code === 'SP300');
    expect(sp300).toHaveLength(0);
  });

  // -----------------------------------------------------------------------
  // 6e. LSP flow: workspace scan finds no files (workspaceRoot undefined)
  // -----------------------------------------------------------------------

  it('SP300: empty workspace scan then didOpen produces false positive', () => {
    // Simulate: workspaceRoot is undefined → scan returns empty map
    workspace = new WorkspaceModel();

    const file1 = `:: Start
{goto "PageTwo"}
`;

    // Initialize with empty scan (simulates undefined workspaceRoot)
    workspace.initialize(new Map());

    // Editor opens file1 after initialization
    workspace.documents.open('file:///file1.tw', file1);

    // Now diagnostics run with only file1's passages
    const diags = computeDiagnostics('file:///file1.tw', workspace);
    const sp300 = diags.filter(d => d.code === 'SP300');
    // PageTwo doesn't exist → SP300 fires (this is correct behavior since no other files)
    expect(sp300.length).toBeGreaterThan(0);
  });

  // -----------------------------------------------------------------------
  // 7. Variable completions are consistent with variable diagnostics
  // -----------------------------------------------------------------------

  it('variable completions suggest only declared variables; diagnostics flags undeclared ones', () => {
    workspace = buildWorkspace({
      'variables.tw': variablesFile,
    });

    // Get variable completions (cursor after '$' on a line with a variable)
    // Line 5: "{set $health = 50}" — position after '$'
    const completions = getCompletions(
      'file:///variables.tw',
      { line: 5, character: 6 }, // after '$'
      '$',
      workspace,
    );

    const completionLabels = completions.map(c => c.label);

    // $health and $name are declared in StoryVariables
    expect(completionLabels).toContain('$health');
    expect(completionLabels).toContain('$name');

    // Now check diagnostics: $unknown (line 6) should be flagged as SP200
    const diags = computeDiagnostics('file:///variables.tw', workspace);
    const sp200 = diags.filter(d => d.code === 'SP200');
    expect(sp200.some(d => d.message.includes('$unknown'))).toBe(true);

    // $health should NOT be flagged
    expect(sp200.some(d => d.message.includes('$health'))).toBe(false);
  });

  // -----------------------------------------------------------------------
  // 8. Passage completions list all passages across workspace
  // -----------------------------------------------------------------------

  it('passage link completions include passages from all files', () => {
    const file1 = `:: Start
[[`;
    const file2 = `:: Kitchen
food here

:: Bedroom
sleep here
`;
    workspace = buildWorkspace({
      'file1.tw': file1,
      'file2.tw': file2,
    });

    // Get completions after "[["
    const completions = getCompletions(
      'file:///file1.tw',
      { line: 1, character: 2 },
      '[',
      workspace,
    );

    const labels = completions.map(c => c.label);
    expect(labels).toContain('Start');
    expect(labels).toContain('Kitchen');
    expect(labels).toContain('Bedroom');
  });

  // -----------------------------------------------------------------------
  // 9. PrepareRename works for passages, variables, and widgets
  // -----------------------------------------------------------------------

  it('prepareRename identifies renameable symbols across categories', () => {
    const story = `:: StoryVariables
$score = 0

:: Start
{set $score = 10}
[[Next]]

:: Next
Result: $score
`;
    workspace = buildWorkspace({
      'story.tw': story,
    });

    // Passage header "Start" is renameable (line 3, char 3)
    const passageRename = prepareRename(
      'file:///story.tw',
      { line: 3, character: 4 },
      workspace,
    );
    expect(passageRename).not.toBeNull();
    expect(passageRename!.placeholder).toBe('Start');

    // Variable "$score" is renameable (line 4, char 5)
    const varRename = prepareRename(
      'file:///story.tw',
      { line: 4, character: 6 },
      workspace,
    );
    expect(varRename).not.toBeNull();
    expect(varRename!.placeholder).toBe('score');
  });

  // -----------------------------------------------------------------------
  // 10. Document update triggers re-indexing
  // -----------------------------------------------------------------------

  it('updating a document re-indexes passages and affects diagnostics', () => {
    const original = `:: Start
[[Target]]

:: Target
Content.
`;
    workspace = buildWorkspace({
      'story.tw': original,
    });

    // Initially no broken link
    let diags = computeDiagnostics('file:///story.tw', workspace);
    let sp300 = diags.filter(d => d.code === 'SP300');
    expect(sp300).toHaveLength(0);

    // Now update document: remove the Target passage
    const updated = `:: Start
[[Target]]
`;
    workspace.documents.update('file:///story.tw', updated);

    // After update, Target is gone — broken link should appear
    diags = computeDiagnostics('file:///story.tw', workspace);
    sp300 = diags.filter(d => d.code === 'SP300');
    expect(sp300.length).toBeGreaterThan(0);
    expect(sp300[0].message).toContain('Target');
  });

  // -----------------------------------------------------------------------
  // 11. CSS-prefixed variable displays are variables, not macros (#58)
  // -----------------------------------------------------------------------

  it('treats {.hero-name $player.name} as a variable display across plugins', () => {
    const story = `:: StoryVariables
$player = {}

:: Start
{.hero-name $player.name} {#id $missing}
`;
    workspace = buildWorkspace({ 'story.tw': story });

    const diags = computeDiagnostics('file:///story.tw', workspace);
    expect(diags.map(d => [d.code, d.message])).toEqual([
      ['SP200', expect.stringContaining('$missing')],
    ]);

    const refs = findReferences('file:///story.tw', { line: 4, character: 14 }, workspace, false);
    expect(refs.map(r => r.range.start)).toEqual([{ line: 4, character: 12 }]);

    const edits = computeRename('file:///story.tw', { line: 4, character: 14 }, 'hero', workspace)
      .get('file:///story.tw') ?? [];
    // The edits replace the name after the sigil, in StoryVariables and the display
    expect(edits.map(e => e.range.start)).toEqual([
      { line: 1, character: 1 },
      { line: 4, character: 13 },
    ]);
  });
});

// =========================================================================
// CLI end-to-end integration
// =========================================================================

describe('Integration: CLI end-to-end', () => {
  it('check command on error fixtures exits 1', async () => {
    const errorFile = join(fixturesDir, 'errors.tw');
    const { exitCode } = await captureStdout(() => runCheck([errorFile]));
    expect(exitCode).toBe(1);
  });

  it('check command on valid fixtures exits 0', async () => {
    const validFile = join(fixturesDir, 'valid-story.tw');
    const { exitCode } = await captureStdout(() => runCheck([validFile]));
    expect(exitCode).toBe(0);
  });

  it('check command on all fixtures combined includes diagnostics from error file', async () => {
    const allFixtures = join(fixturesDir, '*.tw');
    const { exitCode, output } = await captureStdout(() =>
      runCheck(['--format', 'json', allFixtures]),
    );
    // Should exit 1 because errors.tw has issues
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(output);
    expect(parsed.files.length).toBeGreaterThan(0);

    // At least one file should have diagnostics
    const withDiags = parsed.files.filter(
      (f: { diagnostics: unknown[] }) => f.diagnostics.length > 0,
    );
    expect(withDiags.length).toBeGreaterThan(0);
  });
});

// =========================================================================
// LSP protocol integration (spawned server over stdio)
// =========================================================================

interface PublishedDiagnostics {
  uri: string;
  diagnostics: LspDiagnostic[];
}

interface LspSession {
  conn: MessageConnection;
  capabilities: InitializeResult['capabilities'];
  publishes: PublishedDiagnostics[];
  watchers: FileSystemWatcher[];
  warnings: string[];
  errors: string[];
  /**
   * Everything the server logged so far (vscode-languageserver forwards
   * console output to the client as window/logMessage).
   */
  log(): string;
  /** Resolve with the first publish for `uri` (at or after index `from`) matching `predicate`. */
  waitForDiagnostics(
    uri: string,
    predicate: (diags: LspDiagnostic[]) => boolean,
    from?: number,
  ): Promise<LspDiagnostic[]>;
  /** Latest diagnostics published for `uri`, or undefined if none. */
  latest(uri: string): LspDiagnostic[] | undefined;
  close(): Promise<void>;
}

const repoRoot = join(import.meta.dirname, '..', '..');
let serverBundleDir: string | undefined;
let serverBundle: string;
const activeSessions: LspSession[] = [];
const tempDirs: string[] = [];

/**
 * Bundle the server so these tests do not depend on a prior `npm run build`.
 * The bundle lives under node_modules/.cache so runtime lookups of
 * @rohal12/spindle (builtin macro registry) still resolve.
 */
async function bundleServer(): Promise<void> {
  const cacheDir = join(repoRoot, 'node_modules', '.cache');
  mkdirSync(cacheDir, { recursive: true });
  serverBundleDir = mkdtempSync(join(cacheDir, 'spindle-lsp-test-'));
  serverBundle = join(serverBundleDir, 'bin.js');
  await build({
    entryPoints: [join(repoRoot, 'src', 'bin.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outfile: serverBundle,
    external: ['prettier'],
    define: { SPINDLE_LSP_VERSION: JSON.stringify('test') },
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
    },
    logLevel: 'silent',
  });
}

function makeTempWorkspace(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'spindle-lsp-ws-'));
  tempDirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function uriFor(dir: string, name: string): string {
  return pathToFileURL(join(dir, name)).toString();
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Spawn the server, run initialize/initialized, and return a session. */
async function startLsp(
  rootDir: string | null | { rootPath: string; rootUri?: string | null },
  initializationOptions: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = {},
  folders?: string[],
  nodeArgs: string[] = [],
): Promise<LspSession> {
  const proc = spawn(process.execPath, [...nodeArgs, serverBundle, '--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stderr!.resume();
  const conn = createMessageConnection(
    new StreamMessageReader(proc.stdout!),
    new StreamMessageWriter(proc.stdin!),
  );

  const publishes: PublishedDiagnostics[] = [];
  const watchers: FileSystemWatcher[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const waiters: Array<() => void> = [];
  let log = '';
  conn.onNotification('window/logMessage', (params: { message: string }) => {
    log += params.message + '\n';
  });
  conn.onNotification('window/showMessage', (params: { type: number; message: string }) => {
    if (params.type === 1) errors.push(params.message);
    if (params.type === 2) warnings.push(params.message);
  });
  conn.onNotification('textDocument/publishDiagnostics', (params: PublishedDiagnostics) => {
    publishes.push(params);
    for (const w of waiters.slice()) w();
  });
  conn.onRequest('client/registerCapability', (params: RegistrationParams) => {
    for (const registration of params.registrations) {
      if (registration.method === 'workspace/didChangeWatchedFiles') {
        watchers.push(...(registration.registerOptions as DidChangeWatchedFilesRegistrationOptions).watchers);
      }
    }
    return null;
  });
  conn.onRequest('window/showMessageRequest', () => {
    throw new ResponseError(ErrorCodes.MethodNotFound, 'Warning requests unavailable');
  });
  conn.onRequest(() => null);
  conn.listen();

  const initialized = await conn.sendRequest<InitializeResult>('initialize', {
    processId: process.pid,
    ...(rootDir !== null && typeof rootDir === 'object' ? rootDir
      : { rootUri: rootDir === null ? null : pathToFileURL(rootDir).href }),
    capabilities: {
      textDocument: {
        codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix'] } } },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
      },
      ...capabilities,
    },
    initializationOptions,
    workspaceFolders: folders?.map(root => ({ uri: pathToFileURL(root).href, name: root })),
  });
  await conn.sendNotification('initialized', {});

  const session: LspSession = {
    conn,
    capabilities: initialized.capabilities,
    publishes,
    watchers,
    warnings,
    errors,
    log: () => log,
    latest(uri) {
      for (let i = publishes.length - 1; i >= 0; i--) {
        if (publishes[i].uri === uri) return publishes[i].diagnostics;
      }
      return undefined;
    },
    waitForDiagnostics(uri, predicate, from = 0) {
      return new Promise((resolve, reject) => {
        let index = from;
        const check = () => {
          for (; index < publishes.length; index++) {
            const p = publishes[index];
            if (p.uri === uri && predicate(p.diagnostics)) {
              cleanup();
              resolve(p.diagnostics);
              return;
            }
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(
            `Timed out waiting for diagnostics on ${uri}; latest codes: ` +
            JSON.stringify(session.latest(uri)?.map(d => d.code)),
          ));
        }, 4000);
        const cleanup = () => {
          clearTimeout(timer);
          const i = waiters.indexOf(check);
          if (i >= 0) waiters.splice(i, 1);
        };
        waiters.push(check);
        check();
      });
    },
    async close() {
      try {
        await conn.sendRequest('shutdown');
        await conn.sendNotification('exit');
      } catch {
        // Server may already be gone
      }
      conn.dispose();
      proc.kill();
    },
  };
  activeSessions.push(session);
  return session;
}

const codesOf = (diags: LspDiagnostic[]) => diags.map(d => String(d.code));
const hasCode = (code: string) => (diags: LspDiagnostic[]) => codesOf(diags).includes(code);
const lacksCode = (code: string) => (diags: LspDiagnostic[]) => !codesOf(diags).includes(code);

async function documentSymbolNames(session: LspSession, uri: string): Promise<string[]> {
  const symbols = await session.conn.sendRequest('textDocument/documentSymbol', {
    textDocument: { uri },
  }) as Array<{ name: string }>;
  return symbols.map(s => s.name);
}

function didOpen(session: LspSession, uri: string, text: string, languageId = 'twee'): Promise<void> {
  return session.conn.sendNotification('textDocument/didOpen', {
    textDocument: { uri, languageId, version: 1, text },
  });
}

function didChangeFull(session: LspSession, uri: string, version: number, text: string): Promise<void> {
  return session.conn.sendNotification('textDocument/didChange', {
    textDocument: { uri, version },
    contentChanges: [{ text }],
  });
}

function didClose(session: LspSession, uri: string): Promise<void> {
  return session.conn.sendNotification('textDocument/didClose', {
    textDocument: { uri },
  });
}

/** FileChangeType: 1 = Created, 2 = Changed, 3 = Deleted. */
function watchedFileChanged(session: LspSession, uri: string, type: 1 | 2 | 3): Promise<void> {
  return session.conn.sendNotification('workspace/didChangeWatchedFiles', {
    changes: [{ uri, type }],
  });
}

describe('Integration: LSP server over stdio', () => {
  beforeAll(async () => {
    await bundleServer();
  });

  afterEach(async () => {
    while (activeSessions.length > 0) {
      await activeSessions.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (serverBundleDir) rmSync(serverBundleDir, { recursive: true, force: true });
  });

  it.each(['[tag]\u00a0', '{}\u0085', '[tag] \t', '{} \t'])('follows compiler header boundaries when editing %j (#736)', async suffix => {
    const header = `::  Card ${suffix}`;
    const source = `:: Start\n[[Card]]\n\n${header}\nHello\n`;
    const valid = parseTwee(header).passages.length === 1;
    const dir = makeTempWorkspace({ 'story.tw': source });
    const uri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, uri, source);
    const textDocument = { uri };
    const definition = await session.conn.sendRequest('textDocument/definition', {
      textDocument, position: { line: 1, character: 3 },
    });
    if (valid) expect(definition).toMatchObject({ uri, range: { start: { line: 3 } } });
    else expect(definition).toBeNull();
    const edits = await session.conn.sendRequest<TextEdit[]>('textDocument/formatting', {
      textDocument, options: { tabSize: 2, insertSpaces: true },
    });
    const formatted = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, source), edits);
    expect(formatted.split('\n')[3]).toBe(valid ? `:: Card ${suffix.trimEnd()}` : header);
  });

  it.each([false, true])('preserves trailing prose when folding with lineFoldingOnly=%s (#737)', async lineFoldingOnly => {
    const source = ':: Start\nBefore {if true}\nHello\n{/if} after {if true}\nAgain\n{/if}\n';
    const dir = makeTempWorkspace({ 'story.tw': source });
    const uri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir, {}, { textDocument: { foldingRange: { lineFoldingOnly } } });
    await didOpen(session, uri, source);
    const ranges = await session.conn.sendRequest<Array<{ kind?: string }>>('textDocument/foldingRange', {
      textDocument: { uri },
    });
    expect(ranges.filter(range => range.kind === undefined)).toEqual(lineFoldingOnly
      ? [{ startLine: 1, endLine: 2 }, { startLine: 3, endLine: 5 }]
      : [{ startLine: 1, endLine: 3, endCharacter: 5 }, { startLine: 3, endLine: 5, endCharacter: 5 }]);
  });

  it.each([
    ['{$player.health}', '{$hero.health}', '$player'],
    ['{textbox "player.health"}', '{textbox "hero.health"}', 'player'],
    [String.raw`{textbox "$\u0070layer.health"}`, '{textbox "$hero.health"}', String.raw`$\u0070layer`],
  ])('prepares a root rename only from the variable spelling in %s (#738)', async (usage, renamed, spelling) => {
    const source = `:: StoryVariables\n$player = {health: 10}\n:: Start\n${usage}\n`;
    const dir = makeTempWorkspace({ 'story.tw': source });
    const uri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, uri, source);
    const start = usage.indexOf(spelling);
    const end = start + spelling.length;
    const root = { textDocument: { uri }, position: { line: 3, character: start + 1 } };
    const member = { ...root, position: { line: 3, character: end + 3 } };
    expect(await session.conn.sendRequest('textDocument/prepareRename', member)).toBeNull();
    expect(await session.conn.sendRequest('textDocument/rename', { ...member, newName: 'stamina' })).toEqual({ changes: {} });
    expect(await session.conn.sendRequest('textDocument/prepareRename', root)).toEqual({
      placeholder: 'player', range: { start: { line: 3, character: start }, end: { line: 3, character: end } },
    });
    const { changes } = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', { ...root, newName: 'hero' });
    expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, source), changes![uri]))
      .toBe(`:: StoryVariables\n$hero = {health: 10}\n:: Start\n${renamed}\n`);
  });

  it.each([
    { insertSpaces: true, config: undefined, indent: '    ' },
    { insertSpaces: false, config: undefined, indent: '\t' },
    { insertSpaces: false, config: { tabWidth: 3, useTabs: false }, indent: '   ' },
  ])('formats with editor and project indentation settings %# (#726)', async ({ insertSpaces, config, indent }) => {
    const source = ':: Start\n{if true}\nHello\n{/if}\n';
    const dir = makeTempWorkspace({ 'story.tw': source, ...(config && { '.prettierrc.json': JSON.stringify(config) }) });
    const uri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, uri, source);
    const params = { textDocument: { uri }, options: { tabSize: 4, insertSpaces } };
    const range = { start: { line: 2, character: 0 }, end: { line: 3, character: 0 } };
    const doc = TextDocument.create(uri, 'twee', 1, source);
    for (const edits of [
      await session.conn.sendRequest<TextEdit[]>('textDocument/formatting', params),
      await session.conn.sendRequest<TextEdit[]>('textDocument/rangeFormatting', { ...params, range }),
    ]) {
      expect(TextDocument.applyEdits(doc, edits)).toBe(`:: Start\n{if true}\n${indent}Hello\n{/if}\n`);
    }
  });

  it('initializes and answers editor requests with an overlong workspace pattern (#322)', async () => {
    const source = ':: StoryVariables\n:: Start\n{pr';
    const dir = makeTempWorkspace({
      'package.json': JSON.stringify({ private: true, workspaces: ['a'.repeat(66_000)] }),
      'story.tw': source,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, source);
    const items = await session.conn.sendRequest('textDocument/completion', {
      textDocument: { uri }, position: { line: 2, character: 3 },
    }) as CompletionItem[];
    expect(items.map(item => item.label)).toContain('print');
    expect(session.log()).toContain('workspace initialized');
  });

  it('advertises and handles the slash trigger for macro closers (#709)', async () => {
    const source = ':: StoryVariables\n:: Start\n{if true}\n{/';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': source });
    const session = await startLsp(dir);
    expect(session.capabilities.completionProvider?.triggerCharacters).toContain('/');
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, source);
    const items = await session.conn.sendRequest<CompletionItem[]>('textDocument/completion', {
      textDocument: { uri }, position: { line: 3, character: 2 },
      context: { triggerKind: CompletionTriggerKind.TriggerCharacter, triggerCharacter: '/' },
    });
    expect(items.map(item => item.label)).toContain('{/if}');
  });

  it('publishes diagnostics within the response bound for a 12 KB unmatched link target (#320)', async () => {
    const source = ':: StoryVariables\n:: Start\n[[go->' + '{$x'.repeat(4000) + ']]';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': source });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, source);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP300'));
    expect(codesOf(diagnostics)).toEqual(['SP300']);
  });

  it.each([false, true])('executes a deferred link fix in its story scope (draft=%s, #321, #630)', async draft => {
    const source = ':: StoryVariables\n:: Target\n{print 1}\n:: Start\n' + '[[Targte]]'.repeat(800);
    const dir = makeTempWorkspace(draft ? {
      'twee-ts.config.json': '{"sources":["story.tw"]}',
      'story.tw': ':: StoryData\n{"format":"SugarCube"}\n:: Start\n',
    } : { 'package.json': '{}', 'story.tw': source });
    const session = await startLsp(dir, {}, { workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } } });
    const uri = draft ? 'untitled:Draft' : uriFor(dir, 'story.tw');
    await didOpen(session, uri, source);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP300'));
    const actionsRequest = session.conn.sendRequest('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics.at(-1)!.range, context: { diagnostics },
    }) as Promise<import('vscode-languageserver').CodeAction[]>;
    const hoverRequest = session.conn.sendRequest('textDocument/hover', {
      textDocument: { uri }, position: { line: 2, character: 3 },
    });
    const [actions, hover] = await Promise.all([actionsRequest, hoverRequest]);
    expect(actions).toHaveLength(1600);
    expect(hover).not.toBeNull();
    const selected = actions.findLast(action => action.title === "Change to 'Target'" && action.command)!;
    expect(selected).toBeDefined();
    expect(selected.edit).toBeUndefined();
    let applied: import('vscode-languageserver').WorkspaceEdit | undefined;
    session.conn.onRequest('workspace/applyEdit', (params: { edit: import('vscode-languageserver').WorkspaceEdit }) => {
      applied = params.edit;
      return { applied: true };
    });
    await session.conn.sendRequest('workspace/executeCommand', selected.command!);
    expect(applied?.documentChanges).toHaveLength(1);
    const change = applied!.documentChanges![0] as import('vscode-languageserver').TextDocumentEdit;
    expect(change.textDocument).toEqual({ uri, version: 1 });
    const rewritten = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, source), change.edits);
    expect(rewritten).toBe(source.slice(0, -10) + '[[Target]]');
    const mark = session.publishes.length;
    await didChangeFull(session, uri, 2, rewritten);
    const remaining = await session.waitForDiagnostics(uri, hasCode('SP300'), mark);
    expect(remaining.filter(d => d.code === 'SP300')).toHaveLength(799);
  });

  it.each([false, true])('negotiates code action literals and server-applied commands (applyEdit=%s, #692)', async applyEdit => {
    const story = ':: StoryVariables\n:: Start\n[[Hlal]]\n:: Hall\n';
    const dir = makeTempWorkspace({ 'story.tw': story });
    const uri = uriFor(dir, 'story.tw');
    const legacy = await startLsp(dir, {}, { textDocument: undefined, ...(applyEdit ? { workspace: { applyEdit } } : {}) });
    expect(legacy.capabilities.codeActionProvider).toBe(true);
    expect(legacy.capabilities.executeCommandProvider?.commands).toEqual(applyEdit ? ['spindle.applyCodeAction'] : undefined);
    const modern = await startLsp(dir);
    expect(modern.capabilities.codeActionProvider).toEqual({ codeActionKinds: ['quickfix'] });
    const actions = async (session: LspSession) => {
      await didOpen(session, uri, story);
      const [diagnostic] = await session.waitForDiagnostics(uri, hasCode('SP300'));
      return session.conn.sendRequest<Array<Command | CodeAction>>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostic.range,
        context: { diagnostics: [session === legacy ? { ...diagnostic, data: undefined } : diagnostic] },
      });
    };
    const title = "Change to 'Hall'";
    expect(await actions(modern)).toContainEqual(expect.objectContaining({ title, kind: 'quickfix', edit: expect.any(Object) }));
    const commands = await actions(legacy);
    if (!applyEdit) {
      expect(commands).toEqual([]);
      return;
    }
    const command = commands.find(candidate => candidate.title === title);
    expect(command).toEqual({ title, command: 'spindle.applyCodeAction', arguments: expect.any(Array) });
    const edits: WorkspaceEdit[] = [];
    legacy.conn.onRequest('workspace/applyEdit', ({ edit }: { edit: WorkspaceEdit }) => {
      edits.push(edit);
      return { applied: true };
    });
    await legacy.conn.sendRequest('workspace/executeCommand', command);
    expect(edits).toHaveLength(1);
    const fixed = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, story), edits[0].changes![uri]);
    expect(fixed).toBe(story.replace('Hlal', 'Hall'));
    await didChangeFull(legacy, uri, 2, fixed);
    await legacy.conn.sendRequest('workspace/executeCommand', command);
    expect(edits).toHaveLength(1);
  });

  it.each([false, true])('recovers diagnostic data for literal actions (applyEdit=%s, #697)', async applyEdit => {
    const story = ':: StoryVariables\n:: Start\n[[Hlal]]\n:: Hall\n';
    const dir = makeTempWorkspace({ 'story.tw': story });
    const uri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir, {}, {
      textDocument: {
        codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ['quickfix'] } } },
        publishDiagnostics: { dataSupport: false },
      },
      workspace: { applyEdit },
    });
    await didOpen(session, uri, story);
    const [published] = await session.waitForDiagnostics(uri, hasCode('SP300'));
    const { data, ...diagnostic } = published;
    expect(data).toBeDefined();
    const actions = (candidate: LspDiagnostic) => session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: candidate.range, context: { diagnostics: [candidate] },
    });
    expect(await actions(diagnostic)).toEqual(["Change to 'Hall'", "Create passage 'Hlal'"].map(title =>
      expect.objectContaining({ title, kind: 'quickfix', edit: expect.any(Object), diagnostics: [diagnostic] })));
    expect(await actions({ ...diagnostic, message: 'Stale message' })).toEqual([]);
    expect(await actions({ ...diagnostic, range: { ...diagnostic.range, start: { line: 2, character: 0 } } })).toEqual([]);
  });

  it.each([undefined, false])('returns navigable flat document symbols (hierarchical=%s, #691)', async hierarchical => {
    const story = ':: StoryVariables\n$coins = 1\n:: Start\n:: Widgets [widget]\n{widget "card"}Card{/widget}\n';
    const dir = makeTempWorkspace({ 'story.tw': story });
    const session = await startLsp(dir, {}, { textDocument: {
      documentSymbol: { hierarchicalDocumentSymbolSupport: hierarchical },
    } });
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const symbols = await session.conn.sendRequest<SymbolInformation[]>('textDocument/documentSymbol', { textDocument: { uri } });
    expect(symbols.map(({ name, containerName, location }) => [name, containerName, location.uri, location.range.start.line])).toEqual([
      ['StoryVariables', undefined, uri, 0],
      ['$coins', 'StoryVariables', uri, 1],
      ['Start', undefined, uri, 2],
      ['Widgets', undefined, uri, 3],
      ['card', 'Widgets', uri, 4],
    ]);
  });

  it.each([false, true])('outlines only effective transient declarations (hierarchical=%s, #699)', async hierarchical => {
    const story = ':: StoryTransients\n%superseded = 1\n:: StoryTransients\n%scratch = 2\n:: Start\n';
    const dir = makeTempWorkspace({ 'story.tw': story });
    const uri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir, {}, { textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: hierarchical } } });
    await didOpen(session, uri, story);
    const symbols = () => session.conn.sendRequest<(DocumentSymbol | SymbolInformation)[]>('textDocument/documentSymbol', { textDocument: { uri } });
    const declarations = async () => (await symbols()).flatMap(symbol => 'location' in symbol
      ? [{ name: symbol.name, parent: symbol.containerName, range: symbol.location.range }]
      : (symbol.children ?? []).map(child => ({ name: child.name, parent: symbol.name, range: child.selectionRange })))
      .filter(symbol => symbol.name.startsWith('%'));
    expect(await declarations()).toEqual([{
      name: '%scratch', parent: 'StoryTransients', range: { start: { line: 3, character: 0 }, end: { line: 3, character: 8 } },
    }]);
    await didChangeFull(session, uri, 2, ':: StoryTransients [Twine.private]\n%omitted = 3\n:: Start\n');
    expect(await declarations()).toEqual([]);
  });

  it.each([undefined, null])('honors legacy rootPath only when rootUri is absent (%s, #698)', async rootUri => {
    const dir = makeTempWorkspace({ 'story.tw': ':: Hall\n' });
    mkdirSync(join(dir, 'chapters'));
    const source = ':: Start\n[[Hall]]\n';
    writeFileSync(join(dir, 'chapters', 'chapter.tw'), source);
    const uri = uriFor(dir, 'chapters/chapter.tw');
    const session = await startLsp({ rootPath: dir, rootUri });
    await didOpen(session, uri, source);
    const definition = await session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri }, position: { line: 1, character: 4 },
    });
    if (rootUri === undefined) expect(definition).toMatchObject({ uri: uriFor(dir, 'story.tw') });
    else expect(definition).toBeNull();
  });

  it('enables editor features after ingesting a file above the argument limit and deleting it (#255)', async () => {
    const source = Array.from({ length: 140_000 }, (_, i) => `:: P${i}\n`).join('');
    const dir = makeTempWorkspace({ 'package.json': '{}', 'large.tw': source });
    const session = await startLsp(dir, { disabledPlugins: ['diagnostics'] });
    const uri = uriFor(dir, 'editor.tw');
    await didOpen(session, uri, ':: Start\n{pr');
    const complete = () => session.conn.sendRequest('textDocument/completion', {
      textDocument: { uri }, position: { line: 1, character: 3 },
    }) as Promise<CompletionItem[] | null>;
    expect((await complete())?.map(item => item.label)).toContain('print');
    expect(session.log()).toContain('workspace initialized');
    expect(session.log()).not.toContain('workspace scan failed');
    unlinkSync(join(dir, 'large.tw'));
    await watchedFileChanged(session, uriFor(dir, 'large.tw'), 3);
    expect((await complete())?.map(item => item.label)).toContain('print');
  });

  it('protects foreign-format files when formatting immediately after the handshake (#195)', async () => {
    const text = ':: Start\n<<print `a\n   b`>>\n';
    const dir = makeTempWorkspace({
      'package.json': '{}', 'meta.tw': ':: StoryData\n{"format":"SugarCube"}\n', 'story.tw': text,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, text);
    const params = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } };
    expect(await session.conn.sendRequest('textDocument/formatting', params)).toBeNull();
    expect(session.log()).toContain('workspace initialized');
    // Once the scan has finished the same protection applies.
    expect(await session.conn.sendRequest('textDocument/formatting', params)).toBeNull();
    expect(readFileSync(join(dir, 'story.tw'), 'utf8')).toBe(text);
  });

  it('publishes compiler-fatal Twee header diagnostics and clears them on repair (#197)', async () => {
    const text = ':: StoryVariables\r\n:: Start\r\nhello\r\n:: Broken [\r\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': text });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, text);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP002'));
    expect(diagnostics.find(d => d.code === 'SP002')).toMatchObject({
      severity: 1, range: { start: { line: 3, character: 0 }, end: { line: 3, character: 11 } },
      message: expect.stringContaining('unterminated tag block'),
    });
    const from = session.publishes.length;
    await didChangeFull(session, uri, 2, text.replace(':: Broken [', ':: Fixed'));
    await session.waitForDiagnostics(uri, lacksCode('SP002'), from);
  });

  it.each([
    ['{"format":"Spindle","start":"Hall"}', 'SP004'],
  ])('publishes and clears missing entry errors over stdio: %s (#201)', async (data, code) => {
    const text = `:: StoryData\r\n${data}\r\n:: StoryVariables\r\n:: Start\r\nhello`;
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': text });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, text);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode(code));
    expect(diagnostics.find(d => d.code === code)).toMatchObject({
      severity: 1, range: { start: { line: 0, character: 3 }, end: { line: 0, character: 12 } },
    });
    const from = session.publishes.length;
    await didChangeFull(session, uri, 2, text.replace(data, '{"format":"Spindle","start":"Start"}'));
    await session.waitForDiagnostics(uri, d => d.length === 0, from);
  });

  it('republishes StoryData diagnostics when a cross-file entry is deleted and restored (#201)', async () => {
    const text = ':: StoryData\n{"format":"Spindle","start":"Hall"}\n:: StoryVariables\n';
    const target = ':: Hall\nhello';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'meta.tw': text, 'target.tw': target });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'meta.tw');
    const targetUri = uriFor(dir, 'target.tw');
    await didOpen(session, uri, text);
    await didOpen(session, targetUri, target);
    await session.waitForDiagnostics(uri, d => d.length === 0);
    let from = session.publishes.length;
    await didChangeFull(session, targetUri, 2, ':: Other\nhello');
    await session.waitForDiagnostics(uri, hasCode('SP004'), from);
    from = session.publishes.length;
    await didChangeFull(session, targetUri, 3, target);
    await session.waitForDiagnostics(uri, d => d.length === 0, from);
  });

  it.each([
    ['{"format":"Spindle","start":42}', 'SP003'],
    ['{"format":"Spindle","start":"StoryData"}', 'SP004'],
  ])('publishes and clears compiler metadata/entry errors: %s (#200, #208)', async (data, code) => {
    const text = `:: StoryData\r\n${data}\r\n:: StoryVariables\r\n:: Start\r\nhello`;
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': text });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, text);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode(code));
    expect(diagnostics.find(d => d.code === code)?.severity).toBe(1);
    const from = session.publishes.length;
    await didChangeFull(session, uri, 2, text.replace(data, '{"format":"Spindle"}'));
    await session.waitForDiagnostics(uri, d => d.length === 0, from);
  });

  it.each([
    ['{prnit "hello"}', 'SP100', "Change to '{print}'"],
    ['{if true}hello', 'SP101', 'Insert {/if}'],
  ])('revalidates quick fixes after edits before publication: %s (#228)', async (body, code, title) => {
    const text = `:: StoryVariables\n:: Start\n${body}`;
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': text });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, text);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode(code))).find(d => d.code === code)!;
    const request = (diagnostics: LspDiagnostic[]) => session.conn.sendRequest('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
    }) as Promise<Array<{ title: string; edit: { changes: Record<string, Array<{ range: LspDiagnostic['range']; newText: string }>> } }>>;
    const actions = await request([diagnostic]);
    const fix = actions.find(action => action.title === title)!;
    expect(fix).toBeDefined();
    const applied = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, text), fix.edit.changes[uri]);
    expect(applied).toContain(code === 'SP100' ? '{print "hello"}' : '{if true}hello{/if}');
    const changed = text.replace(body, `prefix ${body}`);
    await didChangeFull(session, uri, 2, changed);
    // The editor may shift the outer range while leaving opaque data intact.
    const shifted = { ...diagnostic, range: {
      start: { ...diagnostic.range.start, character: diagnostic.range.start.character + 7 },
      end: { ...diagnostic.range.end, character: diagnostic.range.end.character + 7 },
    } };
    for (const stale of [diagnostic, shifted]) {
      expect(await request([stale])).toEqual([]);
    }
    const from = session.publishes.length;
    await didChangeFull(session, uri, 3, changed + '\n');
    const fresh = (await session.waitForDiagnostics(uri, hasCode(code), from)).find(d => d.code === code)!;
    expect((await request([fresh])).map(action => action.title)).toContain(title);
  });

  it('only returns passage creation when the requested action kinds admit quick fixes (#657)', async () => {
    const text = ':: StoryVariables\n:: Start\n[[Missing]]\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': text });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, text);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode('SP300'))).find(d => d.code === 'SP300')!;
    const request = (only?: string[]) => session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic], only },
    });
    for (const only of [['source.fixAll'], ['quickfix.spindle'], []]) {
      expect(await request(only)).toEqual([]);
    }
    for (const only of [undefined, ['quickfix'], ['source.fixAll', 'quickfix'], ['']]) {
      expect(await request(only)).toContainEqual(expect.objectContaining({
        title: "Create passage 'Missing'", kind: 'quickfix', edit: expect.any(Object),
      }));
    }
  });

  it('includes unopened references in an immediate rename and preserves the open buffer (#195)', async () => {
    const dir = makeTempWorkspace({
      'package.json': '{}', 'declarations.tw': ':: StoryVariables\n$disk = 1\n', 'start.tw': ':: Start\n{$x}\n',
    });
    const declaration = ':: StoryVariables\n$x = 2\n';
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'declarations.tw');
    await didOpen(session, uri, declaration);
    const params = { textDocument: { uri }, position: { line: 1, character: 1 }, newName: 'y' };
    const result = await session.conn.sendRequest('textDocument/rename', params) as {
      changes: Record<string, Array<{ range: import('../../src/core/types.js').Range; newText: string }>>;
    };
    const usageUri = uriFor(dir, 'start.tw');
    expect(Object.keys(result.changes).sort()).toEqual([uri, usageUri].sort());
    expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, declaration), result.changes[uri]))
      .toBe(':: StoryVariables\n$y = 2\n');
    expect(TextDocument.applyEdits(TextDocument.create(usageUri, 'twee', 1, ':: Start\n{$x}\n'), result.changes[usageUri]))
      .toBe(':: Start\n{$y}\n');
    expect(await session.conn.sendRequest('textDocument/rename', params)).toEqual(result);
  });

  it.each([false, true])('rejects rename after a closed target changes on disk (versioned edits: %s, #702)', async documentChanges => {
    const text = ':: Start\n[[Hall]]\n';
    const chapter = ':: Hall\nHello\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': text, 'chapter.tw': chapter });
    const session = await startLsp(dir, {}, { workspace: { workspaceEdit: { documentChanges } } });
    const uri = uriFor(dir, 'story.tw');
    const chapterUri = uriFor(dir, 'chapter.tw');
    await didOpen(session, uri, text);
    const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 1, character: 3 }, newName: 'Garden',
    });
    expect(JSON.stringify(await rename())).toContain(chapterUri);
    const moved = ':: Other\nBefore\n' + chapter;
    writeFileSync(join(dir, 'chapter.tw'), moved);
    await expect(rename()).rejects.toThrow(`Cannot rename: ${chapterUri} changed or could not be read.`);

    await didOpen(session, chapterUri, moved);
    const edit = await rename();
    const documentEdit = edit.documentChanges?.find(change => 'textDocument' in change && change.textDocument.uri === chapterUri);
    const changes = documentEdit && 'edits' in documentEdit ? documentEdit.edits : edit.changes?.[chapterUri];
    expect(changes).toBeDefined();
    expect(TextDocument.applyEdits(TextDocument.create(chapterUri, 'twee', 1, moved), changes!))
      .toBe(':: Other\nBefore\n:: Garden\nHello\n');
  });

  it.each(['[[Hall]]\n', ':: Garden\n'])('rejects rename when a closed source gains %j (#706)', async addition => {
    const story = ':: Start\n[[Hall]]\n:: Hall\n';
    const other = ':: Other\nHello\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story, 'other.tw': other });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const otherUri = uriFor(dir, 'other.tw');
    await didOpen(session, uri, story);
    const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 1, character: 3 }, newName: 'Garden',
    });
    expect(Object.keys((await rename()).changes!)).toEqual([uri]);
    writeFileSync(join(dir, 'other.tw'), other + addition);
    await expect(rename()).rejects.toThrow(`Cannot rename: ${otherUri} changed or could not be read.`);
  });

  it.each([
    ['new-chapter.tw', ':: New Chapter\n[[Hall]]\n', undefined, /new-chapter\.tw.*not been indexed/],
    ['new-chapter.tw', ':: New Chapter\n[[Hall]]\n', '{"sources":["."]}', /compiler project or its inputs changed/],
    ['base.html', '<tw-storydata name="Imported" format="Spindle" startnode="1">'
      + '<tw-passagedata pid="1" name="Library">[[Hall]]</tw-passagedata></tw-storydata>',
    '{"sources":["base.html","story.tw"]}', /compiler project or its inputs changed/],
    ['twee-ts.config.json', '{"sources":["story.tw"],"startPassage":"Hall"}',
      '{"sources":["story.tw"]}', /compiler project or its inputs changed/],
  ])('rejects rename after an unreported change to %s (#711, #714, #715)', async (file, updated, config, error) => {
    const story = ':: Start\n:: Hall\n';
    const dir = makeTempWorkspace({
      'package.json': '{}', 'story.tw': story,
      ...(config && { 'twee-ts.config.json': config }),
      ...(file === 'base.html' && { 'base.html': updated.replace('[[Hall]]', 'Quiet') }),
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 1, character: 4 }, newName: 'Garden',
    });
    expect(Object.keys((await rename()).changes!)).toEqual([uri]);
    writeFileSync(join(dir, file), updated);
    await expect(rename()).rejects.toThrow(error);
  });

  it.each(['schema change', 'precedence change'])('checks a macro config %s before renaming passage references (#719)', async change => {
    const story = ':: Start\n{show "Hall"}\n:: Hall\n';
    const config = 'spindle.config.json';
    const stringMacro = { parameters: ['string'] };
    const passageMacro = { parameters: ['passage'] };
    const configText = (macros: object) => JSON.stringify({ macros });
    const initial = change === 'schema change' ? { show: stringMacro } : { SHOW: passageMacro, show: stringMacro };
    const updated = change === 'schema change' ? { show: passageMacro } : { show: stringMacro, SHOW: passageMacro };
    const dir = makeTempWorkspace({ 'story.tw': story, [config]: configText(initial) });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const rename = async () => {
      const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
        textDocument: { uri }, position: { line: 2, character: 4 }, newName: 'Garden',
      });
      return TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, story), edit.changes![uri]);
    };
    expect(await rename()).toBe(':: Start\n{show "Hall"}\n:: Garden\n');
    writeFileSync(join(dir, config), configText(updated));
    await expect(rename()).rejects.toThrow('The macro configuration changed');
    await watchedFileChanged(session, uriFor(dir, config), 2);
    expect(await rename()).toBe(':: Start\n{show "Garden"}\n:: Garden\n');
  });

  it.each(['literal', 'command'])('checks closed destinations for a %s passage creation quick fix (#720)', async mode => {
    const story = ':: Start\n[[Lobby]]\n';
    const other = ':: Other\nHello\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'z.tw': story, 'a.tw': other });
    const session = await startLsp(dir, {}, mode === 'command' ? { textDocument: {}, workspace: { applyEdit: true } } : {});
    const uri = uriFor(dir, 'z.tw');
    await didOpen(session, uri, story);
    const [diagnostic] = await session.waitForDiagnostics(uri, hasCode('SP300'));
    const actions = () => session.conn.sendRequest<Array<CodeAction | NonNullable<CodeAction['command']>>>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    const creation = (await actions()).find(action => action.title === "Create passage 'Lobby'");
    expect(creation).toBeDefined();
    writeFileSync(join(dir, 'a.tw'), other + ':: Lobby\nAuthored body\n');
    expect(await actions()).toEqual([]);
    if (mode === 'literal') {
      expect(creation).toMatchObject({ edit: { changes: { [uri]: expect.any(Array) } } });
      return;
    }

    const edits: WorkspaceEdit[] = [];
    session.conn.onRequest('workspace/applyEdit', ({ edit }: { edit: WorkspaceEdit }) => {
      edits.push(edit);
      return { applied: true };
    });
    await session.conn.sendRequest('workspace/executeCommand', creation);
    expect(edits).toEqual([]);

    writeFileSync(join(dir, 'a.tw'), other);
    await session.conn.sendRequest('workspace/executeCommand', creation);
    expect(edits[0]?.changes?.[uri]).toEqual([expect.objectContaining({ newText: expect.stringContaining(':: Lobby') })]);
  });

  it.each([
    ['SP202', 'Create StoryVariables passage', '', ':: StoryVariables\n$score = 1\n'],
    ['SP300', "Change to 'Hall'", ':: StoryVariables\n:: Hall\n', ':: StoryVariables\n:: Hall\n:: Hal\n'],
    ['SP300', "Change to 'Hall'", ':: StoryVariables\n:: Hall\n', ':: StoryVariables\n:: Attic\n'],
  ])('rechecks %s quick fix %s when a closed source is saved (#724, #727)', async (code, title, before, after) => {
    const story = ':: StoryData\n{"format":"Spindle"}\n:: Start\n[[Hal]]\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'z.tw': story, ...(before && { 'a.tw': before }) });
    const source = join(dir, 'a.tw');
    for (const commands of [false, true]) {
      const session = await startLsp(dir, {}, commands ? { textDocument: {}, workspace: { applyEdit: true } } : {});
      const uri = uriFor(dir, 'z.tw');
      await didOpen(session, uri, story);
      const diagnostic = (await session.waitForDiagnostics(uri, hasCode(code))).find(item => item.code === code)!;
      const actions = () => session.conn.sendRequest<Array<CodeAction | NonNullable<CodeAction['command']>>>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
      });
      const offered = (await actions()).find(action => action.title === title);
      expect(offered).toBeDefined();
      writeFileSync(source, after);
      expect((await actions()).map(action => action.title)).not.toContain(title);
      if (commands) {
        const applyEdit = vi.fn(() => ({ applied: true }));
        session.conn.onRequest('workspace/applyEdit', applyEdit);
        await session.conn.sendRequest('workspace/executeCommand', offered!);
        expect(applyEdit).not.toHaveBeenCalled();
      }
      if (before) writeFileSync(source, before);
      else unlinkSync(source);
    }
  });

  it('discards quick fixes when StoryData changes during the passage creation check (#720)', async () => {
    const story = ':: Start\n[[Hlal]]\n:: Hall\n';
    const metadata = ':: StoryData\n{"format":"Spindle"}\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story, 'metadata.tw': metadata });
    const armed = join(dir, 'scan-armed');
    const ready = join(dir, 'scan-ready');
    const release = join(dir, 'scan-release');
    const preload = join(dir, 'pause.mjs');
    writeFileSync(preload, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { setTimeout } from 'node:timers/promises';
      const { readdir, existsSync, writeFileSync } = fs;
      fs.readdir = async (path, ...args) => {
        if (path === ${JSON.stringify(dir)} && existsSync(${JSON.stringify(armed)})) {
          writeFileSync(${JSON.stringify(ready)}, '');
          while (!existsSync(${JSON.stringify(release)})) await setTimeout(10);
        }
        readdir(path, ...args);
      };
      syncBuiltinESMExports();
    `);
    const session = await startLsp(dir, {}, {}, undefined, ['--import', preload]);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode('SP300'))).find(item => item.code === 'SP300')!;
    const actions = () => session.conn.sendRequest<CodeAction[] | null>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    expect(await actions()).toContainEqual(expect.objectContaining({ title: "Change to 'Hall'" }));
    writeFileSync(armed, '');
    const pending = actions();
    try {
      await expect.poll(() => existsSync(ready), { timeout: 4000 }).toBe(true);
      const from = session.publishes.length;
      writeFileSync(join(dir, 'metadata.tw'), metadata.replace('Spindle', 'SugarCube'));
      await watchedFileChanged(session, uriFor(dir, 'metadata.tw'), 2);
      await session.waitForDiagnostics(uri, items => items.length === 0, from);
    } finally {
      writeFileSync(release, '');
      await pending;
    }
    expect(await pending).toBeNull();
  });

  it.each(['literal', 'command'])('checks closed source text for a %s quick fix (#716, #734)', async mode => {
    const story = ':: StoryVariables\n:: Start\n{prnit "hello"}\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story });
    const session = await startLsp(dir, {}, mode === 'command' ? { textDocument: {}, workspace: { applyEdit: true } } : {});
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const [diagnostic] = await session.waitForDiagnostics(uri, hasCode('SP100'));
    const actions = () => session.conn.sendRequest<Array<CodeAction | Command>>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    await didClose(session, uri);
    const offered = (await actions()).find(action => action.title === "Change to '{print}'");
    expect(offered).toBeDefined();
    if (mode === 'literal') expect(offered).toMatchObject({ edit: { changes: { [uri]: expect.any(Array) } } });
    const edits: WorkspaceEdit[] = [];
    session.conn.onRequest('workspace/applyEdit', ({ edit }: { edit: WorkspaceEdit }) => {
      edits.push(edit);
      return { applied: true };
    });
    if (mode === 'command') await session.conn.sendRequest('workspace/executeCommand', offered);
    expect(edits).toHaveLength(mode === 'command' ? 1 : 0);
    writeFileSync(join(dir, 'story.tw'), story.replace('{prnit', 'prefix {prnit'));
    expect(await actions()).toEqual([]);
    if (mode === 'command') await session.conn.sendRequest('workspace/executeCommand', offered);
    expect(edits).toHaveLength(mode === 'command' ? 1 : 0);
  });

  it.each(['literal', 'command'])('requires open editor coordinates for a BOM-prefixed JSON config (%s, #742)', async mode => {
    const story = ':: StoryVariables\n:: Start\n{exampleMacro}\n';
    const config = 'spindle.config.json';
    const json = '{"macros":{"existingMacro":{}}}';
    const dir = makeTempWorkspace({ 'story.tw': story, [config]: '\uFEFF' + json });
    const session = await startLsp(dir, {}, mode === 'command' ? { textDocument: {}, workspace: { applyEdit: true } } : {});
    const uri = uriFor(dir, 'story.tw');
    const configUri = uriFor(dir, config);
    await didOpen(session, uri, story);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode('SP100'))).find(item => item.code === 'SP100')!;
    const fix = async () => {
      const actions = await session.conn.sendRequest<Array<CodeAction | Command>>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
      });
      return actions.find(action => action.title === `Add 'exampleMacro' to ${config}`);
    };
    expect(await fix()).toBeUndefined();
    await didOpen(session, configUri, json, 'json');
    const offered = await fix();
    expect(offered).toBeDefined();

    let edit = (offered as CodeAction).edit;
    const applyEdit = vi.fn((params: { edit: WorkspaceEdit }) => {
      edit = params.edit;
      return { applied: true };
    });
    if (mode === 'command') {
      session.conn.onRequest('workspace/applyEdit', applyEdit);
      await session.conn.sendRequest('workspace/executeCommand', offered);
    }
    const result = TextDocument.applyEdits(TextDocument.create(configUri, 'json', 1, json), edit!.changes![configUri]);
    expect(JSON.parse(result).macros).toMatchObject({ existingMacro: {}, exampleMacro: expect.any(Object) });
    await didClose(session, configUri);
    if (mode === 'command') {
      applyEdit.mockClear();
      await session.conn.sendRequest('workspace/executeCommand', offered);
      expect(applyEdit).not.toHaveBeenCalled();
    }
  });

  it.each(['literal', 'command'])('checks saved macro configuration for a %s quick fix (#732)', async mode => {
    const story = ':: StoryVariables\n:: Start\n{box}\nHello\n';
    const config = 'spindle.config.json';
    const block = '{"macros":{"box":{"container":true}}}';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story, [config]: block });
    const session = await startLsp(dir, {}, mode === 'command' ? { textDocument: {}, workspace: { applyEdit: true } } : {});
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode('SP101'))).find(item => item.code === 'SP101')!;
    const actions = () => session.conn.sendRequest<Array<CodeAction | Command>>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    const offered = (await actions()).find(action => action.title === 'Insert {/box}');
    expect(offered).toBeDefined();
    writeFileSync(join(dir, config), block.replace('true', 'false'));
    expect(await actions()).toEqual([]);
    if (mode === 'command') {
      const applyEdit = vi.fn(() => ({ applied: true }));
      session.conn.onRequest('workspace/applyEdit', applyEdit);
      await session.conn.sendRequest('workspace/executeCommand', offered);
      expect(applyEdit).not.toHaveBeenCalled();
    }
  });

  it('withholds a declaration quick fix until the moved passage is indexed (#707)', async () => {
    const story = ':: Start\n{$missing}\n';
    const defaults = ':: StoryVariables\n$other = 0\n:: Unrelated\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story, 'defaults.tw': defaults });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const defaultsUri = uriFor(dir, 'defaults.tw');
    await didOpen(session, uri, story);
    const [diagnostic] = await session.waitForDiagnostics(uri, hasCode('SP200'));
    const declaration = async () => {
      const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
      });
      return actions.find(action => action.title === "Declare '$missing' in StoryVariables")?.edit?.changes?.[defaultsUri];
    };
    expect(await declaration()).toBeDefined();
    const moved = ':: New Intro\nBefore\n' + defaults;
    writeFileSync(join(dir, 'defaults.tw'), moved);
    expect(await declaration()).toBeUndefined();

    await didOpen(session, defaultsUri, moved);
    const edits = await declaration();
    expect(edits).toBeDefined();
    expect(TextDocument.applyEdits(TextDocument.create(defaultsUri, 'twee', 1, moved), edits!))
      .toBe(moved.replace(':: Unrelated', '$missing = 0\n:: Unrelated'));
  });

  it('refreshes a saved quick fix for a closed macro config and versions edits for an open one (#770)', async () => {
    const story = ':: StoryVariables\n:: Start\n{sparkle}\n';
    const config = 'spindle.config.json';
    const dir = makeTempWorkspace({ 'story.tw': story, [config]: '{"macros":{}}' });
    const session = await startLsp(dir, {}, { workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } } });
    const uri = uriFor(dir, 'story.tw');
    const configUri = uriFor(dir, config);
    await didOpen(session, uri, story);
    const [diagnostic] = await session.waitForDiagnostics(uri, hasCode('SP100'));
    const quickFix = async () => {
      const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
      });
      return actions.find(action => action.title === `Add 'sparkle' to ${config}`);
    };
    const offered = await quickFix();
    expect(offered?.command).toBeDefined();
    expect(offered?.edit).toBeUndefined();

    const updated = '{"unrelated":true,"macros":{}}';
    writeFileSync(join(dir, config), updated);
    await watchedFileChanged(session, configUri, 2);
    const applyEdit = vi.fn((_params: { edit: WorkspaceEdit }) => ({ applied: true }));
    session.conn.onRequest('workspace/applyEdit', applyEdit);
    await session.conn.sendRequest('workspace/executeCommand', offered!.command);
    expect(applyEdit).toHaveBeenCalledTimes(1);
    const [{ edit }] = applyEdit.mock.calls[0];
    const doc = TextDocument.create(configUri, 'json', 1, updated);
    const result = TextDocument.applyEdits(doc, edit.changes![configUri]);
    expect(JSON.parse(result)).toEqual({ unrelated: true, macros: { sparkle: expect.any(Object) } });

    await didOpen(session, configUri, updated, 'json');
    const open = await quickFix();
    expect(open?.command).toBeUndefined();
    expect(open?.edit?.documentChanges).toEqual([
      { textDocument: { uri: configUri, version: 1 }, edits: edit.changes![configUri] },
    ]);
  });

  it('recomputes a literal quick fix after its closed declaration passage moves (#766)', async () => {
    const story = ':: Start\n{$missing}\n';
    const defaults = ':: StoryVariables\n$other = 0\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story, 'defaults.tw': defaults });
    const session = await startLsp(dir, {}, { workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } } });
    const uri = uriFor(dir, 'story.tw');
    const defaultsUri = uriFor(dir, 'defaults.tw');
    await didOpen(session, uri, story);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode('SP200'))).find(item => item.code === 'SP200')!;
    const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    const offered = actions.find(action => action.title === "Declare '$missing' in StoryVariables");
    expect(offered?.command).toBeDefined();
    expect(offered?.edit).toBeUndefined();

    const applyEdit = vi.fn(({ edit }: { edit: WorkspaceEdit }) => {
      expect(Object.keys(edit.changes!)).toEqual([defaultsUri]);
      const text = readFileSync(join(dir, 'defaults.tw'), 'utf8');
      const updated = TextDocument.applyEdits(TextDocument.create(defaultsUri, 'twee', 0, text), edit.changes![defaultsUri]);
      writeFileSync(join(dir, 'defaults.tw'), updated);
      return { applied: true };
    });
    session.conn.onRequest('workspace/applyEdit', applyEdit);
    const moved = ':: Intro\nBefore\n' + defaults;
    writeFileSync(join(dir, 'defaults.tw'), moved);
    await session.conn.sendRequest('workspace/executeCommand', offered!.command);
    expect(applyEdit).not.toHaveBeenCalled();

    await watchedFileChanged(session, defaultsUri, 2);
    await expect.poll(() => documentSymbolNames(session, defaultsUri)).toEqual(['Intro', 'StoryVariables']);
    await session.conn.sendRequest('workspace/executeCommand', offered!.command);
    expect(applyEdit).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(dir, 'defaults.tw'), 'utf8')).toBe(moved + '$missing = 0\n');
    const mark = session.publishes.length;
    await watchedFileChanged(session, defaultsUri, 2);
    await session.waitForDiagnostics(uri, lacksCode('SP200'), mark);
  });

  it.each([
    ['SP200', '$', 'StoryVariables', 'literal'],
    ['SP203', '%', 'StoryTransients', 'command'],
  ])('rechecks the effective passage for a %s declaration (#743)', async (code, sigil, scope, mode) => {
    const story = `:: Start\n{${sigil}missing}\n`;
    const dir = makeTempWorkspace({
      'package.json': '{}',
      'a-defaults.tw': `:: ${scope}\n${sigil}kept = 1\n`,
      'start.tw': story,
      'z-defaults.tw': ':: Later\n',
    });
    const session = await startLsp(dir, {}, mode === 'command' ? { textDocument: {}, workspace: { applyEdit: true } } : {});
    const uri = uriFor(dir, 'start.tw');
    await didOpen(session, uri, story);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode(code))).find(item => item.code === code)!;
    const actions = () => session.conn.sendRequest<Array<CodeAction | Command>>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    const title = `Declare '${sigil}missing' in ${scope}`;
    const offered = (await actions()).find(action => action.title === title);
    expect(offered).toBeDefined();
    if (mode === 'literal') expect(offered).toMatchObject({ edit: { changes: { [uriFor(dir, 'a-defaults.tw')]: expect.any(Array) } } });
    writeFileSync(join(dir, 'z-defaults.tw'), `:: ${scope}\n${sigil}missing = 2\n`);
    expect(await actions()).toEqual([]);
    if (mode === 'command') {
      const applyEdit = vi.fn(() => ({ applied: true }));
      session.conn.onRequest('workspace/applyEdit', applyEdit);
      await session.conn.sendRequest('workspace/executeCommand', offered);
      expect(applyEdit).not.toHaveBeenCalled();
    }
  });

  it.each([
    [['plaintext'], 'plaintext', 'print (inline macro)'],
    [['plaintext', 'markdown'], 'plaintext', 'print (inline macro)'],
    [['markdown', 'plaintext'], 'markdown', '**print** _(inline macro)_'],
    [undefined, 'markdown', '**print** _(inline macro)_'],
  ])('renders hover with client formats %j (#704)', async (contentFormat, kind, heading) => {
    const text = ':: Start\n{print "Hello"}\n{if true}Hello{/if}\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': text });
    const session = await startLsp(dir, {}, { textDocument: { hover: { contentFormat } } });
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, text);
    const hoverAt = (line: number) => session.conn.sendRequest<Hover>('textDocument/hover', {
      textDocument: { uri }, position: { line, character: 2 },
    });
    const print = await hoverAt(1);
    expect(print).toMatchObject({
      contents: { kind, value: expect.stringContaining(heading) },
      range: { start: { line: 1, character: 1 }, end: { line: 1, character: 6 } },
    });
    const markdown = kind === 'markdown';
    expect(print.contents).toMatchObject({ value: expect.stringContaining(markdown ? 'Usage: `{print expression}`' : 'Usage: {print expression}') });
    expect((await hoverAt(2)).contents).toMatchObject({
      value: expect.stringContaining(markdown ? '\n```\n{if condition}' : '\n\n{if condition}'),
    });
  });

  it('versions open targets together in a workspace rename (#457)', async () => {
    const declaration = ':: StoryVariables\n$health = 10\n';
    const usage = ':: Start\n{$health}\n';
    const dir = makeTempWorkspace({
      'package.json': '{}', 'declarations.tw': declaration, 'start.tw': usage, 'other.tw': ':: Other\n{$health}\n',
    });
    const session = await startLsp(dir, {}, {
      workspace: { workspaceEdit: { documentChanges: true, failureHandling: 'textOnlyTransactional' } },
    });
    const uri = uriFor(dir, 'declarations.tw');
    const usageUri = uriFor(dir, 'start.tw');
    await didOpen(session, uri, declaration);
    await didOpen(session, usageUri, usage);
    const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 1, character: 1 }, newName: 'stamina',
    });
    const before = await rename();
    expect(before.changes).toBeUndefined();
    expect(before.documentChanges).toHaveLength(3);
    expect(before.documentChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ textDocument: { uri, version: 1 } }),
      expect.objectContaining({ textDocument: { uri: usageUri, version: 1 } }),
      expect.objectContaining({ textDocument: { uri: uriFor(dir, 'other.tw'), version: null } }),
    ]));

    const changedUsage = usage.replace('{$health}', 'Status: {$health}');
    await didChangeFull(session, usageUri, 2, changedUsage);
    const document = TextDocument.create(usageUri, 'twee', 2, changedUsage);
    const usageEdit = (edit: WorkspaceEdit) => edit.documentChanges?.find(
      (change): change is import('vscode-languageserver').TextDocumentEdit =>
        'textDocument' in change && change.textDocument.uri === usageUri,
    );
    expect(usageEdit(before)?.textDocument.version).not.toBe(document.version);
    const fresh = usageEdit(await rename())!;
    expect(fresh.textDocument.version).toBe(document.version);
    expect(TextDocument.applyEdits(document, fresh.edits)).toBe(':: Start\nStatus: {$stamina}\n');
  });

  it.each(['path', 'uri'])('loads project config and target versions with a workspaceRoot %s (#138)', async kind => {
    const dir = makeTempWorkspace({
      'package.json': JSON.stringify({ dependencies: { '@rohal12/spindle': '0.59.0' } }),
      'spindle.config.json': JSON.stringify({ macros: { custom: { description: 'Configured macro' } } }),
      'story.twee': ':: StoryVariables\n:: Start\n{custom}\n',
    });
    const installed = join(dir, 'node_modules/@rohal12/spindle');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'package.json'), '{"name":"@rohal12/spindle","version":"0.59.0"}');
    const session = await startLsp(dir, { workspaceRoot: kind === 'uri' ? pathToFileURL(dir).href : dir });
    const uri = uriFor(dir, 'story.twee');
    const diagnostics = await session.waitForDiagnostics(uri, () => true);
    expect(diagnostics.filter(d => d.code === 'SP100')).toEqual([]);
    expect(diagnostics.filter(d => d.code === 'SP001')).toHaveLength(1);
    const hover: any = await session.conn.sendRequest('textDocument/hover', {
      textDocument: { uri }, position: { line: 2, character: 3 },
    });
    expect(JSON.stringify(hover)).toContain('Configured macro');
  });

  it('keeps the server running and refreshes SP001 after dependency updates (#447 and #448)', async () => {
    const story = ':: StoryVariables\n:: Start\n{print "Hello"}\n';
    const dir = makeTempWorkspace({ 'story.tw': story });
    const manifest = join(dir, 'node_modules/@rohal12/spindle/package.json');
    mkdirSync(join(dir, 'node_modules/@rohal12/spindle'), { recursive: true });
    const install = (version: string) => writeFileSync(manifest, JSON.stringify({ version }));
    const declare = (version: string) => writeFileSync(join(dir, 'package.json'),
      JSON.stringify({ dependencies: { '@rohal12/spindle': version } }));
    declare('0.59.0');
    install('0.59.0');
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await session.waitForDiagnostics(uri, hasCode('SP001'));
    expect(await documentSymbolNames(session, uri)).toContain('Start');
    expect(session.warnings).toEqual([expect.stringContaining('0.59.0')]);

    const beforeUpgrade = session.publishes.length;
    declare('0.64.53');
    install('0.64.53');
    await watchedFileChanged(session, uriFor(dir, 'package.json'), 2);
    await session.waitForDiagnostics(uri, lacksCode('SP001'), beforeUpgrade);

    const beforeDowngrade = session.publishes.length;
    install('0.59.0');
    await watchedFileChanged(session, pathToFileURL(manifest).href, 2);
    await session.waitForDiagnostics(uri, hasCode('SP001'), beforeDowngrade);
  });

  it.each([
    { pinned: '0.59.0', installed: '0.64.106', warns: true },
    { pinned: '0.64.106', installed: '0.59.0', warns: false },
  ])('uses pinned Spindle $pinned for startup warnings with $installed installed (#756)', async ({ pinned, installed, warns }) => {
    const dir = makeTempWorkspace({
      'package.json': JSON.stringify({ dependencies: { '@rohal12/spindle': installed } }),
      'twee-ts.config.json': '{"sources":["story.tw"],"formatId":"pinned","formatPaths":["formats"]}',
      'story.tw': ':: StoryTitle\nPinned\n:: Start\n',
    });
    const folder = join(dir, 'formats/pinned');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'format.js'), `window.storyFormat(${JSON.stringify({
      name: 'Spindle', version: pinned, source: '<html><head></head><body>{{STORY_DATA}}</body></html>',
    })});`);
    const packageDir = join(dir, 'node_modules/@rohal12/spindle');
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ version: installed }));

    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await session.waitForDiagnostics(uri, () => true);
    expect(await documentSymbolNames(session, uri)).toContain('Start');
    expect(session.errors).toEqual([]);
    expect(session.latest(uri)?.some(diagnostic => diagnostic.code === 'SP001')).toBe(warns);
    expect(session.warnings).toEqual(warns ? [expect.stringContaining(`Spindle ${pinned} is older`)] : []);
  });

  it('tracks hoisted Spindle through sibling manifests with BOMs (#473, #474)', async () => {
    const story = ':: StoryVariables\n:: Start\n{print "Hello"}\n';
    const dir = makeTempWorkspace({ 'package.json': '\uFEFF{"workspaces":["packages/*"]}' });
    const root = join(dir, 'packages', 'a');
    const sibling = join(dir, 'packages', 'b');
    const installed = join(dir, 'node_modules', '@rohal12', 'spindle');
    for (const folder of [root, sibling, installed]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'story.tw'), story);
    writeFileSync(join(sibling, 'package.json'), '\uFEFF{"dependencies":{"@rohal12/spindle":"0.59.0"}}');
    writeFileSync(join(sibling, 'story.tw'), ':: StoryData\n{"format":"SugarCube"}\n');
    writeFileSync(join(installed, 'package.json'), '\uFEFF{"name":"@rohal12/spindle","version":"0.59.0"}');
    const session = await startLsp(root, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const uri = uriFor(root, 'story.tw');
    await session.waitForDiagnostics(uri, hasCode('SP001'));
    expect(session.watchers).toContainEqual({
      globPattern: { baseUri: pathToFileURL(dir).href, pattern: 'packages/*/package.json' },
    });
    const before = session.publishes.length;
    writeFileSync(join(sibling, 'package.json'), '{}');
    await watchedFileChanged(session, uriFor(sibling, 'package.json'), 2);
    await session.waitForDiagnostics(uri, lacksCode('SP001'), before);
    expect(await documentSymbolNames(session, uri)).toContain('Start');
  });

  it('refreshes compiler-selected context and aliases when the config changes (#468, #469)', async () => {
    const story = '::  Start\n{customHello}\n{unknownMacro}\n';
    const config = 'twee-ts.config.json';
    const dir = makeTempWorkspace({
      [config]: '{"sources":["src"],"tagAliases":{"library":"script"}}',
      'z-draft.tw': ':: StoryData\n{"format":"SugarCube"}\n',
    });
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'story.tw'), story);
    writeFileSync(join(dir, 'src', 'meta.tw'), ':: StoryData\n{"format":"Spindle"}\n');
    writeFileSync(join(dir, 'src', 'lib.tw'), ':: Code [library]\nStory.defineMacro({name:"customHello"});\n');
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'src/story.tw');
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(diagnostics.some(d => d.message.includes('unknownMacro'))).toBe(true);
    expect(diagnostics.some(d => d.message.includes('customHello'))).toBe(false);
    const format = () => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(await format()).toEqual([expect.objectContaining({ newText: story.replace('::  ', ':: ') })]);

    const draftUri = uriFor(dir, 'z-draft.tw');
    await didOpen(session, draftUri, ':: StoryData\n{"format":"SugarCube"}\n');
    expect(await format()).toEqual([expect.objectContaining({ newText: story.replace('::  ', ':: ') })]);

    const before = session.publishes.length;
    writeFileSync(join(dir, config), '{"sources":["src"]}');
    await watchedFileChanged(session, uriFor(dir, config), 2);
    await session.waitForDiagnostics(uri, items => items.some(d => d.message.includes('customHello')), before);

    const after = session.publishes.length;
    writeFileSync(join(dir, config), '{"sources":["src","z-draft.tw"]}');
    await watchedFileChanged(session, uriFor(dir, config), 2);
    await session.waitForDiagnostics(uri, items => items.length === 0, after);
    expect(await format()).toBeNull();

    const afterDraft = session.publishes.length;
    writeFileSync(join(dir, config), '{"sources":["src"]}');
    await watchedFileChanged(session, uriFor(dir, config), 2);
    await session.waitForDiagnostics(uri, hasCode('SP100'), afterDraft);
    expect(await format()).toEqual([expect.objectContaining({ newText: story.replace('::  ', ':: ') })]);
  });

  it.each(['Spindle', 'SugarCube'])('keeps Markdown examples and untitled StoryData out of the %s story (#521, #598)', async format => {
    const story = `:: StoryData\n{"format":"${format}"}\n::  Start\n`;
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}',
      'story.tw': story,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const formatting = () => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    const expected = format === 'Spindle'
      ? [expect.objectContaining({ newText: story.replace('::  ', ':: ') })] : null;
    expect(await formatting()).toEqual(expected);
    const readme = uriFor(dir, 'README.md');
    const example = `\`\`\`twee\n:: StoryData\n{"format":"${format === 'Spindle' ? 'SugarCube' : 'Spindle'}"}\n:: Example\n\`\`\`\n`;
    await didOpen(session, readme, example, 'markdown');
    expect(await formatting()).toEqual(expected);
    await didChangeFull(session, readme, 2, example.replace('Example', 'Edited'));
    expect(await formatting()).toEqual(expected);
    const draft = 'untitled:Draft';
    const draftText = ':: StoryVariables\n$local = 1\n:: Draft [widget]\n{widget "card"}Card{/widget}\n';
    await didOpen(session, draft, draftText);
    const symbols = () => session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' });
    const namesAt = (items: SymbolInformation[], source: string) => items
      .filter(symbol => symbol.location.uri === source).map(symbol => symbol.name).sort();
    const draftSymbols = await symbols();
    expect(namesAt(draftSymbols, draft)).toEqual(['$local', 'Draft', 'StoryVariables', 'card']);
    expect(namesAt(draftSymbols, uri)).toEqual(format === 'Spindle' ? ['Start', 'StoryData'] : []);
    await didChangeFull(session, draft, 2, `:: StoryData\n{"format":"${format === 'Spindle' ? 'SugarCube' : 'Spindle'}"}\n:: Draft\n`);
    expect(await formatting()).toEqual(expected);
    if (format === 'Spindle') {
      expect(namesAt(await symbols(), draft)).toEqual([]);
      const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
        textDocument: { uri }, position: { line: 2, character: 5 }, newName: 'Arrival',
      });
      expect(edit.changes?.[uri]).toContainEqual(expect.objectContaining({ newText: '"start":"Arrival",' }));
      expect(edit.changes?.[draft]).toBeUndefined();
    } else {
      expect(namesAt(await symbols(), draft)).toEqual(['Draft', 'StoryData']);
    }
  });

  it.each([
    { existing: true, linked: false }, { existing: false, linked: false }, { existing: false, linked: true },
  ])('excludes generated Twee at startup and on watcher events (#605, existing=$existing, linked=$linked)', async ({ existing, linked }) => {
    const story = '::  Start\n[[Hall]]\n:: Hall\n';
    const generated = ':: StoryData\n{"format":"SugarCube"}\n:: Hall\n';
    const outputPath = linked ? 'output/compiled.twee' : 'compiled.twee';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': JSON.stringify({ output: linked ? 'linked/compiled.twee' : outputPath }), 'story.tw': story,
    });
    if (linked) {
      mkdirSync(join(dir, 'output'));
      symlinkSync(join(dir, 'output'), join(dir, 'linked'), 'dir');
    }
    if (existing) writeFileSync(join(dir, outputPath), generated);
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const output = uriFor(dir, outputPath);
    await didOpen(session, uri, story);
    const verify = async () => {
      expect(await session.conn.sendRequest('textDocument/formatting', {
        textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
      })).toEqual([expect.objectContaining({ newText: story.replace('::  ', ':: ') })]);
      expect(await session.conn.sendRequest('textDocument/definition', {
        textDocument: { uri }, position: { line: 1, character: 3 },
      })).toMatchObject({ uri });
    };
    await verify();
    writeFileSync(join(dir, outputPath), generated + 'New output\n');
    await watchedFileChanged(session, output, existing ? 2 : 1);
    await verify();
    await didOpen(session, output, generated);
    await verify();
  });

  it('does not navigate or rename across the compiler story and an untitled draft (#606)', async () => {
    const story = ':: Start\n[[Hall]]\n:: Hall\n';
    const dir = makeTempWorkspace({ 'twee-ts.config.json': '{"sources":["story.tw"]}', 'story.tw': story });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const draft = 'untitled:Draft';
    await didOpen(session, uri, story);
    await didOpen(session, draft, story);
    const position = { line: 1, character: 3 };
    for (const target of [uri, draft]) {
      expect(await session.conn.sendRequest('textDocument/definition', {
        textDocument: { uri: target }, position,
      })).toMatchObject({ uri: target });
      const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
        textDocument: { uri: target }, position, newName: 'Atrium',
      });
      expect(Object.keys(edit.changes ?? {})).toEqual([target]);
      expect(edit.changes?.[target]).toHaveLength(2);
    }
    expect(await documentSymbolNames(session, draft)).toEqual(['Start', 'Hall']);
  });

  it('finds story and transient definitions in sibling sources and standalone drafts (#658)', async () => {
    const defaults = ':: StoryVariables\n$gold = 1\n:: StoryTransients\n%round = 2\n';
    const story = ':: Start\n{print $gold}\n{print %round}\n{print $missing}\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","defaults.tw"]}',
      'story.tw': story, 'defaults.tw': defaults,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const draft = 'untitled:Draft';
    await didOpen(session, uri, story);
    await didOpen(session, draft, defaults + story);
    for (const [source, target, lineOffset] of [[uri, uriFor(dir, 'defaults.tw'), 0], [draft, draft, 4]] as const) {
      const definition = (line: number) => session.conn.sendRequest<Location | null>('textDocument/definition', {
        textDocument: { uri: source }, position: { line: line + lineOffset, character: 9 },
      });
      for (const [use, declaration, length] of [[1, 1, 5], [2, 3, 6]]) {
        expect(await definition(use)).toEqual({
          uri: target, range: { start: { line: declaration, character: 0 }, end: { line: declaration, character: length } },
        });
      }
      expect(await definition(3)).toBeNull();
    }
  });

  it('resolves and renames a draft’s local widgets and variables in a compiler project (#606)', async () => {
    const story = ':: StoryVariables\n$target = 0\n:: Start\n';
    const dir = makeTempWorkspace({ 'twee-ts.config.json': '{"sources":["story.tw"]}', 'story.tw': story });
    const session = await startLsp(dir);
    const uri = 'untitled:Draft';
    const textDocument = { uri };
    await didOpen(session, uri, ':: StoryVariables\n$value = 1\n:: StoryInit\n{widget "card"}Card{/widget}\n:: Start\n{card}\n{$value}\n');
    const widget = { line: 5, character: 3 };
    expect(await session.conn.sendRequest('textDocument/definition', { textDocument, position: widget })).toMatchObject({ uri });
    for (const [position, newName] of [[widget, 'tile'], [{ line: 6, character: 4 }, 'target']] as const) {
      const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', { textDocument, position, newName });
      expect(Object.keys(edit.changes ?? {})).toEqual([uri]);
      expect(edit.changes?.[uri]).toHaveLength(2);
    }
  });

  it('uses draft passages for document links and target completion (#614)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}', 'story.tw': ':: Start\n:: CompilerOnly\n',
    });
    const session = await startLsp(dir);
    const uri = 'untitled:Draft';
    const textDocument = { uri };
    await didOpen(session, uri, ':: Start\n[[LocalOnly]]\n[[CompilerOnly]]\n:: LocalOnly\n');
    const links = await session.conn.sendRequest<DocumentLink[]>('textDocument/documentLink', { textDocument });
    expect(links.map(link => link.target)).toEqual([`${uri}#L4`, undefined]);
    const items = await session.conn.sendRequest<CompletionItem[]>('textDocument/completion', {
      textDocument, position: { line: 1, character: 2 },
    });
    expect(items.map(item => item.label).sort()).toEqual(['LocalOnly', 'Start']);
  });

  it.each([
    ['Spindle', 'SugarCube', false], ['SugarCube', 'Spindle', false],
    ['SugarCube', 'Spindle', true], ['Spindle', 'SugarCube', true],
  ])(
    'formats a %s compiler workspace draft according to its own %s StoryData (compiler Twee 2 mode=%s) (#620)',
    async (projectFormat, draftFormat, twee2Compat) => {
      const dir = makeTempWorkspace({
        'twee-ts.config.json': JSON.stringify({ sources: ['story.tw'], twee2Compat }),
        'story.tw': `:: StoryData\n{"format":"${projectFormat}"}\n:: Start\n`,
      });
      const session = await startLsp(dir);
      const uri = 'untitled:Draft';
      const text = `:: StoryData\n{"format":"${draftFormat}"}\n::  Draft\n`;
      await didOpen(session, uri, text);
      const params = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } };
      const requests = [
        session.conn.sendRequest<TextEdit[] | null>('textDocument/formatting', params),
        session.conn.sendRequest<TextEdit[] | null>('textDocument/rangeFormatting', {
          ...params, range: { start: { line: 2, character: 0 }, end: { line: 3, character: 0 } },
        }),
      ];
      for (const edits of await Promise.all(requests)) {
        if (draftFormat === 'SugarCube') expect(edits).toBeNull();
        else expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, text), edits!)).toBe(text.replace('::  ', ':: '));
      }
    },
  );

  it('validates each draft separately from the compiler story and other drafts (#621)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}',
      'story.tw': ':: Start\n[[Draft]]\n:: CompilerOnly\n',
    });
    const session = await startLsp(dir);
    await didOpen(session, 'untitled:Other', ':: OtherOnly\n');
    const uri = 'untitled:Draft';
    await didOpen(session, uri, ':: Draft\n{unknownmacro}\n[[CompilerOnly]] [[OtherOnly]] [[Local]]\n:: Local\n');
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(diagnostics.filter(d => d.code === 'SP300').map(d => d.message)).toEqual([
      expect.stringContaining('CompilerOnly'), expect.stringContaining('OtherOnly'),
    ]);
    await session.waitForDiagnostics(uriFor(dir, 'story.tw'), hasCode('SP300'));
    const beforeChange = session.publishes.length;
    await didChangeFull(session, uri, 2, ':: Draft\n[[Local]]\n:: Local\n');
    await session.waitForDiagnostics(uri, d => lacksCode('SP100')(d) && lacksCode('SP300')(d), beforeChange);
  });

  it('completes draft variables, fields and widgets using draft declarations (#622)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}',
      'story.tw': ':: StoryVariables\n$projectValue = 1\n$config = { projectField: 1 }\n'
        + ':: StoryInit\n{widget "projectCard"}Project{/widget}\n:: Start\n',
    });
    const session = await startLsp(dir);
    const uri = 'untitled:Draft';
    await didOpen(session, uri, ':: StoryVariables\n$draftValue = 1\n$config = { draftField: 1 }\n'
      + ':: StoryInit\n{widget "draftCard"}Draft{/widget}\n:: Draft\n{$\n:: Field\n{$config.\n:: Widget\n{');
    for (const [line, character, present, absent] of [
      [6, 2, '$draftValue', '$projectValue'],
      [8, 9, 'draftField', 'projectField'],
      [10, 1, 'draftCard', 'projectCard'],
    ] as const) {
      const items = await session.conn.sendRequest<CompletionItem[]>('textDocument/completion', {
        textDocument: { uri }, position: { line, character },
      });
      const labels = items.map(item => item.label);
      expect(labels).toContain(present);
      expect(labels).not.toContain(absent);
    }
  });

  it('offers declaration and passage quick fixes in the diagnostic document’s story (#630)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}',
      'story.tw': ':: StoryVariables\n$project = 1\n:: Start\n:: Hall\n',
    });
    const session = await startLsp(dir);
    const uri = 'untitled:Draft';
    const text = ':: StoryVariables\n$local = 1\n:: Start\n{print $missing}\n[[Hall]]\n';
    await didOpen(session, uri, text);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP200'));
    const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
    });
    const fixes = ["Declare '$missing' in StoryVariables", "Create passage 'Hall'"].map(title =>
      actions.find(action => action.title === title)?.edit?.changes);
    for (const fix of fixes) expect(Object.keys(fix ?? {})).toEqual([uri]);
    const applied = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, text), fixes.flatMap(fix => fix![uri]));
    const mark = session.publishes.length;
    await didChangeFull(session, uri, 2, applied);
    expect(await session.waitForDiagnostics(uri, () => true, mark)).toEqual([]);
  });

  it.each([
    ['Spindle', 'SugarCube', true], ['SugarCube', 'Spindle', true], ['Spindle', 'SugarCube', false],
  ])('routes requests for a %s story and a %s draft by document format (compiler sources=%s, #631, #634)',
    async (projectFormat, draftFormat, compilerSources) => {
      const story = (format: string) => `:: StoryData\n{"format":"${format}"}\n:: Start\n[[Hall]]\n:: Hall\n`;
      const files: Record<string, string> = { 'package.json': '{}', 'story.tw': story(projectFormat) };
      if (compilerSources) files['twee-ts.config.json'] = '{"sources":["story.tw"]}';
      const dir = makeTempWorkspace(files);
      const session = await startLsp(dir);
      const draft = 'untitled:Draft';
      await didOpen(session, draft, story(draftFormat));
      for (const [uri, format] of [[uriFor(dir, 'story.tw'), projectFormat], [draft, draftFormat]]) {
        const params = { textDocument: { uri }, position: { line: 3, character: 3 } };
        const [definition, references, edit, links] = await Promise.all([
          session.conn.sendRequest('textDocument/definition', params),
          session.conn.sendRequest('textDocument/references', { ...params, context: { includeDeclaration: true } }),
          session.conn.sendRequest<WorkspaceEdit | null>('textDocument/rename', { ...params, newName: 'Atrium' }),
          session.conn.sendRequest<DocumentLink[] | null>('textDocument/documentLink', { textDocument: { uri } }),
        ]);
        if (format === 'Spindle') {
          expect(definition).toMatchObject({ uri });
          expect(references).toEqual([expect.objectContaining({ uri }), expect.objectContaining({ uri })]);
          expect(Object.keys(edit?.changes ?? {})).toEqual([uri]);
          expect(links?.map(link => link.target)).toEqual([`${uri}#L5`]);
        } else {
          expect([definition, references, edit, links]).toEqual([null, null, null, null]);
        }
      }
    });

  it('uses each story’s declarations and reference counts for document features (#632)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}',
      'story.tw': ':: StoryVariables\n$value = { projectField: 1 }\n:: Start\n[[Hall]] [[Hall]]\n:: Hall\n',
    });
    const session = await startLsp(dir);
    const uri = 'untitled:Draft';
    const textDocument = { uri };
    await didOpen(session, uri, ':: StoryVariables\n$value = { draftField: 1 }\n:: Start\n{print $value.draftField} [[Hall]]\n:: Hall\n');
    const [symbols, hover, hints, draftLenses, projectLenses] = await Promise.all([
      session.conn.sendRequest<DocumentSymbol[]>('textDocument/documentSymbol', { textDocument }),
      session.conn.sendRequest<Hover>('textDocument/hover', { textDocument, position: { line: 3, character: 10 } }),
      session.conn.sendRequest<InlayHint[]>('textDocument/inlayHint', {
        textDocument, range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } },
      }),
      session.conn.sendRequest<CodeLens[]>('textDocument/codeLens', { textDocument }),
      session.conn.sendRequest<CodeLens[]>('textDocument/codeLens', { textDocument: { uri: uriFor(dir, 'story.tw') } }),
    ]);
    expect(symbols[0].children?.map(symbol => symbol.name)).toEqual(['$value']);
    expect(hover.contents).toMatchObject({ value: expect.stringContaining('Fields: `draftField`') });
    expect(hints.map(hint => hint.label)).toEqual([': object']);
    expect(draftLenses.find(lens => lens.range.start.line === 4)?.command?.title).toBe('1 reference');
    expect(projectLenses.find(lens => lens.range.start.line === 4)?.command?.title).toBe('2 references');
  });

  it('validates the compiler’s entry passage independently of a same-named draft passage (#633)', async () => {
    const story = ':: Lobby\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"],"startPassage":"Lobby"}',
      'story.tw': story,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await session.waitForDiagnostics(uri, lacksCode('SP004'));
    const mark = session.publishes.length;
    await didOpen(session, 'untitled:Draft', ':: Lobby [Twine.private]\n');
    expect(await session.waitForDiagnostics(uri, () => true, mark)).toEqual([]);
    await didOpen(session, uri, ':: Lobby [Twine.private]\n');
    await session.waitForDiagnostics(uri, hasCode('SP004'), mark);
  });

  it.each([false, true])('reports a runtime-special entry selected with compiler config=%s (#695)', async configured => {
    const config = { sources: ['story.tw'], startPassage: 'StoryInit' };
    const data = JSON.stringify({ ifid: '7E95B777-0E72-4603-AA57-049388D05756', format: 'Spindle', start: configured ? 'Start' : 'StoryInit' });
    const source = `:: StoryTitle\nSpecial Start\n:: StoryData\n${data}\n:: StoryVariables\n:: StoryInit\n:: Start\nHello\n`;
    const dir = makeTempWorkspace({
      'story.tw': source,
      ...(configured ? { 'twee-ts.config.json': JSON.stringify(config) } : {}),
    });
    const uri = uriFor(dir, 'story.tw');
    const compiled = await compile({
      sources: [{ filename: uri, content: source }], startPassage: configured ? config.startPassage : undefined,
      formatId: 'pkg', formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
      noRemote: true, useTweegoPath: false,
    });
    expect(compiled.diagnostics.filter(d => d.level === 'error')).toEqual([]);
    const message = 'Special passage "StoryInit" cannot be the story start.';
    await expect(openPlaySession({ html: compiled.output, trusted: true })).rejects.toThrow(message);
    const session = await startLsp(dir);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP004'));
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'SP004', message })]);
    const doc = TextDocument.create(uri, 'twee', 1, source);
    expect(doc.getText(diagnostics[0].range)).toBe(configured ? 'StoryInit' : 'StoryData');

    const check = () => captureStdout(() => runCheck(['--format', 'json', join(dir, 'story.tw')]));
    const failed = await check();
    expect(failed.exitCode).toBe(1);
    expect(failed.output).toContain('SP004');
    if (configured) writeFileSync(join(dir, 'twee-ts.config.json'), JSON.stringify({ ...config, startPassage: 'Start' }));
    else writeFileSync(join(dir, 'story.tw'), source.replace('"start":"StoryInit"', '"start":"Start"'));
    expect((await check()).exitCode).toBe(0);
  });

  it('isolates rename, diagnostics and formatting between rootless untitled drafts (#617)', async () => {
    const session = await startLsp(null);
    const first = 'untitled:First';
    const second = 'untitled:Second';
    const story = '::  Start\n[[Hall]]\n:: Hall\n';
    await didOpen(session, first, story);
    await didOpen(session, second, story + ':: Other\n{unknownmacro}\n');
    const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri: first }, position: { line: 1, character: 3 }, newName: 'Other',
    });
    expect(Object.keys(edit.changes ?? {})).toEqual([first]);
    expect(edit.changes?.[first]).toHaveLength(2);
    await session.waitForDiagnostics(second, hasCode('SP100'));
    await didChangeFull(session, second, 2, story + ':: StoryData\n{"format":"SugarCube"}\n');
    const format = (uri: string) => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(await format(second)).toBeNull();
    expect(await format(first)).toEqual([expect.objectContaining({ newText: story.replace('::  ', ':: ') })]);
    const beforeClose = session.publishes.length;
    await didClose(session, first);
    await session.waitForDiagnostics(first, items => items.length === 0, beforeClose);
  });

  it('scopes a rootless session to each file’s project and loads unopened StoryData (#607)', async () => {
    const story = '::  Start\n[[Hall]]\n:: Hall\n';
    const first = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story });
    const second = makeTempWorkspace({
      'package.json': '{}', 'story.tw': story, 'meta.tw': ':: StoryData\n{"format":"SugarCube"}\n',
    });
    const firstUri = uriFor(first, 'story.tw');
    const secondUri = uriFor(second, 'story.tw');
    const session = await startLsp(null);
    await didOpen(session, firstUri, story);
    await didOpen(session, secondUri, story);
    const format = (uri: string) => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(await format(secondUri)).toBeNull();
    expect(await format(firstUri)).toEqual([expect.objectContaining({ newText: story.replace('::  ', ':: ') })]);
    const meta = join(second, 'meta.tw');
    writeFileSync(meta, ':: StoryData\n{"format":"Spindle"}\n');
    await watchedFileChanged(session, uriFor(second, 'meta.tw'), 2);
    for (const uri of [firstUri, secondUri]) {
      const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
        textDocument: { uri }, position: { line: 1, character: 3 }, newName: 'Atrium',
      });
      expect(Object.keys(edit.changes ?? {})).toEqual([uri]);
      expect(edit.changes?.[uri]).toHaveLength(2);
    }
  });

  it.each([false, true])('limits completion and signature help to Twee buffers (compiler sources=%s, #660)', async compiler => {
    const prelude = '{if true}yes{/if}\n{i\n';
    const story = `${prelude}:: Start\n`;
    const script = 'const sample = `{if true`\nconst prefix = `{i`';
    const html = '<span title="{if true">A</span>\n<span title="{i">B</span>\n'
      + '<tw-storydata name="Imported" format="Spindle" startnode="1">'
      + '<tw-passagedata pid="1" name="Library">Books</tw-passagedata></tw-storydata>';
    const dir = makeTempWorkspace({
      'story.tw': story, 'macros.js': script, 'import.html': html,
      ...(compiler ? { 'twee-ts.config.json': '{"sources":["story.tw","macros.js","import.html"]}' } : {}),
    });
    const session = await startLsp(dir);
    const storyUri = uriFor(dir, 'story.tw');
    const scriptUri = uriFor(dir, 'macros.js');
    const draft = 'untitled:Draft';
    await didOpen(session, storyUri, story);
    await session.waitForDiagnostics(storyUri, () => true);
    await didOpen(session, scriptUri, script, 'javascript');
    await didOpen(session, draft, prelude);

    const help = (uri: string, text: string) => {
      const [signatureLine, completionLine] = text.split('\n');
      return Promise.all([
        session.conn.sendRequest('textDocument/signatureHelp', {
          textDocument: { uri }, position: { line: 0, character: signatureLine.indexOf('{if true') + '{if true'.length },
        }),
        session.conn.sendRequest<CompletionItem[]>('textDocument/completion', {
          textDocument: { uri }, position: { line: 1, character: completionLine.indexOf('{i') + '{i'.length },
        }),
      ]);
    };
    expect(await help(scriptUri, script)).toEqual([null, []]);
    if (compiler) {
      const imported = uriFor(dir, 'import.html');
      await didOpen(session, imported, html, 'html');
      expect(await help(imported, html)).toEqual([null, []]);
    }
    for (const uri of [storyUri, draft]) {
      const [signature, items] = await help(uri, prelude);
      expect(signature).toMatchObject({ signatures: [expect.objectContaining({ label: expect.stringContaining('{if ') })] });
      expect(items.map(item => item.label)).toContain('if');
    }
  });

  it('uses compiler-selected UTF-16 JavaScript on disk and prefers the editor buffer (#610)', async () => {
    const story = ':: StoryVariables\n:: Start\n{hello}\n';
    const macro = 'Story.defineMacro({name:"hello",render(){return "Hello";}});';
    const dir = makeTempWorkspace({ 'twee-ts.config.json': '{"sources":["story.tw","macro.js"]}', 'story.tw': story });
    writeFileSync(join(dir, 'macro.js'), '\uFEFF' + macro, 'utf16le');
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const script = uriFor(dir, 'macro.js');
    await didOpen(session, uri, story);
    await session.waitForDiagnostics(uri, lacksCode('SP100'));
    const opened = session.publishes.length;
    await didOpen(session, script, '', 'javascript');
    await session.waitForDiagnostics(uri, hasCode('SP100'), opened);
    const closed = session.publishes.length;
    await didClose(session, script);
    await session.waitForDiagnostics(uri, lacksCode('SP100'), closed);
  });

  it('uses an already open external compiler script in a rootless project (#607, #610)', async () => {
    const story = ':: StoryVariables\n:: Start\n{hello}\n';
    const outside = makeTempWorkspace({ 'package.json': '{}', 'macro.js': '' });
    const dir = makeTempWorkspace({
      'story.tw': story,
      'twee-ts.config.json': JSON.stringify({ sources: ['story.tw', join(outside, 'macro.js')] }),
    });
    const session = await startLsp(null);
    const script = uriFor(outside, 'macro.js');
    const uri = uriFor(dir, 'story.tw');
    const macro = 'Story.defineMacro({name:"hello",render(){return "Hello";}});';
    await didOpen(session, script, macro, 'javascript');
    await didOpen(session, uri, story);
    expect(await session.waitForDiagnostics(uri, () => true).then(items => items.map(item => item.code))).not.toContain('SP100');
    const beforeChange = session.publishes.length;
    await didChangeFull(session, script, 2, '');
    await session.waitForDiagnostics(uri, hasCode('SP100'), beforeChange);
    const beforeRestore = session.publishes.length;
    await didChangeFull(session, script, 3, macro);
    await session.waitForDiagnostics(uri, lacksCode('SP100'), beforeRestore);
    const beforeClose = session.publishes.length;
    await didClose(session, script);
    await session.waitForDiagnostics(uri, hasCode('SP100'), beforeClose);
  });

  it('uses the live script in a second project with automatic macro discovery (#646)', async () => {
    const story = ':: StoryVariables\n:: Start\n{hello}\n';
    const macro = 'Story.defineMacro({name:"hello",render(){return "Hello";}});';
    const automatic = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story, 'macro.js': '' });
    const compiler = makeTempWorkspace({
      'story.tw': story,
      'twee-ts.config.json': JSON.stringify({ sources: ['story.tw', join(automatic, 'macro.js')] }),
    });
    const session = await startLsp(null);
    const compiled = uriFor(compiler, 'story.tw');
    const discovered = uriFor(automatic, 'story.tw');
    const script = uriFor(automatic, 'macro.js');
    await didOpen(session, compiled, story);
    await documentSymbolNames(session, compiled);
    await didOpen(session, script, macro, 'javascript');
    await didOpen(session, discovered, story);
    for (const uri of [compiled, discovered]) {
      expect(await session.conn.sendRequest('textDocument/hover', {
        textDocument: { uri }, position: { line: 2, character: 2 },
      })).toMatchObject({ contents: { value: expect.stringContaining('hello') } });
    }
    const projects = [compiled, discovered];
    const editScript = async (version: number, text: string, predicate: (items: LspDiagnostic[]) => boolean) => {
      const mark = session.publishes.length;
      await didChangeFull(session, script, version, text);
      await Promise.all(projects.map(uri => session.waitForDiagnostics(uri, predicate, mark)));
    };
    await editScript(2, '', hasCode('SP100'));
    await editScript(3, macro, lacksCode('SP100'));
    const closed = session.publishes.length;
    await didClose(session, script);
    await Promise.all(projects.map(uri => session.waitForDiagnostics(uri, hasCode('SP100'), closed)));
  });

  it.each([false, true])('uses live coordinates and versions for shared Twee sources (editor alias=%s) (#612)', async alias => {
    const outside = makeTempWorkspace({ 'package.json': '{}', 'remote.tw': ':: Hall\n' });
    if (alias) symlinkSync('remote.tw', join(outside, 'alias.tw'));
    const story = ':: Start\n[[Hall]]\n';
    const dir = makeTempWorkspace({
      'story.tw': story,
      'twee-ts.config.json': JSON.stringify({ sources: ['story.tw', join(outside, 'remote.tw')] }),
    });
    const session = await startLsp(null, {}, { workspace: { workspaceEdit: { documentChanges: true } } });
    const remote = uriFor(outside, alias ? 'alias.tw' : 'remote.tw');
    const params = { textDocument: { uri: uriFor(dir, 'story.tw') }, position: { line: 1, character: 3 } };
    const first = ':: Preface\n:: Hall\n';
    await didOpen(session, remote, first);
    await didOpen(session, params.textDocument.uri, story);
    const verify = async (uri: string, version: number | null, text: string, line: number) => {
      expect(await session.conn.sendRequest('textDocument/definition', params)).toMatchObject({ uri, range: { start: { line } } });
      const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', { ...params, newName: 'Atrium' });
      const change = edit.documentChanges?.find(item => 'textDocument' in item && item.textDocument.uri === uri);
      expect(change).toMatchObject({ textDocument: { uri, version } });
      if (!change || !('edits' in change)) throw new Error('Missing shared source edits');
      const applied = TextDocument.applyEdits(TextDocument.create(uri, 'twee', version ?? 0, text), change.edits as TextEdit[]);
      expect(applied).toBe(text.replace(':: Hall', ':: Atrium'));
    };
    await verify(remote, 1, first, 1);
    const updated = ':: Intro\n' + first;
    await didChangeFull(session, remote, 2, updated);
    await verify(remote, 2, updated, 2);
    await didClose(session, remote);
    await verify(uriFor(outside, 'remote.tw'), null, ':: Hall\n', 0);

    // Once the compiler project has loaded, the same buffer opens in its scope.
    await didOpen(session, remote, updated + '[[Start]]\n');
    const fromRemote = { textDocument: { uri: remote }, position: { line: 3, character: 3 } };
    expect(await session.conn.sendRequest('textDocument/definition', fromRemote)).toMatchObject(params.textDocument);
    unlinkSync(join(dir, 'twee-ts.config.json'));
    await watchedFileChanged(session, uriFor(dir, 'twee-ts.config.json'), 3);
    expect(await documentSymbolNames(session, remote)).toEqual(['Intro', 'Preface', 'Hall']);
    expect(await session.conn.sendRequest('textDocument/definition', fromRemote)).toBeNull();
  });

  it.each([false, true])('shares a live Twee source with an automatically discovered story (initial overlay=%s, #639, #641)',
    async initialOverlay => {
      const story = ':: Start\n[[Chapter]]\n';
      const automatic = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story, 'chapter.tw': ':: Chapter\n' });
      const compiler = makeTempWorkspace({
        'story.tw': story,
        'twee-ts.config.json': JSON.stringify({ sources: ['story.tw', join(automatic, 'chapter.tw')] }),
      });
      const session = await startLsp(null);
      const chapter = uriFor(automatic, 'chapter.tw');
      const first = uriFor(compiler, 'story.tw');
      const second = uriFor(automatic, 'story.tw');
      const target = (uri: string) => ({ textDocument: { uri }, position: { line: 1, character: 3 } });
      const definition = (uri: string) => session.conn.sendRequest('textDocument/definition', target(uri));
      await didOpen(session, first, story);
      expect(await definition(first)).toMatchObject({ uri: chapter, range: { start: { line: 0 } } });

      const live = ':: Intro\n:: Chapter\n';
      if (initialOverlay) await didOpen(session, chapter, live);
      await didOpen(session, second, story);
      expect(await definition(second)).toMatchObject({ uri: chapter, range: { start: { line: initialOverlay ? 1 : 0 } } });
      await expect(session.conn.sendRequest('textDocument/rename', { ...target(first), newName: 'New Chapter' }))
        .rejects.toThrow('Cannot rename: an edited source also belongs to another active story project.');

      if (!initialOverlay) await didOpen(session, chapter, live);
      expect(await definition(second)).toMatchObject({ uri: chapter, range: { start: { line: 1 } } });
      await didChangeFull(session, chapter, 2, ':: Revised\n:: Chapter\n');
      await didChangeFull(session, second, 2, ':: Start\n[[Revised]]\n');
      expect(await definition(second)).toMatchObject({ uri: chapter, range: { start: { line: 0 } } });
      await didClose(session, chapter);
      expect(await definition(second)).toBeNull();
      expect(await definition(first)).toMatchObject({ uri: chapter, range: { start: { line: 0 } } });

      await didOpen(session, chapter, ':: Revised\n:: Chapter\n');
      expect(await definition(second)).toMatchObject({ uri: chapter, range: { start: { line: 0 } } });
      unlinkSync(join(automatic, 'chapter.tw'));
      await watchedFileChanged(session, chapter, 3);
      await didChangeFull(session, chapter, 2, ':: Intro\n:: Revised\n');
      expect(await definition(second)).toMatchObject({ uri: chapter, range: { start: { line: 1 } } });
      writeFileSync(join(automatic, 'spindle.config.json'), '{}');
      await watchedFileChanged(session, uriFor(automatic, 'spindle.config.json'), 1);
      expect(await definition(second)).toMatchObject({ uri: chapter, range: { start: { line: 1 } } });
      await didClose(session, chapter);
      expect(await definition(second)).toBeNull();
    });

  it('moves a live rootless buffer as nested project markers are created and removed (#613)', async () => {
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': ':: Start\n' });
    mkdirSync(join(dir, 'nested'));
    writeFileSync(join(dir, 'nested/chapter.tw'), ':: Disk\n');
    const session = await startLsp(null, {}, { workspace: { workspaceEdit: { documentChanges: true } } });
    const uri = uriFor(dir, 'nested/chapter.tw');
    const marker = 'nested/package.json';
    await didOpen(session, uriFor(dir, 'story.tw'), ':: Start\n');
    await didOpen(session, uri, ':: First\n');
    const verify = async (name: string, version: number) => {
      const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
        textDocument: { uri }, position: { line: 0, character: 4 }, newName: 'Renamed',
      });
      await expect.poll(rename).toMatchObject({ documentChanges: [expect.objectContaining({ textDocument: { uri, version } })] });
      expect(await documentSymbolNames(session, uri)).toEqual([name]);
    };
    await verify('First', 1);
    await didChangeFull(session, uri, 2, ':: Second\n');
    writeFileSync(join(dir, marker), '{}');
    await watchedFileChanged(session, uriFor(dir, marker), 1);
    await verify('Second', 2);
    await didChangeFull(session, uri, 3, ':: Third\n');
    unlinkSync(join(dir, marker));
    await watchedFileChanged(session, uriFor(dir, marker), 3);
    await verify('Third', 3);
  });

  it.each(['local', 'external', 'excluded'])('moves a live %s buffer as an existing compiler config adds and removes it (#619)', async location => {
    const dir = makeTempWorkspace({ 'story.tw': ':: Start\n', 'twee-ts.config.json': '{"sources":["story.tw"]}' });
    const chapter = location === 'local' ? dir : makeTempWorkspace({ 'package.json': '{}' });
    if (location === 'excluded') {
      writeFileSync(join(chapter, 'twee-ts.config.json'), '{"exclude":["chapter.tw"]}');
      writeFileSync(join(chapter, 'story.tw'), ':: Other\n');
    }
    writeFileSync(join(chapter, 'chapter.tw'), ':: Disk\n');
    const session = await startLsp(null, {}, { workspace: { workspaceEdit: { documentChanges: true } } });
    const config = uriFor(dir, 'twee-ts.config.json');
    const project = uriFor(dir, 'story.tw');
    const uri = uriFor(chapter, 'chapter.tw');
    const setMembership = async (sources: string[]) => {
      writeFileSync(join(dir, 'twee-ts.config.json'), JSON.stringify({ sources }));
      await watchedFileChanged(session, config, 2);
    };
    await didOpen(session, project, ':: Start\n');
    await documentSymbolNames(session, project);
    await setMembership(['story.tw', join(chapter, 'chapter.tw')]);
    // Wait for the scan before opening the editor, so the compiler owns it.
    await documentSymbolNames(session, project);
    await didOpen(session, uri, ':: Unsaved\n[[Start]]\n');
    const params = { textDocument: { uri }, position: { line: 1, character: 3 } };
    const definition = () => session.conn.sendRequest('textDocument/definition', params);
    expect(await definition()).toMatchObject({ uri: project });
    await didChangeFull(session, uri, 2, ':: StillUnsaved\n[[Start]]\n');
    await setMembership(['story.tw']);
    expect(await documentSymbolNames(session, uri)).toEqual(['StillUnsaved']);
    expect(await definition()).toBeNull();
    const rename = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      ...params, position: { line: 0, character: 4 }, newName: 'Renamed',
    });
    expect(rename.documentChanges).toEqual([expect.objectContaining({ textDocument: { uri, version: 2 } })]);
    await setMembership(['story.tw', join(chapter, 'chapter.tw')]);
    expect(await definition()).toMatchObject({ uri: project });
    expect(await documentSymbolNames(session, uri)).toEqual(['StillUnsaved']);
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])(
    'isolates an excluded draft at open (rooted=%s, initial scan complete=%s) (#645, #651)', async (rooted, scanned) => {
      const story = ':: StoryVariables\n:: Start\n[[Scratch]]\n';
      const draft = ':: Scratch\n[[Scratch]]\n{customMacro}\n';
      const dir = makeTempWorkspace({
        'story.tw': story, 'draft.tw': draft, 'twee-ts.config.json': '{"sources":["story.tw"]}',
        'spindle.config.json': '{"macros":{"customMacro":{"description":"Configured macro"}}}',
      });
      const session = await startLsp(rooted ? dir : null);
      const main = uriFor(dir, 'story.tw');
      const uri = uriFor(dir, 'draft.tw');
      if (scanned) {
        await didOpen(session, main, story);
        await documentSymbolNames(session, main);
      }
      await didOpen(session, uri, draft);
      expect(await documentSymbolNames(session, uri)).toEqual(['Scratch']);
      expect(await session.conn.sendRequest('textDocument/definition', {
        textDocument: { uri }, position: { line: 1, character: 3 },
      })).toMatchObject({ uri });
      expect(await session.conn.sendRequest('textDocument/hover', {
        textDocument: { uri }, position: { line: 2, character: 3 },
      })).toMatchObject({ contents: { value: expect.stringContaining('Configured macro') } });
      if (!scanned) await didOpen(session, main, story);
      expect(await session.conn.sendRequest('textDocument/definition', {
        textDocument: { uri: main }, position: { line: 2, character: 3 },
      })).toBeNull();
      await didClose(session, uri);
      expect(await documentSymbolNames(session, uri)).toEqual([]);
    });

  it('reassigns an open chapter when a compiler first discovers it and retains that compiler owner (#650)', async () => {
    const shared = makeTempWorkspace({ 'package.json': '{}', 'chapter.tw': ':: Chapter\n[[Start]]\n' });
    const config = JSON.stringify({ sources: ['story.tw', join(shared, 'chapter.tw')] });
    const first = makeTempWorkspace({ 'story.tw': ':: Start\n', 'twee-ts.config.json': config });
    const second = makeTempWorkspace({ 'story.tw': ':: Start\n', 'twee-ts.config.json': config });
    const session = await startLsp(null, {}, { workspace: { workspaceEdit: { documentChanges: true } } });
    const uri = uriFor(shared, 'chapter.tw');
    const definition = () => session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri }, position: { line: 2, character: 3 },
    });
    await didOpen(session, uri, ':: Chapter\n[[Start]]\n');
    await didChangeFull(session, uri, 2, ':: Unsaved\n\n[[Start]]\n');
    expect(await definition()).toBeNull();
    const firstStory = uriFor(first, 'story.tw');
    await didOpen(session, firstStory, ':: Start\n');
    expect(await definition()).toMatchObject({ uri: firstStory });
    const rename = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 0, character: 4 }, newName: 'Renamed',
    });
    expect(rename.documentChanges).toEqual([expect.objectContaining({ textDocument: { uri, version: 2 } })]);
    await didOpen(session, uriFor(second, 'story.tw'), ':: Start\n');
    expect(await definition()).toMatchObject({ uri: firstStory });
    expect(await documentSymbolNames(session, uri)).toEqual(['Unsaved']);
  });

  it('routes a new shared chapter to the active compiler and keeps the idle project’s edit safeguard (#653)', async () => {
    const chapter = ':: Chapter\n[[Hall]]\n';
    const story = ':: Hall\n';
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const config = JSON.stringify({ sources: ['story.tw', join(shared, 'chapter.tw')] });
    const first = makeTempWorkspace({ 'story.tw': story + ':: Closed project only\n', 'twee-ts.config.json': config });
    const second = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
    const session = await startLsp(null);
    const firstStory = uriFor(first, 'story.tw');
    await didOpen(session, firstStory, story + ':: Closed project only\n');
    await documentSymbolNames(session, firstStory);
    await didClose(session, firstStory);
    await didOpen(session, uriFor(second, 'story.tw'), story);
    await documentSymbolNames(session, uriFor(second, 'story.tw'));
    const uri = uriFor(shared, 'chapter.tw');
    await didOpen(session, uri, chapter);
    const target = { textDocument: { uri }, position: { line: 1, character: 3 } };
    expect(await session.conn.sendRequest('textDocument/definition', target)).toMatchObject({ uri: uriFor(second, 'story.tw') });
    expect(await session.conn.sendRequest('workspace/symbol', { query: 'Closed project only' })).toEqual([]);
    await expect(session.conn.sendRequest('textDocument/rename', { ...target, newName: 'Atrium' }))
      .rejects.toThrow('Cannot rename: an edited source also belongs to another active story project.');
  });

  it.each([false, true])('rechecks spelling fixes against shared destinations (generated=%s) (#671)', async generated => {
    const target = generated ? 'Hall 2' : 'Hall';
    const suggestion = generated ? 'Hall 3' : 'Halls';
    const chapter = ':: Chapter\n' + `[[${target}]]`.repeat(800);
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const sources = ['story.tw', join(shared, 'chapter.tw')];
    const firstStory = `:: StoryVariables\n:: ${suggestion}\n`;
    const secondDisk = generated ? ':: StoryVariables\n:: Hall 3\n' : ':: StoryVariables\n:: Hall\n';
    const secondStory = generated ? secondDisk + ':: Hall\n' : secondDisk;
    const first = makeTempWorkspace({ 'story.tw': firstStory, 'twee-ts.config.json': JSON.stringify({ sources }) });
    const second = makeTempWorkspace({
      'story.tw': secondDisk,
      'twee-ts.config.json': JSON.stringify({ sources: generated ? [...sources, 'Hall.svg'] : sources }),
      'Hall.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });
    const session = await startLsp(null, {}, { workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } } });
    const firstUri = uriFor(first, 'story.tw');
    const secondUri = uriFor(second, 'story.tw');
    const uri = uriFor(shared, 'chapter.tw');
    await didOpen(session, firstUri, firstStory);
    await documentSymbolNames(session, firstUri);
    await didOpen(session, uri, chapter);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP300'));
    const actions = async () => (await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics.at(-1)!.range, context: { diagnostics },
    })).filter(action => action.title === `Change to '${suggestion}'`);
    const offered = await actions();
    expect(offered.some(action => action.edit)).toBe(true);
    const deferred = offered.findLast(action => action.command)?.command;
    expect(deferred).toBeDefined();

    await didOpen(session, secondUri, secondDisk);
    await documentSymbolNames(session, secondUri);
    if (generated) {
      expect(await actions()).not.toHaveLength(0);
      await didChangeFull(session, secondUri, 2, secondStory);
    }
    let applied = false;
    session.conn.onRequest('workspace/applyEdit', () => { applied = true; return { applied: true }; });
    await session.conn.sendRequest('workspace/executeCommand', deferred!);
    expect(applied).toBe(false);
    expect(await actions()).toHaveLength(0);
  });

  it('clears a closed rootless project’s diagnostics and restores them on reopen (#689)', async () => {
    const chapter = ':: Chapter\n[[Hall]]\n[[Unknown]]\n';
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const config = JSON.stringify({ sources: ['story.tw', join(shared, 'chapter.tw')] });
    const project = (destination: string) => {
      const story = `:: StoryVariables\n:: ${destination}\n`;
      const dir = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
      return { uri: uriFor(dir, 'story.tw'), story };
    };
    const first = project('Hall');
    const second = project('Attic');
    const uri = uriFor(shared, 'chapter.tw');
    const session = await startLsp(null);
    await didOpen(session, first.uri, first.story);
    const brokenLinks = (items: LspDiagnostic[]) => items.filter(item => item.code === 'SP300').length;
    await session.waitForDiagnostics(uri, items => brokenLinks(items) === 1);
    await didOpen(session, second.uri, second.story);
    await session.waitForDiagnostics(uri, items => brokenLinks(items) === 2);
    const closed = session.publishes.length;
    await didClose(session, second.uri);
    await session.waitForDiagnostics(uri, items => brokenLinks(items) === 1, closed);
    const reopened = session.publishes.length;
    await didOpen(session, second.uri, second.story);
    await session.waitForDiagnostics(uri, items => brokenLinks(items) === 2, reopened);
  });

  it('requires the proposed spelling to resolve in every story sharing the source (#690)', async () => {
    const chapter = ':: Chapter\n' + '[[Hlal]]\n'.repeat(150) + 'x'.repeat(3_000);
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const sources = ['story.tw', join(shared, 'chapter.tw')];
    const config = JSON.stringify({ sources });
    const story = ':: StoryVariables\n:: Hall\n';
    const primary = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
    const secondary = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': JSON.stringify({ sources: [...sources, '.'] }) });
    const first = uriFor(primary, 'story.tw');
    const second = uriFor(secondary, 'story.tw');
    const uri = uriFor(shared, 'chapter.tw');
    const session = await startLsp(null, {}, { workspace: { applyEdit: true } });
    await didOpen(session, first, story);
    await documentSymbolNames(session, first);
    await didOpen(session, uri, chapter);
    await didOpen(session, second, story);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP300'));
    const actions = async () => (await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics.at(-1)!.range, context: { diagnostics },
    })).filter(action => action.title === "Change to 'Hall'");
    const offered = await actions();
    expect(offered.some(action => action.edit)).toBe(true);
    const deferred = offered.findLast(action => action.command)?.command;
    expect(deferred).toBeDefined();
    const saved = join(secondary, 'locations.tw');
    writeFileSync(saved, ':: Hlal\n');
    expect(await actions()).toEqual([]);
    unlinkSync(saved);
    await didChangeFull(session, second, 2, story.replace('Hall', 'Attic'));
    expect(await actions()).toEqual([]);
    const applyEdit = vi.fn(() => ({ applied: true }));
    session.conn.onRequest('workspace/applyEdit', applyEdit);
    await session.conn.sendRequest('workspace/executeCommand', deferred);
    expect(applyEdit).not.toHaveBeenCalled();
  });

  it.each([false, true])('checks shared formatting against the other compiler roles (agree=%s) (#672)', async agree => {
    const chapter = ':: Chapter [library]\nconst x={a:1}\n';
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const sources = ['story.tw', join(shared, 'chapter.tw')];
    const tagAliases = { library: 'script' };
    const story = ':: Start\n';
    const first = makeTempWorkspace({
      'story.tw': story, 'twee-ts.config.json': JSON.stringify({ sources, tagAliases }),
    });
    const second = makeTempWorkspace({
      'story.tw': story, 'twee-ts.config.json': JSON.stringify({ sources, tagAliases: agree ? tagAliases : undefined }),
    });
    const session = await startLsp(null);
    const firstUri = uriFor(first, 'story.tw');
    const uri = uriFor(shared, 'chapter.tw');
    await didOpen(session, firstUri, story);
    await documentSymbolNames(session, firstUri);
    await didOpen(session, uri, chapter);
    const edits = () => {
      const params = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } };
      const range = { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } };
      return Promise.all([
        session.conn.sendRequest<TextEdit[]>('textDocument/formatting', params),
        session.conn.sendRequest<TextEdit[]>('textDocument/rangeFormatting', { ...params, range }),
      ]);
    };
    const before = await edits();
    for (const changes of before) {
      expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, chapter), changes))
        .toBe(':: Chapter [library]\nconst x = { a: 1 };\n');
    }
    await didOpen(session, uriFor(second, 'story.tw'), story);
    expect(await edits()).toEqual(agree ? before : [null, null]);
    if (agree) {
      const config = join(second, 'twee-ts.config.json');
      writeFileSync(config, JSON.stringify({ sources }));
      expect(await edits()).toEqual([null, null]);
      writeFileSync(config, JSON.stringify({ sources, tagAliases }));
      expect(await edits()).toEqual(before);
    }
  });

  it.each([false, true])('checks shared macro indentation for the requested edits (agree=%s, #747)', async agree => {
    const chapter = '::  Chapter\n{box}\nContent\n{/box}\n';
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const story = ':: Start\n';
    const project = (container: boolean) => makeTempWorkspace({
      'story.tw': story,
      'spindle.config.json': JSON.stringify({ macros: { box: { container } } }),
      'twee-ts.config.json': JSON.stringify({ sources: ['story.tw', join(shared, 'chapter.tw')] }),
    });
    const session = await startLsp(null);
    const first = uriFor(project(true), 'story.tw');
    const second = uriFor(project(agree), 'story.tw');
    const uri = uriFor(shared, 'chapter.tw');
    await didOpen(session, first, story);
    await documentSymbolNames(session, first);
    await didOpen(session, uri, chapter);
    const edits = (line?: number) => session.conn.sendRequest<TextEdit[] | null>(
      line === undefined ? 'textDocument/formatting' : 'textDocument/rangeFormatting', {
        textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
        ...(line === undefined ? {} : { range: { start: { line, character: 0 }, end: { line: line + 1, character: 0 } } }),
      },
    );
    const doc = TextDocument.create(uri, 'twee', 1, chapter);
    const full = await edits();
    const body = await edits(2);
    const header = await edits(0);
    expect(TextDocument.applyEdits(doc, full!)).toBe(':: Chapter\n{box}\n  Content\n{/box}\n');
    expect(TextDocument.applyEdits(doc, body!)).toBe(chapter.replace('Content', '  Content'));
    expect(TextDocument.applyEdits(doc, header!)).toBe(chapter.replace('::  Chapter', ':: Chapter'));
    await didOpen(session, second, story);
    expect(await edits()).toEqual(agree ? full : null);
    expect(await edits(2)).toEqual(agree ? body : null);
    expect(await edits(0)).toEqual(header);
  });

  it('withholds edits when an active compiler project starts sharing the source before a watch notification (#725, #727, #730)', async () => {
    const chapter = ':: Chapter [library]\nconst x={a:1}\n:: Location\n[[Hlal]]\n';
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const sources = ['story.tw', join(shared, 'chapter.tw')];
    const story = ':: StoryVariables\n:: Hall\n';
    const first = makeTempWorkspace({
      'story.tw': story, 'twee-ts.config.json': JSON.stringify({ sources, tagAliases: { library: 'script' } }),
    });
    const separate = JSON.stringify({ sources: ['story.tw'] });
    const otherStory = ':: StoryVariables\n:: Hlal\n';
    const second = makeTempWorkspace({ 'story.tw': otherStory, 'twee-ts.config.json': separate });
    const session = await startLsp(null);
    const firstUri = uriFor(first, 'story.tw');
    const secondUri = uriFor(second, 'story.tw');
    const uri = uriFor(shared, 'chapter.tw');
    await didOpen(session, firstUri, story);
    await documentSymbolNames(session, firstUri);
    await didOpen(session, uri, chapter);
    await didOpen(session, secondUri, otherStory);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode('SP300'))).find(item => item.code === 'SP300')!;
    const actions = () => session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    const format = () => session.conn.sendRequest<TextEdit[] | null>('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 0, character: 4 }, newName: 'Renamed',
    });
    const fixes = await actions();
    expect(fixes.map(action => action.title)).toContain("Change to 'Hall'");
    const edits = await format();
    expect(edits).not.toEqual(null);
    expect(edits).not.toEqual([]);
    const renamed = await rename();
    expect(renamed.changes?.[uri]).toEqual([expect.objectContaining({ newText: 'Renamed' })]);

    const config = join(second, 'twee-ts.config.json');
    writeFileSync(config, JSON.stringify({ sources }));
    expect(await Promise.all([actions(), format()])).toEqual([[], null]);
    await expect(rename()).rejects.toThrow('an edited source also belongs to another active story project');

    writeFileSync(config, separate);
    expect(await Promise.all([actions(), format()])).toEqual([fixes, edits]);
    expect(await rename()).toEqual(renamed);
  });

  it.each(['discovery', 'compiler selection'])('rejects rename when a peer gains references through %s before indexing (#730)', async mode => {
    const chapter = ':: Chapter\n';
    const story = ':: Start\n[[Chapter]]\n';
    const peerDir = makeTempWorkspace({ 'package.json': '{}', 'chapter.tw': chapter, 'macros.js': '' });
    const ownerDir = makeTempWorkspace({
      'twee-ts.config.json': JSON.stringify({ sources: ['story.tw', join(peerDir, 'chapter.tw')] }),
      'story.tw': story,
    });
    const session = await startLsp(null);
    const peer = uriFor(peerDir, 'chapter.tw');
    const owner = uriFor(ownerDir, 'story.tw');
    await didOpen(session, uriFor(peerDir, 'macros.js'), '', 'javascript');
    await didOpen(session, peer, chapter);
    await documentSymbolNames(session, peer);
    await didOpen(session, owner, story);
    const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri: owner }, position: { line: 1, character: 3 }, newName: 'Renamed',
    });
    expect((await rename()).changes?.[peer]).toEqual([expect.objectContaining({ newText: 'Renamed' })]);

    writeFileSync(join(peerDir, 'links.tw'), ':: Links\n[[Chapter]]\n');
    if (mode === 'compiler selection') {
      writeFileSync(join(peerDir, 'twee-ts.config.json'), '{"sources":["chapter.tw","links.tw"]}');
    }
    await expect(rename()).rejects.toThrow('an edited source also belongs to another active story project');
  });

  it('indexes explicit compiler inputs in secondary roots and guards edits to them (#652)', async () => {
    const story = ':: Start\n[[Chapter]]\n';
    const chapter = ':: Chapter\n';
    const secondary = makeTempWorkspace({ 'chapter.tw': chapter, 'unselected.tw': ':: Unselected\n' });
    const primary = makeTempWorkspace({
      'story.tw': story,
      'twee-ts.config.json': JSON.stringify({ sources: ['story.tw', join(secondary, 'chapter.tw')] }),
    });
    const session = await startLsp(primary, {}, {}, [primary, secondary]);
    const uri = uriFor(secondary, 'chapter.tw');
    const target = { textDocument: { uri: uriFor(primary, 'story.tw') }, position: { line: 1, character: 3 } };
    const definition = () => session.conn.sendRequest('textDocument/definition', target);
    expect(await definition()).toMatchObject({ uri, range: { start: { line: 0 } } });
    await didOpen(session, uri, ':: Preface\n' + chapter);
    expect(await definition()).toMatchObject({ uri, range: { start: { line: 1 } } });
    expect(await session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    })).toBeNull();
    await expect(session.conn.sendRequest('textDocument/rename', { ...target, newName: 'Atrium' }))
      .rejects.toThrow('Cannot rename: an edited source also belongs to another active story project.');
    expect(await documentSymbolNames(session, uriFor(secondary, 'unselected.tw'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('guards edits through the disk URI of a compiler input selected by a secondary-folder link (#652)', async () => {
    const story = ':: Start\n[[Chapter]]\n';
    const chapter = ':: Chapter\n';
    const secondary = makeTempWorkspace({});
    const alias = join(secondary, 'chapter.tw');
    const primary = makeTempWorkspace({
      'story.tw': story, 'chapter.tw': chapter,
      'twee-ts.config.json': JSON.stringify({ sources: ['story.tw', alias] }),
    });
    symlinkSync(join(primary, 'chapter.tw'), alias);
    const session = await startLsp(primary, {}, {}, [primary, secondary]);
    const uri = uriFor(primary, 'chapter.tw');
    const target = { textDocument: { uri: uriFor(primary, 'story.tw') }, position: { line: 1, character: 3 } };
    expect(await session.conn.sendRequest('textDocument/definition', target)).toMatchObject({ uri });
    await expect(session.conn.sendRequest('textDocument/rename', { ...target, newName: 'Atrium' }))
      .rejects.toThrow('Cannot rename: an edited source also belongs to another active story project.');
  });

  it('keeps untitled edits available when the working directory is a secondary workspace folder (#652)', async () => {
    const primary = makeTempWorkspace({ 'story.tw': ':: Start\n', 'twee-ts.config.json': '{"sources":["story.tw"]}' });
    const session = await startLsp(primary, {}, {}, [primary, process.cwd()]);
    const uri = 'untitled:Draft';
    await didOpen(session, uri, ':: Draft\n');
    expect(await session.conn.sendRequest('textDocument/rename', {
      textDocument: { uri }, position: { line: 0, character: 4 }, newName: 'Renamed',
    })).toMatchObject({ changes: { [uri]: [expect.objectContaining({ newText: 'Renamed' })] } });
  });

  it('publishes the combined diagnostics for an unopened source in two compiler projects (#624)', async () => {
    const shared = makeTempWorkspace({ 'chapter.tw': ':: Chapter\n[[Hall]]\n' });
    const config = JSON.stringify({ sources: ['story.tw', join(shared, 'chapter.tw')] });
    const first = makeTempWorkspace({ 'story.tw': ':: Start\n:: Hall\n', 'twee-ts.config.json': config });
    const second = makeTempWorkspace({ 'story.tw': ':: Start\n', 'twee-ts.config.json': config });
    const session = await startLsp(null);
    const uri = uriFor(shared, 'chapter.tw');
    const firstStory = uriFor(first, 'story.tw');
    await didOpen(session, firstStory, ':: Start\n:: Hall\n');
    await session.waitForDiagnostics(uri, lacksCode('SP300'));
    await didOpen(session, uriFor(second, 'story.tw'), ':: Start\n');
    await session.waitForDiagnostics(uri, hasCode('SP300'));
    const beforeEdit = session.publishes.length;
    await didChangeFull(session, firstStory, 2, ':: Start\nUpdated prose\n:: Hall\n');
    expect(await session.waitForDiagnostics(uri, () => true, beforeEdit)).toEqual([expect.objectContaining({ code: 'SP300' })]);
    const beforeRemoval = session.publishes.length;
    writeFileSync(join(second, 'twee-ts.config.json'), '{"sources":["story.tw"]}');
    await watchedFileChanged(session, uriFor(second, 'twee-ts.config.json'), 2);
    await session.waitForDiagnostics(uri, lacksCode('SP300'), beforeRemoval);
  });

  it('deduplicates shared symbols and refuses a passage rename that would break a second compiler project (#625, #627)', async () => {
    const shared = makeTempWorkspace({ 'chapter.tw': ':: Chapter\n' });
    const config = JSON.stringify({ sources: ['story.tw', join(shared, 'chapter.tw')] });
    const story = ':: Start\n[[Chapter]]\n';
    const first = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
    const second = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
    const session = await startLsp(null);
    for (const dir of [first, second]) {
      const uri = uriFor(dir, 'story.tw');
      await didOpen(session, uri, story);
      expect(await session.conn.sendRequest('textDocument/definition', {
        textDocument: { uri }, position: { line: 1, character: 3 },
      })).toMatchObject({ uri: uriFor(shared, 'chapter.tw') });
    }
    const symbols = await session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' });
    expect(symbols.map(symbol => symbol.name).sort()).toEqual(['Chapter', 'Start', 'Start']);
    await expect(session.conn.sendRequest('textDocument/rename', {
      textDocument: { uri: uriFor(first, 'story.tw') }, position: { line: 1, character: 3 }, newName: 'New Chapter',
    })).rejects.toThrow('Cannot rename: an edited source also belongs to another active story project.');
  });

  it('refuses passage rename when it would rewrite a shared link to a different project’s passage (#627)', async () => {
    const story = ':: Hall\n';
    const shared = makeTempWorkspace({ 'chapter.tw': ':: Chapter\n[[Hall]]\n' });
    const config = JSON.stringify({ sources: ['story.tw', join(shared, 'chapter.tw')] });
    const first = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
    const second = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
    const session = await startLsp(null);
    for (const dir of [first, second]) {
      const uri = uriFor(dir, 'story.tw');
      await didOpen(session, uri, story);
      expect(await documentSymbolNames(session, uri)).toEqual(['Hall']);
    }
    await expect(session.conn.sendRequest('textDocument/rename', {
      textDocument: { uri: uriFor(first, 'story.tw') }, position: { line: 0, character: 4 }, newName: 'New Hall',
    })).rejects.toThrow('Cannot rename: an edited source also belongs to another active story project.');
  });

  it('withholds a passage creation fix that could replace another project’s destination (#644)', async () => {
    const chapter = ':: Chapter\n[[Lobby]]\n';
    const story = ':: StoryVariables\n:: Start\n[[Lobby]]\n:: Lobby\nExisting destination\n';
    const automatic = makeTempWorkspace({ 'package.json': '{}', 'other.tw': story, 'shared.tw': chapter });
    const main = ':: StoryVariables\n:: Start\n';
    const compiler = makeTempWorkspace({
      'main.tw': main,
      'twee-ts.config.json': JSON.stringify({ sources: ['main.tw', join(automatic, 'shared.tw')] }),
    });
    const session = await startLsp(null);
    const mainUri = uriFor(compiler, 'main.tw');
    const uri = uriFor(automatic, 'shared.tw');
    await didOpen(session, mainUri, main);
    await documentSymbolNames(session, mainUri);
    await didOpen(session, uri, chapter);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP300'));
    const actions = () => session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
    });
    const title = "Create passage 'Lobby'";
    expect((await actions()).map(action => action.title)).toContain(title);
    const other = uriFor(automatic, 'other.tw');
    await didOpen(session, other, story);
    expect((await actions()).map(action => action.title)).not.toContain(title);
    expect(await session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri: other }, position: { line: 2, character: 3 },
    })).toMatchObject({ uri: other });
  });

  it.each(['literal', 'command'])('guards %s StoryVariables creation when a peer selects the source (#648, #731)', async mode => {
    const chapter = ':: Chapter\n{$kept}\n';
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const compiler = (name: string, story: string, sources: string[]) => {
      mkdirSync(join(shared, name));
      writeFileSync(join(shared, name, 'story.tw'), story);
      writeFileSync(join(shared, name, 'twee-ts.config.json'), JSON.stringify({ sources }));
      return uriFor(shared, `${name}/story.tw`);
    };
    const first = ':: Start\n';
    const second = ':: StoryVariables\n$kept = 7\n:: Start\n';
    const firstUri = compiler('first', first, ['../chapter.tw', 'story.tw']);
    const secondUri = compiler('second', second, ['story.tw']);
    const session = await startLsp(null, {}, mode === 'command' ? { textDocument: {}, workspace: { applyEdit: true } } : {});
    const uri = uriFor(shared, 'chapter.tw');
    await didOpen(session, firstUri, first);
    await documentSymbolNames(session, firstUri);
    await didOpen(session, uri, chapter);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP202'));
    const actions = () => session.conn.sendRequest<Array<CodeAction | Command>>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
    });
    await didOpen(session, secondUri, second);
    const title = 'Create StoryVariables passage';
    const offered = (await actions()).find(action => action.title === title);
    expect(offered).toBeDefined();

    const config = 'second/twee-ts.config.json';
    writeFileSync(join(shared, config), JSON.stringify({ sources: ['story.tw', '../chapter.tw'] }));
    expect((await actions()).map(action => action.title)).not.toContain(title);
    if (mode === 'command') {
      const applyEdit = vi.fn(() => ({ applied: true }));
      session.conn.onRequest('workspace/applyEdit', applyEdit);
      await session.conn.sendRequest('workspace/executeCommand', offered);
      expect(applyEdit).not.toHaveBeenCalled();
    }
    await watchedFileChanged(session, uriFor(shared, config), 2);
    expect((await actions()).map(action => action.title)).not.toContain(title);
  });

  it.each([
    ['SP100', '{grete}', { greet: {} }, { greet: {}, greetly: {} }, { grete: {} }, "Change to '{greet}'"],
    ['SP100', '{boox}Hello{/boox}', { box: { container: true } }, { box: { container: true } },
      { box: { container: false } }, "Change to '{box}'"],
    ['SP101', '{box}Hello', { box: { container: true } }, { box: { container: true } }, { box: { container: false } }, 'Insert {/box}'],
    ['SP101', '{box}{inner}Hello', { box: { container: true }, inner: {} },
      { box: { container: true }, inner: {} }, { box: { container: true }, inner: { container: true } }, 'Insert {/box}'],
  ] as const)('offers shared %s edits for %s only when the other project agrees about the macro (#674, #677, #682)',
    async (code, body, primaryMacros, compatibleMacros, conflictingMacros, title) => {
      const chapter = `:: Chapter\n${body}\n`;
      const shared = makeTempWorkspace({ 'chapter.tw': chapter });
      const story = ':: StoryVariables\n:: Start\n';
      const config = JSON.stringify({ sources: ['story.tw', join(shared, 'chapter.tw')] });
      const project = (macros: object) => makeTempWorkspace({
        'story.tw': story,
        'twee-ts.config.json': config,
        'spindle.config.json': JSON.stringify({ macros }),
      });
      const primary = project(primaryMacros);
      const compatible = project(compatibleMacros);
      const conflicting = project(conflictingMacros);
      const session = await startLsp(null);
      const uri = uriFor(shared, 'chapter.tw');
      const primaryUri = uriFor(primary, 'story.tw');
      await didOpen(session, primaryUri, story);
      await documentSymbolNames(session, primaryUri);
      await didOpen(session, uri, chapter);
      const diagnostics = await session.waitForDiagnostics(uri, hasCode(code));
      const titles = async () => (await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
      })).map(action => action.title);
      await didOpen(session, uriFor(compatible, 'story.tw'), story);
      expect(await titles()).toContain(title);
      await didOpen(session, uriFor(conflicting, 'story.tw'), story);
      expect(await titles()).not.toContain(title);
      if (code === 'SP100') expect(await titles()).toContain(`Add '${body.startsWith('{grete}') ? 'grete' : 'boox'}' to spindle.config.json`);
    });

  it.each([
    ['SP113', '{goto true}', 'Quote the passage name: "true"', ':: true\n', {
      'macros.js': `Story.defineMacro({ name: 'goto', parameters: [{ name: 'value', type: 'expression', required: true }], render() {} });`,
    }],
    ['SP300', '[[Go->Hlla]]', "Change to 'Hall'", ':: Hall\n', {
      'widgets.tw': ':: Widgets [widget]\n{widget "link" @label @target}{@target}{/widget}\n',
    }],
  ] as const)('rechecks direct and deferred %s edits when another project reads the argument differently (#679, #684)',
    async (code, argument, title, destination, overrides) => {
      const chapter = `:: Chapter\n${(argument + '\n').repeat(120)}${'x'.repeat(3_000)}\n`;
      const shared = makeTempWorkspace({ 'chapter.tw': chapter });
      const sources = ['story.tw', join(shared, 'chapter.tw')];
      const story = `:: StoryVariables\n:: Start\n${destination}`;
      const project = (extra: Record<string, string> = {}) => makeTempWorkspace({
        'story.tw': story,
        'twee-ts.config.json': JSON.stringify({ sources: [...sources, ...Object.keys(extra)] }),
        ...extra,
      });
      const primary = project();
      const compatible = project();
      const conflicting = project(overrides);
      const session = await startLsp(null, {}, { workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } } });
      const uri = uriFor(shared, 'chapter.tw');
      const openProject = async (directory: string) => {
        const projectUri = uriFor(directory, 'story.tw');
        await didOpen(session, projectUri, story);
        await documentSymbolNames(session, projectUri);
      };
      await openProject(primary);
      await didOpen(session, uri, chapter);
      const diagnostics = await session.waitForDiagnostics(uri, hasCode(code));
      const actions = async () => (await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostics.at(-1)!.range, context: { diagnostics },
      })).filter(action => action.title === title);
      await openProject(compatible);
      const offered = await actions();
      expect(offered.some(action => action.edit)).toBe(true);
      const deferred = offered.findLast(action => action.command)?.command;
      expect(deferred).toBeDefined();

      await openProject(conflicting);
      let applied = false;
      session.conn.onRequest('workspace/applyEdit', () => { applied = true; return { applied: true }; });
      await session.conn.sendRequest('workspace/executeCommand', deferred!);
      expect(applied).toBe(false);
      expect(await actions()).toEqual([]);
    });

  it('only offers a shared HTML closing tag when both projects treat the passage as markup (#685)', async () => {
    const chapter = ':: Chapter [library]\nconst sample = "<div>";\n';
    const shared = makeTempWorkspace({ 'chapter.tw': chapter });
    const story = ':: Start\n';
    const sources = ['story.tw', join(shared, 'chapter.tw')];
    const project = (tagAliases = {}) => makeTempWorkspace({
      'story.tw': story,
      'twee-ts.config.json': JSON.stringify({ sources, tagAliases }),
    });
    const session = await startLsp(null);
    const primary = uriFor(project(), 'story.tw');
    const uri = uriFor(shared, 'chapter.tw');
    await didOpen(session, primary, story);
    await documentSymbolNames(session, primary);
    await didOpen(session, uri, chapter);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP102'));
    const titles = async () => (await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
    })).map(action => action.title);
    await didOpen(session, uriFor(project(), 'story.tw'), story);
    expect(await titles()).toContain('Insert </div>');
    await didOpen(session, uriFor(project({ library: 'script' }), 'story.tw'), story);
    expect(await titles()).not.toContain('Insert </div>');
  });

  it.each([
    ['$', '%', 'StoryVariables', 'StoryTransients', 'SP200'],
    ['%', '$', 'StoryTransients', 'StoryVariables', 'SP203'],
  ])('checks shared %s declarations against the other project’s %s namespace (#649)',
    async (sigil, opposite, scope, oppositeScope, code) => {
      const shared = makeTempWorkspace({ 'defaults.tw': `:: ${scope}\n${sigil}kept = 7\n` });
      const config = JSON.stringify({ sources: ['story.tw', join(shared, 'defaults.tw')] });
      const story = `:: Start\n{${sigil}collision}\n{${sigil}available}\n`;
      const other = `:: Start\n:: ${oppositeScope}\n${opposite}collision = 1\n`;
      const first = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
      const second = makeTempWorkspace({ 'story.tw': other, 'twee-ts.config.json': config });
      const session = await startLsp(null);
      const uri = uriFor(first, 'story.tw');
      const otherUri = uriFor(second, 'story.tw');
      await didOpen(session, uri, story);
      const diagnostics = await session.waitForDiagnostics(uri, hasCode(code));
      const titles = async () => (await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
      })).map(action => action.title);
      const conflicting = `Declare '${sigil}collision' in ${scope}`;
      const safe = `Declare '${sigil}available' in ${scope}`;
      expect(await titles()).toEqual(expect.arrayContaining([conflicting, safe]));
      await didOpen(session, otherUri, other);
      expect(await titles()).toEqual([safe]);
      await didChangeFull(session, otherUri, 2, other.replace('collision', 'unrelated'));
      expect(await titles()).toEqual(expect.arrayContaining([conflicting, safe]));
    });

  it.each([true, false])('refuses variable and widget renames that edit a shared source (shared declarations=%s, #629)',
    async sharedDeclarations => {
      const declarations = ':: StoryVariables\n$coins = 3\n:: StoryInit\n{widget "card"}Card{/widget}\n';
      const calls = '{print $coins}\n{card}\n';
      const shared = makeTempWorkspace({ 'shared.tw': sharedDeclarations ? declarations : ':: Shared\n' + calls });
      const config = JSON.stringify({ sources: ['story.tw', join(shared, 'shared.tw')] });
      const story = (sharedDeclarations ? '' : declarations) + ':: Start\n' + calls;
      const first = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
      const second = makeTempWorkspace({ 'story.tw': story, 'twee-ts.config.json': config });
      const session = await startLsp(null);
      for (const dir of [first, second]) await didOpen(session, uriFor(dir, 'story.tw'), story);
      const textDocument = { uri: uriFor(first, 'story.tw') };
      const line = sharedDeclarations ? 1 : 5;
      for (const [position, newName] of [[{ line, character: 10 }, 'tokens'], [{ line: line + 1, character: 3 }, 'tile']] as const) {
        await expect(session.conn.sendRequest('textDocument/rename', { textDocument, position, newName }))
          .rejects.toThrow('Cannot rename: an edited source also belongs to another active story project.');
      }
    });

  it('retires an empty rootless project after its last marker is removed (#613)', async () => {
    const dir = makeTempWorkspace({ 'package.json': '{}', 'unopened.tw': ':: Unopened\n{unknownmacro}\n' });
    mkdirSync(join(dir, 'nested'));
    writeFileSync(join(dir, 'nested/chapter.tw'), ':: On disk\n');
    const session = await startLsp(null);
    const uri = uriFor(dir, 'nested/chapter.tw');
    const unopened = uriFor(dir, 'unopened.tw');
    await didOpen(session, uri, ':: Unsaved\n');
    const symbols = async () => (await session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' }))
      .map(symbol => symbol.name).sort();
    expect(await symbols()).toEqual(['Unopened', 'Unsaved']);
    await session.waitForDiagnostics(unopened, hasCode('SP100'));

    const beforeRemoval = session.publishes.length;
    unlinkSync(join(dir, 'package.json'));
    await watchedFileChanged(session, uriFor(dir, 'package.json'), 3);
    expect(await documentSymbolNames(session, uri)).toEqual(['Unsaved']);
    expect(await symbols()).toEqual(['Unsaved']);
    await session.waitForDiagnostics(unopened, items => items.length === 0, beforeRemoval);
  });

  it('keeps formatting available through unrelated rootless file saves (#616)', async () => {
    const story = '::  Start\n';
    const first = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"],"formatId":"pinned","formatPaths":["formats"]}',
      'story.tw': story,
    });
    mkdirSync(join(first, 'formats/pinned'), { recursive: true });
    writeFileSync(join(first, 'formats/pinned/format.js'),
      'window.storyFormat({name:"Spindle",version:"2.0.0",source:"{{STORY_DATA}}"});');
    const second = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story });
    const session = await startLsp(null);
    const uri = uriFor(first, 'story.tw');
    const other = uriFor(second, 'story.tw');
    await didOpen(session, uri, story);
    await didOpen(session, other, story);
    const format = () => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    const expected = [expect.objectContaining({ newText: ':: Start\n' })];
    expect(await format()).toEqual(expected);
    writeFileSync(join(second, 'story.tw'), story + 'A change\n');
    await watchedFileChanged(session, other, 2);
    expect(await format()).toEqual(expected);
  });

  it.each(['Spindle', 'SugarCube'])('uses compiler-selected UTF-16 StoryData and passages for %s (#668)', async format => {
    const story = '::  Start\n[[Target]]\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["meta.tw","story.tw"]}',
      'story.tw': story,
    });
    writeFileSync(join(dir, 'meta.tw'), `\uFEFF:: StoryData\n{"format":"${format}"}\n:: Target\n`, 'utf16le');
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const edits = await session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    const definition = await session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri }, position: { line: 1, character: 3 },
    });
    if (format === 'Spindle') {
      expect(edits).toEqual([expect.objectContaining({ newText: ':: Start\n[[Target]]\n' })]);
      expect(definition).toMatchObject({ uri: uriFor(dir, 'meta.tw'), range: { start: { line: 2 } } });
    } else {
      expect(edits).toBeNull();
      expect(definition).toBeNull();
      expect(session.log()).toContain('story format "SugarCube" is not Spindle');
    }
    expect(session.errors).toEqual([]);
  });

  it('indexes compiler-selected Windows-1252 Twee and JavaScript from disk (#675, #676)', async () => {
    const story = ':: Start\n[[Café]] {hello} {unknownMacro}\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["meta.tw","story.tw","macro.js"]}',
      'story.tw': story,
    });
    writeFileSync(join(dir, 'meta.tw'), ':: StoryData\n{"format":"Spindle"}\n:: StoryVariables\n:: Café\n', 'latin1');
    writeFileSync(join(dir, 'macro.js'), '/* Café */\nStory.defineMacro({name:"hello"});', 'latin1');
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'SP100', message: expect.stringContaining('{unknownMacro}') })]);
    expect(await session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri }, position: { line: 1, character: 3 },
    })).toMatchObject({ uri: uriFor(dir, 'meta.tw'), range: { start: { line: 3 } } });
    await didOpen(session, uriFor(dir, 'meta.tw'), ':: StoryData\n{"format":"Spindle"}\n:: StoryVariables\n:: Café\n');
    const rename = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 1, character: 3 }, newName: 'Hall',
    });
    expect(rename.changes).toMatchObject({
      [uri]: [expect.objectContaining({ newText: 'Hall' })],
      [uriFor(dir, 'meta.tw')]: [expect.objectContaining({ newText: 'Hall' })],
    });
    expect(session.errors).toEqual([]);
  });

  it.each([false, true])('requires an editor snapshot of a Windows-1252 rename target (versioned: %s, #755)', async documentChanges => {
    const story = ':: Start\n:: Room\n';
    const chapter = Buffer.concat([
      Buffer.from(':: Chapter\nBefore '), Buffer.from([0xe2, 0x82]), Buffer.from(' [[Room]] after\n'),
    ]);
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","chapter.tw"]}', 'story.tw': story,
    });
    writeFileSync(join(dir, 'chapter.tw'), chapter);
    const session = await startLsp(dir, {}, { workspace: { workspaceEdit: { documentChanges } } });
    const uri = uriFor(dir, 'story.tw');
    const chapterUri = uriFor(dir, 'chapter.tw');
    await didOpen(session, uri, story);
    const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 1, character: 4 }, newName: 'Garden',
    });
    await expect(rename()).rejects.toThrow(`Cannot rename: ${chapterUri} changed or could not be read.`);

    const editorText = chapter.toString('utf8');
    await didOpen(session, chapterUri, editorText);
    const edit = await rename();
    const documentEdit = edit.documentChanges?.find(change => 'textDocument' in change && change.textDocument.uri === chapterUri);
    const changes = documentEdit && 'edits' in documentEdit ? documentEdit.edits : edit.changes?.[chapterUri];
    expect(changes).toBeDefined();
    expect(TextDocument.applyEdits(TextDocument.create(chapterUri, 'twee', 1, editorText), changes!))
      .toBe(':: Chapter\nBefore � [[Garden]] after\n');
  });

  it('withholds cross-file quick fixes targeting closed Windows-1252 sources (#755)', async () => {
    const story = ':: Start\n{$missing}\n';
    const defaults = ':: StoryVariables\n$other = "Café"';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","defaults.tw"]}', 'story.tw': story,
    });
    writeFileSync(join(dir, 'defaults.tw'), defaults, 'latin1');
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const defaultsUri = uriFor(dir, 'defaults.tw');
    await didOpen(session, uri, story);
    const diagnostic = (await session.waitForDiagnostics(uri, hasCode('SP200'))).find(item => item.code === 'SP200')!;
    const actions = () => session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    const title = "Declare '$missing' in StoryVariables";
    expect(await actions()).not.toContainEqual(expect.objectContaining({ title }));
    await didOpen(session, defaultsUri, defaults);
    expect(await actions()).toContainEqual(expect.objectContaining({ title, edit: { changes: { [defaultsUri]: expect.any(Array) } } }));
  });

  it.each(['latin1', 'utf16le'] as const)('routes navigation through the physical path and other aliases of a %s source (#680)', async encoding => {
    const story = ':: Start\nCafé [[Next]]\n:: Next\n';
    const dir = makeTempWorkspace({ 'twee-ts.config.json': '{"sources":["alias.tw"]}' });
    writeFileSync(join(dir, 'real.tw'), encoding === 'utf16le' ? '\uFEFF' + story : story, encoding);
    symlinkSync('real.tw', join(dir, 'alias.tw'));
    symlinkSync('real.tw', join(dir, 'other.tw'));
    const session = await startLsp(dir);
    const alias = uriFor(dir, 'alias.tw');
    const physical = uriFor(dir, 'real.tw');
    const otherAlias = uriFor(dir, 'other.tw');
    await didOpen(session, alias, story);
    const position = { line: 1, character: 8 };
    const request = (method: string, uri: string, extra = {}) =>
      session.conn.sendRequest(method, { textDocument: { uri }, position, ...extra });
    const definition = await request('textDocument/definition', alias);
    expect(definition).toMatchObject({ uri: alias, range: { start: { line: 2 } } });
    const context = { context: { includeDeclaration: true } };
    const rename = { newName: 'Hall' };
    const references = await request('textDocument/references', alias, context);
    const edits = await request('textDocument/rename', alias, rename);
    for (const uri of [physical, otherAlias]) {
      expect(await request('textDocument/definition', uri)).toEqual(definition);
      expect(await request('textDocument/references', uri, context)).toEqual(references);
      expect(await request('textDocument/rename', uri, rename)).toEqual(edits);
    }
    await didChangeFull(session, alias, 2, story.replace('Café', 'Bistro'));
    expect(await request('textDocument/definition', physical)).toBeNull();
    expect(await request('textDocument/definition', otherAlias)).toBeNull();
  });

  it('counts references from effective HTML passages in passage lenses (#523)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["old.html","base.html","story.tw"]}',
      'story.tw': ':: Start\n[[Target]]\n:: Target\n',
      'old.html': '<tw-storydata name="Old" format="Spindle" startnode="1">'
        + '<tw-passagedata pid="1" name="Imported">[[Target]] [[Target]]</tw-passagedata></tw-storydata>',
      'base.html': '<tw-storydata name="Current" format="Spindle" startnode="1">'
        + '<tw-passagedata pid="1" name="Imported">[[Target]]</tw-passagedata></tw-storydata>',
    });
    const session = await startLsp(dir);
    const textDocument = { uri: uriFor(dir, 'story.tw') };
    const lenses = await session.conn.sendRequest<CodeLens[]>('textDocument/codeLens', { textDocument });
    expect(lenses.find(lens => lens.range.start.line === 2)?.command?.title).toBe('2 references');
    const position = { line: 2, character: 4 };
    const references = await session.conn.sendRequest<Location[]>('textDocument/references', {
      textDocument, position, context: { includeDeclaration: false },
    });
    expect(references.map(ref => ref.uri)).toEqual([textDocument.uri]);
    await expect(session.conn.sendRequest('textDocument/rename', { textDocument, position, newName: 'Hall' }))
      .rejects.toThrow('base.html');
  });

  it('recovers the initial project scan after a compiler config is corrected', async () => {
    const dir = makeTempWorkspace({ 'twee-ts.config.json': '{', 'story.tw': '::  Start\n' });
    const session = await startLsp(dir);
    const format = () => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri: uriFor(dir, 'story.tw') }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(await format()).toBeNull();

    writeFileSync(join(dir, 'twee-ts.config.json'), '{"sources":["story.tw"]}');
    await watchedFileChanged(session, uriFor(dir, 'twee-ts.config.json'), 2);
    await expect.poll(format).toEqual([expect.objectContaining({ newText: ':: Start\n' })]);
  });

  it('refuses to rename the compiler-configured entry and diagnoses that entry instead of StoryData.start (#476)', async () => {
    const story = ':: StoryData\n{"start":"Stale"}\n:: Lobby\n{unknownMacro}\n:: Start\n';
    const config = 'twee-ts.config.json';
    const dir = makeTempWorkspace({
      [config]: '{"sources":["story.tw"],"startPassage":"Lobby"}',
      'story.tw': story,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(diagnostics.some(d => d.code === 'SP004')).toBe(false);
    const rename = (line: number) => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line, character: 5 }, newName: 'Opening',
    });
    await expect(rename(2)).rejects.toThrow('Update startPassage in twee-ts.config.json');
    const unrelated = await rename(4);
    expect(unrelated.changes?.[uri]).toHaveLength(1);

    const before = session.publishes.length;
    writeFileSync(join(dir, config), '{"sources":["story.tw"],"startPassage":"Missing"}');
    await watchedFileChanged(session, uriFor(dir, config), 2);
    const missing = await session.waitForDiagnostics(uri, hasCode('SP004'), before);
    expect(missing).toContainEqual(expect.objectContaining({ code: 'SP004', message: expect.stringContaining('"Missing"') }));
  });

  it('renames the compiler entry when a later StoryData header was rejected (#763)', async () => {
    const story = ':: StoryData\n{"start":"Begin"}\n:: Begin\nHello\n';
    const rejected = ':: [invalid\n:: StoryData\n{"start":"Other"}\n:: Other\nHello\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'first.tw': story, 'later.tw': rejected });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'first.tw');
    const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 2, character: 5 }, newName: 'Renamed',
    });
    expect(Object.keys(edit.changes!)).toEqual([uri]);
    writeFileSync(join(dir, 'first.tw'), TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, story), edit.changes![uri]));
    const { story: compiled } = await compile({ sources: [dir], outputMode: 'twee3' });
    expect(compiled.twine2.start).toBe('Renamed');
    expect(compiled.passages.map(passage => passage.name)).toContain('Renamed');
  });

  it.each([false, true])('preserves the implicit entry before a malformed header (with BOM: %s, #763)', async withBom => {
    const bom = withBom ? '\uFEFF' : '';
    const story = bom + ':: Start\nHello\n:: [invalid\n:: StoryData\n{"start":"Start"}\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const edit = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line: 0, character: 5 + bom.length }, newName: 'Renamed',
    });
    const renamed = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, story), edit.changes![uri]);
    expect(renamed.startsWith(bom + ':: StoryData')).toBe(true);
    writeFileSync(join(dir, 'story.tw'), renamed);
    const { story: compiled } = await compile({ sources: [dir], outputMode: 'twee3' });
    expect(compiled.twine2.start).toBe('Renamed');
    expect(compiled.passages).toContainEqual(expect.objectContaining({ name: 'Renamed', text: 'Hello' }));
  });

  it('protects imported startup metadata and compiler-owned names during rename (#503, #504)', async () => {
    const story = ':: StoryVariables\n\n:: Lobby\n[[bell]] [[Library]] [[Hall]]\n:: Hall\n{unknownMacro}\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["base.html","story.tw","bell.svg"]}',
      'base.html': '<tw-storydata name="Imported" format="Spindle" startnode="1">'
        + '<tw-passagedata pid="1" name="Lobby">Old lobby</tw-passagedata>'
        + '<tw-passagedata pid="2" name="Library">Books</tw-passagedata></tw-storydata>',
      'story.tw': story,
      'bell.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await session.waitForDiagnostics(uri, hasCode('SP100'));
    const rename = (line: number, newName: string) => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line, character: 4 }, newName,
    });
    await expect(rename(2, 'Atrium')).rejects.toThrow('starting passage selected by imported StoryData');
    for (const name of ['Library', 'bell']) {
      await expect(rename(4, name)).rejects.toThrow('a passage with that name already exists');
    }
    expect((await rename(4, 'Atrium')).changes?.[uri]).toHaveLength(2);
  });

  it('uses effective HTML destinations for diagnostics, completion and creation (#505)', async () => {
    const story = ':: StoryVariables\n\n:: Start\n[[Library]] [[Draft]]\n:: Draft\nAuthored\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","base.html"],"tagAliases":{"draft":"Twine.private"}}',
      'base.html': '<tw-storydata name="Imported" format="Spindle" startnode="1">'
        + '<tw-passagedata pid="1" name="Library">Books</tw-passagedata>'
        + '<tw-passagedata pid="2" name="Draft" tags="draft">Hidden</tw-passagedata></tw-storydata>',
      'story.tw': story,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const textDocument = { uri };
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP300'));
    const broken = diagnostics.filter(d => d.code === 'SP300');
    expect(broken).toEqual([expect.objectContaining({ message: expect.stringContaining('Draft') })]);
    const items = await session.conn.sendRequest<CompletionItem[]>('textDocument/completion', {
      textDocument, position: { line: 3, character: 2 },
    });
    expect(items.map(item => item.label)).toContain('Library');
    expect(items.map(item => item.label)).not.toContain('Draft');
    const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument, range: broken[0].range, context: { diagnostics: broken },
    });
    expect(actions.map(action => action.title)).not.toContain("Create passage 'Draft'");
    expect(await session.conn.sendRequest('textDocument/definition', {
      textDocument, position: { line: 3, character: story.split('\n')[3].indexOf('Draft') + 1 },
    })).toBeNull();
  });

  it('recognizes imported replacement widgets without offering edits or navigation to them (#507)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","base.html"]}',
      'base.html': '<tw-storydata name="Imported" format="Spindle" startnode="1">'
        + '<tw-passagedata pid="1" name="Library">Books</tw-passagedata>'
        + '<tw-passagedata pid="2" name="Widgets" tags="widget">{widget "badge" @label}{@label}{/widget}</tw-passagedata></tw-storydata>',
      'story.tw': ':: StoryVariables\n\n:: Start\n{badge "new"} {badge}\n:: Widgets [widget]\n{widget "badge"}old{/widget}\n',
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const textDocument = { uri };
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP301'));
    expect(diagnostics.filter(d => d.code === 'SP100' || d.code === 'SP301')).toEqual([
      expect.objectContaining({ code: 'SP301', message: expect.stringContaining('expects 1 argument(s), got 0') }),
    ]);
    const atWidget = { textDocument, position: { line: 3, character: 2 } };
    expect(await session.conn.sendRequest('textDocument/definition', atWidget)).toBeNull();
    expect(await session.conn.sendRequest('textDocument/prepareRename', atWidget)).toBeNull();
  });

  it('keeps imported variable declarations read-only (#507)', async () => {
    const line = '{print $points + $missing}';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","base.html"]}',
      'base.html': '<tw-storydata name="Imported" format="Spindle" startnode="1">'
        + '<tw-passagedata pid="1" name="Library">Books</tw-passagedata>'
        + '<tw-passagedata pid="2" name="StoryVariables">$points = 3</tw-passagedata></tw-storydata>',
      'story.tw': `:: StoryVariables\n$local = 1\n:: Start\n${line}\n`,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const textDocument = { uri };
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP200'));
    const undeclared = diagnostics.filter(d => d.code === 'SP200');
    expect(undeclared).toEqual([expect.objectContaining({ message: expect.stringContaining('$missing') })]);
    const outline = await session.conn.sendRequest('textDocument/documentSymbol', { textDocument });
    expect(outline).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'StoryVariables', children: [] })]));
    const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument, range: undeclared[0].range, context: { diagnostics: undeclared },
    });
    expect(actions.map(action => action.title)).not.toContain("Declare '$missing' in StoryVariables");
    expect(await session.conn.sendRequest('textDocument/prepareRename', {
      textDocument, position: { line: 3, character: line.indexOf('$points') + 2 },
    })).toBeNull();
  });

  it('counts effective imported widget calls and rejects partial renames (#511, #512, #513)', async () => {
    const story = ':: StoryVariables\n$name = "reader"\n:: StoryTransients\n%level = 1\n'
      + ':: Start\n[[Target]] {unknownMacro}\n:: Target\n:: Widgets [widget]\n'
      + '{widget "greet"}hello{/widget}\n{widget "link" @label @target}{@label}{/widget}\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","base.html"]}',
      'base.html': '<tw-storydata name="Imported" format="Spindle" startnode="1">'
        + '<tw-passagedata pid="1" name="Library">{GrEeT} [[Target]] {goto "Target"} {print $name + %level}</tw-passagedata>'
        + '<tw-passagedata pid="2" name="Draft" tags="Twine.private">{greet}</tw-passagedata></tw-storydata>',
      'story.tw': story,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const textDocument = { uri };
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(diagnostics.some(diagnostic => diagnostic.code === 'SP303')).toBe(false);
    const lenses = await session.conn.sendRequest<CodeLens[]>('textDocument/codeLens', { textDocument });
    expect(lenses.find(lens => lens.range.start.line === 8)?.command?.title).toBe('1 usage');
    expect(lenses.find(lens => lens.range.start.line === 9)?.command?.title).toBe('2 usages');

    const rename = (line: number, character: number, newName: string) => session.conn.sendRequest<WorkspaceEdit>(
      'textDocument/rename', { textDocument, position: { line, character }, newName },
    );
    await expect(rename(6, 4, 'Reading Room')).rejects.toThrow('base.html');
    await expect(rename(8, 10, 'salute')).rejects.toThrow('base.html');
    await expect(rename(9, 10, 'jump')).rejects.toThrow('base.html');
    await expect(rename(1, 2, '$reader')).rejects.toThrow('base.html');
    await expect(rename(3, 2, '%floor')).rejects.toThrow('base.html');
    expect((await rename(8, 10, 'GREET')).changes?.[uri]).toHaveLength(1);
  });

  it('rejects widget renames that collide with an imported HTML widget (#626)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","base.html"]}',
      'story.tw': ':: StoryInit\n{widget "card"}Authored{/widget}\n:: Start\n{card} {taken}\n',
      'base.html': '<tw-storydata name="Imported" format="Spindle">'
        + '<tw-passagedata pid="1" name="Widgets" tags="widget">{widget "taken"}Imported{/widget}</tw-passagedata></tw-storydata>',
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await expect(session.conn.sendRequest('textDocument/rename', {
      textDocument: { uri }, position: { line: 3, character: 3 }, newName: 'TAKEN',
    })).rejects.toThrow('a widget with that name already exists');
  });

  it('leaves document links without targets when effective HTML replaces authored passages (#515)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","base.html"]}',
      'story.tw': ':: Start\n[[Override]] [[Draft]] [[Local]]\n:: Override\n:: Draft\n:: Local\n',
      'base.html': '<tw-storydata name="Imported" format="Spindle" startnode="1">'
        + '<tw-passagedata pid="1" name="Override">Imported</tw-passagedata>'
        + '<tw-passagedata pid="2" name="Draft" tags="Twine.private">Hidden</tw-passagedata></tw-storydata>',
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const links = await session.conn.sendRequest<DocumentLink[]>('textDocument/documentLink', { textDocument: { uri } });
    expect(links.map(link => link.target)).toEqual([undefined, undefined, `${uri}#L5`]);
  });

  it.each(['story.tw2', 'story.tw'])('uses legacy name spans and validates edits in %s (#516, #518)', async filename => {
    const story = ':: Start\n[[Hall]] [[Corridor <200,100>]]\n:: Hall [chapter] <45,60>\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': JSON.stringify({ sources: [filename], twee2Compat: filename === 'story.tw' }),
      [filename]: story,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, filename);
    const textDocument = { uri };
    const position = { line: 2, character: 4 };
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP300'));
    expect(await session.conn.sendRequest('textDocument/prepareRename', { textDocument, position }))
      .toMatchObject({ placeholder: 'Hall' });
    expect(await session.conn.sendRequest('textDocument/references', {
      textDocument, position, context: { includeDeclaration: false },
    })).toEqual([{ uri, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 6 } } }]);
    const valid = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', { textDocument, position, newName: 'Lobby' });
    const edited = TextDocument.applyEdits(TextDocument.create(uri, 'twee', 0, story), valid.changes![uri]);
    expect(edited).toContain(':: Lobby [chapter] <45,60>');
    await expect(session.conn.sendRequest('textDocument/rename', {
      textDocument, position: { line: 1, character: 3 }, newName: 'Lobby <20,30>',
    })).rejects.toThrow('cannot represent that name exactly');
    const broken = diagnostics.filter(diagnostic => diagnostic.code === 'SP300');
    const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument, range: broken[0].range, context: { diagnostics: broken },
    });
    expect(actions.map(action => action.title)).not.toContain("Create passage 'Corridor <200,100>'");
  });

  it('checks media destinations against the current editor text before renaming (#517)', async () => {
    const story = ':: Start\n[[bell]] [[bell 2]] [[Hall]]\n:: bell\n:: Hall\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["other.tw","story.tw","bell.svg"]}',
      'other.tw': ':: bell\n',
      'story.tw': story.replace(':: bell', ':: Bell'),
      'bell.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });
    const session = await startLsp(dir, {}, { workspace: { workspaceEdit: { documentChanges: true } } });
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uriFor(dir, 'other.tw'), '');
    await didOpen(session, uri, story);
    const rename = (line: number, newName: string) => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri }, position: { line, character: 4 }, newName,
    });
    await expect(rename(2, 'Chime')).rejects.toThrow('generated media destination "bell 2"');
    expect((await rename(3, 'Lobby')).documentChanges).toHaveLength(1);
  });

  it('refreshes generated media completions and broken links after unsaved collisions (#531)', async () => {
    const story = ':: StoryVariables\n:: Start\n[[bell]] [[bell 2]]\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["bell.svg","story.tw","new.tw"]}',
      'story.tw': story,
      'bell.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });
    writeFileSync(join(dir, 'new.tw'), Buffer.from([0xff]));
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const labels = async () => (await session.conn.sendRequest<CompletionItem[]>('textDocument/completion', {
      textDocument: { uri }, position: { line: 2, character: 2 },
    })).map(item => item.label);
    await didOpen(session, uri, story);
    await session.waitForDiagnostics(uri, hasCode('SP300'));
    expect(await labels()).toContain('bell');
    expect(await labels()).not.toContain('bell 2');
    let before = session.publishes.length;
    await didChangeFull(session, uri, 2, story + ':: bell\n');
    expect(await labels()).toContain('bell 2');
    await session.waitForDiagnostics(uri, diags => !diags.some(d => d.code === 'SP300'), before);
    before = session.publishes.length;
    await didChangeFull(session, uri, 3, story);
    expect(await labels()).not.toContain('bell 2');
    await session.waitForDiagnostics(uri, hasCode('SP300'), before);
    await didOpen(session, uriFor(dir, 'new.tw'), ':: bell\n');
    expect(await labels()).toContain('bell 2');
  });

  it('watches compiler-selected alias targets outside the source globs (#519)', async () => {
    const dir = makeTempWorkspace({ 'twee-ts.config.json': '{"sources":["src"]}', 'shared.txt': ':: Start\n' });
    mkdirSync(join(dir, 'src'));
    symlinkSync('../shared.txt', join(dir, 'src', 'alias.tw'));
    const session = await startLsp(dir, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const symbols = () => session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' });
    expect((await symbols()).map(symbol => symbol.name)).toEqual(['Start']);
    expect(session.watchers).toContainEqual({
      globPattern: { baseUri: pathToFileURL(dir).href, pattern: 'shared.txt' },
    });
    writeFileSync(join(dir, 'shared.txt'), ':: Updated\n');
    await watchedFileChanged(session, uriFor(dir, 'shared.txt'), 2);
    await expect.poll(async () => (await symbols()).map(symbol => symbol.name)).toEqual(['Updated']);
  });

  it.each(['tw', 'tw2'])('formats physical Twee alias targets with the %s compiler role (#526)', async extension => {
    const alias = `alias.${extension}`;
    const story = '::  Start\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': JSON.stringify({ sources: [alias] }),
      'story.txt': story,
    });
    symlinkSync('story.txt', join(dir, alias));
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.txt');
    await didOpen(session, uri, story, 'plaintext');
    const request = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } };
    const edits = await session.conn.sendRequest('textDocument/formatting', request);
    const rangeEdits = await session.conn.sendRequest<TextEdit[]>('textDocument/rangeFormatting', {
      ...request, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
    });
    if (extension === 'tw2') {
      expect(edits).toEqual([]);
      expect(rangeEdits).toEqual([]);
    } else {
      expect(edits).toEqual([expect.objectContaining({ newText: ':: Start\n' })]);
      expect(TextDocument.applyEdits(TextDocument.create(uri, 'plaintext', 1, story), rangeEdits)).toBe(':: Start\n');
    }
  });

  it('indexes an open Twee 2 alias as legacy and skips formatting it (#570)', async () => {
    const story = '::  Start\n:: Hall [chapter] <45,60>\n';
    const dir = makeTempWorkspace({ 'story.tw': story });
    symlinkSync('story.tw', join(dir, 'story.tw2'));
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw2');
    await didOpen(session, uri, story);
    expect(await documentSymbolNames(session, uri)).toEqual(['Start', 'Hall']);

    const request = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } };
    const verifyFormatting = async () => {
      expect(await session.conn.sendRequest('textDocument/formatting', request)).toEqual([]);
      expect(await session.conn.sendRequest('textDocument/rangeFormatting', {
        ...request, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
      })).toEqual([]);
    };
    await verifyFormatting();
    await didOpen(session, uriFor(dir, 'story.tw'), story);
    await verifyFormatting();
  });

  it('protects a compiler-excluded Twee 2 draft opened through a modern alias (#663)', async () => {
    const draft = '::  Draft [script]\nconst x={a:1}\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}',
      'story.tw': ':: Start\n',
      'draft.tw2': draft,
    });
    symlinkSync('draft.tw2', join(dir, 'draft.twee'));
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'draft.twee');
    await didOpen(session, uri, draft);
    expect(await documentSymbolNames(session, uri)).toEqual(['Draft']);
    const request = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } };
    expect(await session.conn.sendRequest('textDocument/formatting', request)).toEqual([]);
    expect(await session.conn.sendRequest('textDocument/rangeFormatting', {
      ...request, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
    })).toEqual([]);
  });

  it('gates legacy draft navigation through a modern alias (#722)', async () => {
    const draft = ':: StoryData [metadata] <45,60>\n{"format":"SugarCube"}\n:: Start\n[[Hall]]\n:: Hall [chapter] <45,60>\nHello.\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}', 'story.tw': ':: Start\n', 'draft.tw2': draft,
    });
    symlinkSync('draft.tw2', join(dir, 'draft.twee'));
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'draft.twee');
    await didOpen(session, uri, draft);
    const definition = () => session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri }, position: { line: 3, character: 4 },
    });
    expect(await session.conn.sendRequest('textDocument/documentSymbol', { textDocument: { uri } })).toBeNull();
    expect(await definition()).toBeNull();
    await didChangeFull(session, uri, 2, draft.replace('SugarCube', 'Spindle'));
    expect(await definition()).toMatchObject({ uri });
  });

  it('uses the Twee alias for Prettier overrides in the editor (#533)', async () => {
    const story = ':: JS [script]\nconst x="hello";\n:: Start\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["alias.tw"]}',
      '.prettierrc.json': '{"overrides":[{"files":"*.tw","options":{"singleQuote":true,"semi":false}}]}',
      'story.txt': story,
    });
    symlinkSync('story.txt', join(dir, 'alias.tw'));
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'alias.tw');
    await didOpen(session, uri, story);
    const edits = await session.conn.sendRequest<TextEdit[]>('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, story), edits)).toContain("const x = 'hello'\n");
  });

  it.each([['story.tw', 'alias.tw'], ['alias.tw', 'story.tw']])(
    'uses the requested formatting path when %s is inactive and %s is active (#581)',
    async (inactive, active) => {
      const story = ':: JS [script]\nconst x="hello";\n:: Start\n';
      const dir = makeTempWorkspace({
        'story.tw': story,
        '.prettierrc.json': JSON.stringify({ overrides: [
          { files: 'story.tw', options: { singleQuote: false, semi: true } },
          { files: 'alias.tw', options: { singleQuote: true, semi: false } },
        ] }),
      });
      symlinkSync('story.tw', join(dir, 'alias.tw'));
      const session = await startLsp(dir);
      for (const name of [inactive, active]) await didOpen(session, uriFor(dir, name), story);
      for (const [name, expected] of [['story.tw', 'const x = "hello";\n'], ['alias.tw', "const x = 'hello'\n"]]) {
        const uri = uriFor(dir, name);
        const document = TextDocument.create(uri, 'twee', 1, story);
        const request = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } };
        const edits = await session.conn.sendRequest<TextEdit[]>('textDocument/formatting', request);
        expect(TextDocument.applyEdits(document, edits)).toContain(expected);
        const rangeEdits = await session.conn.sendRequest<TextEdit[]>('textDocument/rangeFormatting', {
          ...request, range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } },
        });
        expect(TextDocument.applyEdits(document, rangeEdits)).toContain(expected);
      }
    },
  );

  it('watches compiler-selected story folders outside the editor project', async () => {
    const parent = makeTempWorkspace();
    const dir = join(parent, 'project');
    const shared = join(parent, 'shared');
    mkdirSync(dir);
    mkdirSync(shared);
    writeFileSync(join(dir, 'story.tw'), ':: Start\n{unknownMacro}\n');
    writeFileSync(join(dir, 'twee-ts.config.json'), '{"sources":["story.tw","../shared"]}');
    const session = await startLsp(dir, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const uri = uriFor(dir, 'story.tw');
    await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(session.watchers).toContainEqual({
      globPattern: { baseUri: pathToFileURL(parent).href, pattern: `shared/${TWEE_SOURCE_GLOB}` },
    });

    const before = session.publishes.length;
    writeFileSync(join(shared, 'meta.tw'), ':: StoryData\n{"format":"SugarCube"}\n');
    await watchedFileChanged(session, uriFor(shared, 'meta.tw'), 1);
    await session.waitForDiagnostics(uri, items => items.length === 0, before);

    const after = session.publishes.length;
    rmSync(shared, { recursive: true });
    await watchedFileChanged(session, pathToFileURL(shared).href, 3);
    await session.waitForDiagnostics(uri, items => items.length === 0, after);
    expect(session.errors).toEqual([expect.stringContaining(shared)]);

    const beforeCreate = session.publishes.length;
    mkdirSync(shared);
    writeFileSync(join(shared, 'meta.TWEE'), ':: StoryData\n{"format":"SugarCube"}\n');
    await watchedFileChanged(session, pathToFileURL(shared).href, 1);
    await session.waitForDiagnostics(uri, items => items.length === 0, beforeCreate);

    const beforeReplace = session.publishes.length;
    writeFileSync(join(shared, 'meta.TWEE'), ':: StoryData\n{"format":"Spindle"}\n');
    await watchedFileChanged(session, pathToFileURL(shared).href, 2);
    await session.waitForDiagnostics(uri, hasCode('SP100'), beforeReplace);
  });

  it('resumes formatting after a failed compiler HTML import is repaired (#493)', async () => {
    const source = '::  Start\n{unknownMacro}\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["src"]}',
    });
    const src = join(dir, 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'story.tw'), source);
    writeFileSync(join(src, 'base.html'), '<html>Incomplete export</html>');
    const session = await startLsp(dir, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const uri = uriFor(src, 'story.tw');
    await didOpen(session, uri, source);
    const format = () => session.conn.sendRequest<TextEdit[] | null>('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(await format()).toBeNull();
    expect(session.watchers).toContainEqual({
      globPattern: { baseUri: pathToFileURL(src).href, pattern: 'base.html' },
    });

    writeFileSync(join(src, 'base.html'), '<tw-storydata name="Imported" format="Spindle" startnode="1">'
      + '<tw-passagedata pid="1" name="Start">Hello</tw-passagedata></tw-storydata>');
    await watchedFileChanged(session, uriFor(src, 'base.html'), 2);
    await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(await format()).toEqual([expect.objectContaining({ newText: expect.stringContaining(':: Start') })]);
  });

  it('refreshes links and symbols on directory-only events below a compiler source root (#495)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["src"]}',
    });
    const chapters = join(dir, 'src', 'chapters');
    mkdirSync(chapters, { recursive: true });
    writeFileSync(join(dir, 'src', 'story.tw'), ':: Start\n[[Hall]] {unknownMacro}\n');
    writeFileSync(join(chapters, 'hall.tw'), ':: Hall\n');
    const session = await startLsp(dir, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const story = uriFor(join(dir, 'src'), 'story.tw');
    expect(await session.waitForDiagnostics(story, hasCode('SP100'))).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SP300' }),
    ]));
    expect(session.watchers).toContainEqual({
      globPattern: { baseUri: pathToFileURL(dir).href, pattern: 'src/**/*' }, kind: 5,
    });
    const hall = () => session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: 'Hall' });
    expect(await hall()).toHaveLength(1);

    const beforeDelete = session.publishes.length;
    rmSync(chapters, { recursive: true });
    await watchedFileChanged(session, pathToFileURL(chapters).href, 3);
    await session.waitForDiagnostics(story, hasCode('SP300'), beforeDelete);
    expect(await hall()).toEqual([]);

    const beforeCreate = session.publishes.length;
    mkdirSync(chapters);
    writeFileSync(join(chapters, 'hall.tw'), ':: Hall\n');
    await watchedFileChanged(session, pathToFileURL(chapters).href, 1);
    await session.waitForDiagnostics(story, items => hasCode('SP100')(items) && !hasCode('SP300')(items), beforeCreate);
    expect(await hall()).toHaveLength(1);
  });

  it('uses compiler Twee 2 passage names at their authored locations (#494)', async () => {
    const source = ':: Start\n[[Hall]] {unknownMacro}\n:: Hall [chapter] <200,100>\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw2"]}',
      'story.tw2': source,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw2');
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(diagnostics.map(d => d.code)).not.toContain('SP002');
    expect(diagnostics.map(d => d.code)).not.toContain('SP300');
    const atLink = { textDocument: { uri }, position: { line: 1, character: 3 } };
    expect(await session.conn.sendRequest('textDocument/definition', atLink)).toMatchObject({
      uri, range: { start: { line: 2, character: 0 }, end: { line: 2, character: source.split('\n')[2].length } },
    });
    const lenses = await session.conn.sendRequest<CodeLens[]>('textDocument/codeLens', { textDocument: { uri } });
    expect(lenses).toContainEqual(expect.objectContaining({
      command: expect.objectContaining({ title: '1 reference' }),
      range: { start: { line: 2, character: 0 }, end: { line: 2, character: source.split('\n')[2].length } },
    }));
    await didOpen(session, uri, source);
    expect(await session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    })).toEqual([]);
  });

  it('refreshes the editor format gate when an external local format changes (#477)', async () => {
    const parent = makeTempWorkspace();
    const dir = join(parent, 'project');
    const formats = join(parent, 'formats');
    const folder = join(formats, 'pinned');
    mkdirSync(dir);
    mkdirSync(folder, { recursive: true });
    const config = { sources: ['.'], formatId: 'pinned', formatPaths: ['../formats'] };
    writeFileSync(join(dir, 'twee-ts.config.json'), JSON.stringify(config));
    writeFileSync(join(dir, 'story.tw'), '::  Start\n{unknownMacro}\n');
    const writeFormat = (name: string) => writeFileSync(join(folder, 'format.js'), `window.storyFormat(${JSON.stringify({
      name, version: '2.0.0', source: '<html><head></head><body>{{STORY_DATA}}</body></html>',
    })});`);
    writeFormat('Spindle');
    const session = await startLsp(dir, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const uri = uriFor(dir, 'story.tw');
    await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(session.watchers).toContainEqual({
      globPattern: { baseUri: pathToFileURL(parent).href, pattern: 'formats/**/*' },
    });
    const format = () => session.conn.sendRequest<TextEdit[] | null>('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(await format()).toEqual([expect.objectContaining({ newText: expect.stringContaining(':: Start') })]);
    const before = session.publishes.length;
    writeFormat('SugarCube');
    await watchedFileChanged(session, uriFor(folder, 'format.js'), 2);
    await session.waitForDiagnostics(uri, items => items.length === 0, before);
    expect(await format()).toBeNull();
  });

  it.each(['configured', 'default'])('recovers editor formatting when a missing %s compiler format appears (#563)', async search => {
    const configured = search === 'configured';
    const dir = makeTempWorkspace({
      'story.tw': '::  Start\n{unknownMacro}\n',
      'twee-ts.config.json': JSON.stringify({
        sources: ['story.tw'], formatId: 'pinned', useDefaultFormatIndices: false,
        ...(configured ? { formatPaths: ['formats'] } : {}),
      }),
    });
    const formats = configured ? 'formats' : 'storyformats';
    const folder = join(dir, formats, 'pinned');
    if (configured) mkdirSync(folder, { recursive: true });
    const session = await startLsp(dir, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const uri = uriFor(dir, 'story.tw');
    const format = () => session.conn.sendRequest<TextEdit[] | null>('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(await format()).toBeNull();
    expect(session.errors).toEqual([expect.stringContaining('compiler format override "pinned"')]);
    await expect.poll(() => session.watchers).toContainEqual(configured ? {
      globPattern: { baseUri: pathToFileURL(dir).href, pattern: 'formats/**/*' },
    } : {
      globPattern: { baseUri: pathToFileURL(dir).href, pattern: '*' },
      kind: WatchKind.Create | WatchKind.Delete,
    });
    if (!configured) mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'format.js'), `window.storyFormat(${JSON.stringify({
      name: 'Spindle', version: '2.0.0', source: '<html><head></head><body>{{STORY_DATA}}</body></html>',
    })});`);
    await watchedFileChanged(session, configured ? uriFor(folder, 'format.js') : uriFor(dir, formats), 1);
    await session.waitForDiagnostics(uri, hasCode('SP100'));
    expect(await format()).toEqual([expect.objectContaining({ newText: expect.stringContaining(':: Start') })]);
  });

  it.each(['formatting', 'rangeFormatting'])('checks closed StoryData before returning %s edits (#717)', async method => {
    const source = '::  Start\nhello\n';
    const metadata = ':: StoryData\n{"format":"Spindle"}\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': source, 'metadata.tw': metadata });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, source);
    const format = () => session.conn.sendRequest<TextEdit[] | null>(`textDocument/${method}`, {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
      ...(method === 'rangeFormatting' && { range: {
        start: { line: 0, character: 0 }, end: { line: 0, character: 9 },
      } }),
    });
    expect(await format()).toHaveLength(1);
    writeFileSync(join(dir, 'metadata.tw'), metadata.replace('Spindle', 'SugarCube'));
    expect(await format()).toBeNull();
    writeFileSync(join(dir, 'metadata.tw'), metadata);
    expect(await format()).toHaveLength(1);
  });

  it.each(['import', 'new source', 'tag aliases'])('checks changed %s before returning formatting edits (#721)', async input => {
    const metadata = '<tw-storydata name="Imported" format="Spindle" startnode="1">'
      + '<tw-passagedata pid="1" name="Library">Hello</tw-passagedata></tw-storydata>';
    const aliases = '{"sources":["story.tw"],"tagAliases":{"scriptish":"script"}}';
    const story = input === 'tag aliases' ? ':: Script [scriptish]\nconst x={a:1}\n:: Start\n' : ':: Start\n{if true}\nHello.\n{/if}\n';
    const config = 'twee-ts.config.json';
    const dir = makeTempWorkspace({
      'package.json': '{}', 'story.tw': story,
      ...(input === 'import' && { [config]: '{"sources":["base.html","story.tw"]}', 'base.html': metadata }),
      ...(input === 'tag aliases' && { [config]: aliases }),
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const format = (method: string) => session.conn.sendRequest<TextEdit[] | null>(`textDocument/${method}`, {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
      ...(method === 'rangeFormatting' && { range: { start: { line: 0, character: 0 }, end: { line: 4, character: 0 } } }),
    });
    const methods = ['formatting', 'rangeFormatting'];
    for (const method of methods) expect(await format(method)).toHaveLength(1);
    if (input === 'import') writeFileSync(join(dir, 'base.html'), metadata.replace('Spindle', 'SugarCube'));
    else if (input === 'tag aliases') writeFileSync(join(dir, config), aliases.replace('"script"', '"Twine.private"'));
    else writeFileSync(join(dir, 'metadata.tw'), ':: StoryData\n{"format":"SugarCube"}\n');
    for (const method of methods) expect(await format(method)).toBeNull();
  });

  it.each([
    ['spindle.config.json', '{"macros":{"box":{"container":true}}}'],
    ['macros.js', 'Story.defineMacro({name:"box",block:true,render(){}});'],
  ])('checks saved %s before returning document and range formatting edits (#733)', async (name, block) => {
    const story = ':: Start\n{box}\nUnindented\n{/box}\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': story, [name]: block });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, story);
    const params = { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } };
    const range = { start: { line: 1, character: 0 }, end: { line: 4, character: 0 } };
    const format = () => Promise.all([
      session.conn.sendRequest<TextEdit[] | null>('textDocument/formatting', params),
      session.conn.sendRequest<TextEdit[] | null>('textDocument/rangeFormatting', { ...params, range }),
    ]);
    for (const edits of await format()) {
      expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, story), edits!))
        .toBe(story.replace('Unindented', '  Unindented'));
    }
    writeFileSync(join(dir, name), block.replace('true', 'false'));
    expect(await format()).toEqual([null, null]);
  });

  it.each([
    ['formatting', 'buffer'], ['rangeFormatting', 'buffer'],
    ['formatting', 'macro roles'], ['rangeFormatting', 'macro roles'],
  ])('discards %s edits when %s change on the server (#565, #721)', async (method, input) => {
    const macroChange = input === 'macro roles';
    const source = macroChange ? '::  Start\n{show}\nHello.\n{/show}\n' : '::  Start\nInitial draft\n';
    const changed = macroChange ? source : '::  Start\nNewer draft {unknownMacro}\n';
    const config = 'spindle.config.json';
    const dir = makeTempWorkspace({
      'package.json': '{}', 'story.tw': source, '.prettierrc.json': '{}',
      ...(macroChange && { [config]: '{"macros":{"show":{"container":true}}}' }),
    });
    const ready = join(dir, 'formatter-ready');
    const release = join(dir, 'formatter-release');
    const preload = join(dir, 'pause.mjs');
    writeFileSync(preload, `
      import fs from 'node:fs/promises';
      import { existsSync, writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { setTimeout } from 'node:timers/promises';
      delete process.env.SPINDLE_LSP_TRUSTED_FORMAT;
      const read = fs.readFile;
      fs.readFile = async (path, ...args) => {
        if (path === ${JSON.stringify(join(dir, '.prettierrc.json'))}) {
          writeFileSync(${JSON.stringify(ready)}, '');
          while (!existsSync(${JSON.stringify(release)})) await setTimeout(10);
        }
        return read(path, ...args);
      };
      syncBuiltinESMExports();
    `);
    const session = await startLsp(dir, {}, {}, undefined, ['--import', preload]);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, source);
    const format = () => session.conn.sendRequest<TextEdit[] | null>(`textDocument/${method}`, {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
      ...(method === 'rangeFormatting' && { range: {
        start: { line: 0, character: 0 }, end: { line: macroChange ? 3 : 0, character: 9 },
      } }),
    });
    const pending = format();
    try {
      await expect.poll(() => existsSync(ready), { timeout: 4000 }).toBe(true);
      if (macroChange) {
        writeFileSync(join(dir, config), '{"macros":{"show":{"container":false}}}');
        await watchedFileChanged(session, uriFor(dir, config), 2);
        await session.waitForDiagnostics(uri, diagnostics => diagnostics.some(item => ['SP101', 'SP104'].includes(String(item.code))));
      } else {
        await didChangeFull(session, uri, 2, changed);
        await session.waitForDiagnostics(uri, hasCode('SP100'));
      }
    } finally {
      writeFileSync(release, '');
      await pending;
    }
    expect(await pending).toBeNull();
    const edits = await format();
    expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 2, changed), edits ?? []))
      .toBe(changed.replace('::  Start', ':: Start'));
  });

  it('refreshes compiler-selected external JavaScript macros without discovering excluded scripts (#480)', async () => {
    const parent = makeTempWorkspace();
    const dir = join(parent, 'project');
    mkdirSync(dir);
    writeFileSync(join(dir, 'twee-ts.config.json'), '{"sources":["story.tw","../shared.JS"]}');
    writeFileSync(join(dir, 'excluded.js'), 'Story.defineMacro({name:"excludedMacro"});');
    writeFileSync(join(dir, 'story.tw'), ':: Start\n{excludedMacro}\n{sharedMacro}\n');
    const session = await startLsp(dir, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const uri = uriFor(dir, 'story.tw');
    const mentions = (name: string) => (items: LspDiagnostic[]) => items.some(item => item.message.includes(name));
    const initial = await session.waitForDiagnostics(uri, mentions('sharedMacro'));
    expect(mentions('excludedMacro')(initial)).toBe(true);
    expect(session.watchers).toContainEqual({
      globPattern: { baseUri: pathToFileURL(parent).href, pattern: 'shared.JS' },
    });

    const before = session.publishes.length;
    writeFileSync(join(parent, 'shared.JS'), 'Story.defineMacro({name:"sharedMacro"});');
    await watchedFileChanged(session, uriFor(parent, 'shared.JS'), 1);
    await session.waitForDiagnostics(uri, items => mentions('excludedMacro')(items) && !mentions('sharedMacro')(items), before);
  });

  it('versions a direct quick fix against the buffer used to compute it (#449)', async () => {
    const oldText = ':: Start\n{prnit "hello"}\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': oldText });
    const session = await startLsp(dir, {}, { workspace: { workspaceEdit: { documentChanges: true } } });
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, oldText);
    const [diagnostic] = (await session.waitForDiagnostics(uri, hasCode('SP100'))).filter(d => d.code === 'SP100');
    const actions = () => session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    const fix = (await actions()).find(action => action.title === "Change to '{print}'");
    expect(fix?.edit?.documentChanges).toMatchObject([{ textDocument: { uri, version: 1 } }]);
    expect(fix?.edit?.changes).toBeUndefined();

    const edited = oldText.replace('{prnit', 'prefix {prnit');
    await didChangeFull(session, uri, 2, edited);
    expect(await actions()).toEqual([]);
    const document = TextDocument.create(uri, 'twee', 2, edited);
    const [edit] = fix!.edit!.documentChanges!;
    const applied = 'edits' in edit && edit.textDocument.version === document.version
      ? TextDocument.applyEdits(document, edit.edits) : document.getText();
    expect(applied).toBe(edited);
  });

  it('excludes dependency, build and hidden stories from scans and watcher ingestion (#123)', async () => {
    const story = ':: StoryVariables\n$x = 1\n:: Start\n{$x} [[Target]] [[DependencyOnly]]\n:: Target\nProject target.\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.twee': story });
    const excluded = ['node_modules/story-lib', 'dist', 'build', '.fixtures'];
    for (const folder of excluded) {
      mkdirSync(join(dir, folder), { recursive: true });
      writeFileSync(join(dir, folder, 'fixture.twee'),
        ':: StoryData\n{"format":"SugarCube"}\n:: StoryVariables\n$foreign = 2\n:: Start\nDependency start.\n:: Target\nDependency target.\n:: DependencyOnly\nExtra.\n');
    }
    const uri = uriFor(dir, 'story.twee');
    const session = await startLsp(dir);
    const assertProject = async (diags: LspDiagnostic[]) => {
      expect(diags.filter(d => d.code === 'SP300').map(d => d.message)).toEqual([
        expect.stringContaining('DependencyOnly'),
      ]);
      expect(diags.some(d => d.code === 'SP200')).toBe(false);
      const definition = await session.conn.sendRequest('textDocument/definition', {
        textDocument: { uri }, position: { line: 3, character: 9 },
      }) as { uri: string; range: { start: { line: number } } };
      expect(definition.uri).toBe(uri);
      expect(definition.range.start.line).toBe(4);
      expect(session.log()).not.toContain('language features disabled');
    };
    await assertProject(await session.waitForDiagnostics(uri, hasCode('SP300')));
    await didOpen(session, uri, story);
    for (const type of [1, 2, 3] as const) {
      const mark = session.publishes.length;
      for (const folder of excluded) {
        await watchedFileChanged(session, uriFor(dir, `${folder}/fixture.twee`), type);
      }
      await didChangeFull(session, uri, type + 1, story + '\n'.repeat(type));
      await assertProject(await session.waitForDiagnostics(uri, hasCode('SP300'), mark));
    }
    // The editor may deliberately open an excluded source; closing removes it again.
    const explicitUri = uriFor(dir, 'dist/explicit.tw');
    writeFileSync(join(dir, 'dist/explicit.tw'), ':: Explicit\nOpened in editor.\n');
    await didOpen(session, explicitUri, ':: Explicit\nOpened in editor.\n');
    await session.waitForDiagnostics(explicitUri, () => true);
    expect(await documentSymbolNames(session, explicitUri)).toEqual(['Explicit']);
    const mark = session.publishes.length;
    await didClose(session, explicitUri);
    await session.waitForDiagnostics(explicitUri, d => d.length === 0, mark);
    expect(await documentSymbolNames(session, explicitUri)).toEqual([]);
  });

  // -----------------------------------------------------------------------
  // #14: unsaved editor buffers stay authoritative
  // -----------------------------------------------------------------------

  it.each(['file', 'directory'] as const)('excludes a linked %s from watcher ingestion until explicitly opened (#178)', async kind => {
    const story = ':: StoryVariables\n$value = 1\n:: Start\n{$value}\n';
    const linkedStory = ':: Linked\n{$value}\n';
    const dir = makeTempWorkspace({ 'story.twee': story });
    const external = makeTempWorkspace({ 'linked.twee': linkedStory });
    const linkedPath = join(dir, kind === 'file' ? 'linked.twee' : 'linked');
    symlinkSync(kind === 'file' ? join(external, 'linked.twee') : external, linkedPath, kind === 'file' ? 'file' : 'dir');
    const linkedUri = uriFor(dir, kind === 'file' ? 'linked.twee' : 'linked/linked.twee');
    const session = await startLsp(dir);
    await session.waitForDiagnostics(uriFor(dir, 'story.twee'), () => true);
    expect(await documentSymbolNames(session, linkedUri)).toEqual([]);

    for (const type of [1, 2] as const) {
      await watchedFileChanged(session, linkedUri, type);
      expect(await documentSymbolNames(session, linkedUri)).toEqual([]);
      const rename = await session.conn.sendRequest('textDocument/rename', {
        textDocument: { uri: uriFor(dir, 'story.twee') },
        position: { line: 1, character: 2 }, newName: 'renamed',
      }) as { changes: Record<string, unknown[]> };
      expect(Object.keys(rename.changes)).toEqual([uriFor(dir, 'story.twee')]);
    }

    await didOpen(session, linkedUri, ':: Unsaved\nEditor text.\n');
    expect(await documentSymbolNames(session, linkedUri)).toEqual(['Unsaved']);
    await watchedFileChanged(session, linkedUri, 2);
    expect(await documentSymbolNames(session, linkedUri)).toEqual(['Unsaved']);
    await didClose(session, linkedUri);
    expect(await documentSymbolNames(session, linkedUri)).toEqual([]);
  });

  it.each(['file', 'directory'] as const)('removes an indexed source replaced by a linked %s (#178)', async kind => {
    const dir = makeTempWorkspace({ 'story.twee': ':: Start\n[[Local]]\n' });
    const external = makeTempWorkspace({ 'linked.twee': ':: External\nOutside the project.\n' });
    const sourcePath = join(dir, kind === 'file' ? 'linked.twee' : 'linked');
    if (kind === 'directory') mkdirSync(sourcePath);
    const sourceUri = uriFor(dir, kind === 'file' ? 'linked.twee' : 'linked/linked.twee');
    writeFileSync(kind === 'file' ? sourcePath : join(sourcePath, 'linked.twee'), ':: Local\nProject text.\n');
    const session = await startLsp(dir);
    await session.waitForDiagnostics(sourceUri, () => true);
    expect(await documentSymbolNames(session, sourceUri)).toEqual(['Local']);

    rmSync(sourcePath, { recursive: true });
    symlinkSync(kind === 'file' ? join(external, 'linked.twee') : external, sourcePath, kind === 'file' ? 'file' : 'dir');
    await watchedFileChanged(session, sourceUri, 2);
    expect(await documentSymbolNames(session, sourceUri)).toEqual([]);
  });

  it('keeps an unsaved buffer opened before the initial scan finishes (#14)', async () => {
    const dir = makeTempWorkspace({ 'story.twee': ':: Disk\nOn disk.\n' });
    const uri = uriFor(dir, 'story.twee');
    const session = await startLsp(dir);

    await didOpen(session, uri, ':: Unsaved\nIn the editor.\n');
    // Wait for the initial scan to finish (modelReady publishes the URI)
    await session.waitForDiagnostics(uri, () => true, 0);
    await sleep(400);

    expect(await documentSymbolNames(session, uri)).toEqual(['Unsaved']);
  });

  it.each(['z-foreign', 'a-project-extra'])('removes a closed editor-only story in %s and restores Spindle features (#373)', async sibling => {
    const parent = makeTempWorkspace({ 'package.json': '{}' });
    const dir = join(parent, 'a-project');
    const external = join(parent, sibling, 'build');
    mkdirSync(dir);
    mkdirSync(external, { recursive: true });
    const story = ':: StoryData\n{"format":"Spindle"}\n:: StoryVariables\n:: Start\nHello\n';
    const foreign = ':: StoryData\n{"format":"SugarCube"}\n:: ForeignOnly\nHello\n';
    writeFileSync(join(dir, 'story.tw'), story);
    writeFileSync(join(external, 'story.tw'), foreign);
    const session = await startLsp(dir);
    const symbols = () => session.conn.sendRequest('workspace/symbol', { query: '' });
    const local = await symbols();
    expect(local).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Start' })]));

    const uri = uriFor(external, 'story.tw');
    await didOpen(session, uri, foreign);
    expect(await symbols()).toBeNull();
    await didClose(session, uri);
    expect(await symbols()).toEqual(local);
    expect(await documentSymbolNames(session, uri)).toEqual([]);

    for (const type of [1, 2] as const) {
      await watchedFileChanged(session, uri, type);
      expect(await symbols()).toEqual(local);
    }
  });

  it.each(['declared sibling', 'declared nested folder', 'independent nested project', 'unrelated unmarked sibling'])(
    'keeps navigation and rename in the selected root with a %s (#423, #425, #552)', async kind => {
      const dir = makeTempWorkspace({ 'story.tw': ':: Start\n[[Lobby]]\n:: Lobby\nLocal\n', 'package.json': '{}' });
      const independent = kind === 'independent nested project';
      const nested = independent || kind === 'declared nested folder';
      const other = nested ? join(dir, 'nested') : makeTempWorkspace();
      if (nested) mkdirSync(other);
      const foreign = ':: Start\n[[Lobby]]\n:: Lobby\nOther\n';
      writeFileSync(join(other, 'story.tw'), foreign);
      if (independent) writeFileSync(join(other, 'package.json'), '{}');
      const localUri = uriFor(dir, 'story.tw');
      const foreignUri = uriFor(other, 'story.tw');
      const session = await startLsp(dir, {}, {}, kind.startsWith('declared') ? [dir, other] : undefined);
      const at = { textDocument: { uri: localUri }, position: { line: 1, character: 4 } };
      const verify = async () => {
        const definition = await session.conn.sendRequest<Location>('textDocument/definition', at);
        expect(definition).toMatchObject({ uri: localUri, range: { start: { line: 2, character: 0 } } });
        const rename = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', { ...at, newName: 'Room' });
        expect(Object.keys(rename.changes!)).toEqual([localUri]);
        expect(rename.changes![localUri]).toHaveLength(2);
      };
      await verify();
      await didOpen(session, foreignUri, foreign);
      await verify();
      expect(await documentSymbolNames(session, foreignUri)).toEqual([]);
      await didClose(session, foreignUri);
      await watchedFileChanged(session, foreignUri, 2);
      await verify();
    },
  );

  it('keeps external compiler members in passage rename (#552)', async () => {
    const dir = makeTempWorkspace({ 'story.tw': ':: Start\n[[Lobby]]\n:: Lobby\n' });
    const external = makeTempWorkspace({ 'story.tw': ':: Chapter\n[[Lobby]]\n' });
    writeFileSync(join(dir, 'twee-ts.config.json'), JSON.stringify({ sources: ['story.tw', join(external, 'story.tw')] }));
    const localUri = uriFor(dir, 'story.tw');
    const foreignUri = uriFor(external, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, foreignUri, ':: Chapter\n[[Lobby]]\n');
    const rename = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri: localUri }, position: { line: 1, character: 4 }, newName: 'Room',
    });
    expect(rename.changes).toMatchObject({
      [localUri]: [{ newText: 'Room' }, { newText: 'Room' }],
      [foreignUri]: [{ newText: 'Room' }],
    });
  });

  it('clears stale results on compiler scan failure and restores live buffers on recovery (#553)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["a.tw","b.tw"]}',
      'a.tw': ':: Start\n',
      'b.tw': ':: Other\n{if true}\n',
    });
    const session = await startLsp(dir);
    const local = uriFor(dir, 'a.tw');
    const removed = uriFor(dir, 'b.tw');
    const symbols = () => session.conn.sendRequest<SymbolInformation[] | null>('workspace/symbol', { query: '' });
    await didOpen(session, local, ':: Live\n');
    expect((await symbols())?.map(s => s.name)).toContain('Other');
    await session.waitForDiagnostics(removed, hasCode('SP101'), 0);

    const before = session.publishes.length;
    writeFileSync(join(dir, 'twee-ts.config.json'), '{"sources":["a.tw","missing.tw"]}');
    await watchedFileChanged(session, uriFor(dir, 'twee-ts.config.json'), 2);
    await expect.poll(() => session.errors).toEqual([expect.stringContaining('missing.tw')]);
    expect(await symbols()).toBeNull();
    await session.waitForDiagnostics(removed, diagnostics => diagnostics.length === 0, before);
    await didChangeFull(session, local, 2, ':: Updated\n');
    expect(await symbols()).toBeNull();

    writeFileSync(join(dir, 'missing.tw'), ':: Recovered\n');
    await watchedFileChanged(session, uriFor(dir, 'missing.tw'), 1);
    await expect.poll(async () => (await symbols())?.map(s => s.name).sort()).toEqual(['Recovered', 'Updated']);
  });

  it('reconciles draft membership on failed scans while the chapter stays open (#655)', async () => {
    const config = 'twee-ts.config.json';
    const dir = makeTempWorkspace({
      [config]: '{"sources":["main.tw"]}', 'main.tw': ':: Start\n', 'chapter.tw': ':: Chapter\n',
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'chapter.tw');
    const text = '::  Live Chapter\n';
    await didOpen(session, uri, text);
    const format = () => session.conn.sendRequest<TextEdit[] | null>('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    const edit = [expect.objectContaining({ newText: ':: Live Chapter\n' })];
    expect(await format()).toEqual(edit);

    async function rescan(sources: string[], missing: string): Promise<void> {
      writeFileSync(join(dir, config), JSON.stringify({ sources: [...sources, missing] }));
      await watchedFileChanged(session, uriFor(dir, config), 2);
      await expect.poll(() => session.errors).toContainEqual(expect.stringContaining(missing));
    }
    await rescan(['main.tw', 'chapter.tw'], 'first-missing.tw');
    expect(await format()).toBeNull();
    await rescan(['main.tw'], 'second-missing.tw');
    expect(await format()).toEqual(edit);
  });

  it.each([false, true])('keeps draft features available after a compiler scan failure (initial failure=%s, #642)',
    async initialFailure => {
      const config = '{"sources":["story.tw"]}';
      const story = ':: ProjectOnly\n';
      const dir = makeTempWorkspace({ 'twee-ts.config.json': initialFailure ? '{' : config, 'story.tw': story });
      const session = await startLsp(dir);
      const project = uriFor(dir, 'story.tw');
      const uri = 'untitled:Draft';
      const textDocument = { uri };
      const text = '::  Draft\n[[Draft]]\n[[ProjectOnly]]\n';
      const definition = (line: number) => session.conn.sendRequest('textDocument/definition', {
        textDocument, position: { line, character: 3 },
      });
      const symbols = async () => (await session.conn.sendRequest<SymbolInformation[] | null>('workspace/symbol', { query: '' }))
        ?.map(symbol => symbol.name).sort();
      await didOpen(session, project, story);
      if (initialFailure) expect(await symbols()).toBeUndefined();
      await didOpen(session, uri, text);

      if (!initialFailure) {
        expect(await symbols()).toEqual(['Draft', 'ProjectOnly']);
        writeFileSync(join(dir, 'twee-ts.config.json'), '{');
        await watchedFileChanged(session, uriFor(dir, 'twee-ts.config.json'), 2);
      }
      await expect.poll(() => session.errors).toEqual([expect.stringContaining('Workspace scan failed')]);
      expect(await symbols()).toEqual(['Draft']);
      expect(await definition(1)).toMatchObject({ uri });
      expect(await definition(2)).toBeNull();
      const edits = await session.conn.sendRequest<TextEdit[]>('textDocument/formatting', {
        textDocument, options: { insertSpaces: true, tabSize: 2 },
      });
      expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, text), edits)).toBe(text.replace('::  Draft', ':: Draft'));
      await didChangeFull(session, uri, 2, ':: Updated\n[[Updated]]\n');
      expect(await symbols()).toEqual(['Updated']);
      expect(await definition(1)).toMatchObject({ uri });
      await didClose(session, uri);
      expect(await symbols()).toBeUndefined();
      await didOpen(session, uri, ':: Updated\n');

      writeFileSync(join(dir, 'twee-ts.config.json'), config);
      await watchedFileChanged(session, uriFor(dir, 'twee-ts.config.json'), 2);
      await expect.poll(symbols).toEqual(['ProjectOnly', 'Updated']);
      await didClose(session, uri);
      expect(await symbols()).toEqual(['ProjectOnly']);
    });

  it('loads stories when a linked workspace folder belongs to a marked project (#425)', async () => {
    const dir = makeTempWorkspace({ 'package.json': '{}' });
    const chapters = join(dir, 'chapters');
    mkdirSync(chapters);
    const alias = join(makeTempWorkspace(), 'chapters');
    symlinkSync(chapters, alias, 'dir');
    const story = ':: Start\n[[Lobby]]\n:: Lobby\nLocal\n';
    writeFileSync(join(chapters, 'story.tw'), story);
    const session = await startLsp(alias);
    const uri = uriFor(alias, 'story.tw');
    await didOpen(session, uri, story);
    expect(await documentSymbolNames(session, uri)).toEqual(['Start', 'Lobby']);
  });

  it('uses the same project context with the metadata tab open or closed (#437)', async () => {
    const metadata = ':: StoryData\n{"format":"SugarCube"}\n:: Lobby\nProject passage.\n';
    const dir = makeTempWorkspace({ 'meta.tw': metadata, 'package.json': '{}' });
    const chapters = join(dir, 'chapters');
    mkdirSync(chapters);
    const excluded = join(dir, 'excluded');
    mkdirSync(excluded);
    writeFileSync(join(excluded, 'z-meta.tw'), ':: StoryData\n{"format":"Spindle"}\n');
    writeFileSync(join(chapters, 'start.tw'), '::  Start\n[[Lobby]]\n');
    const uri = uriFor(chapters, 'start.tw');
    const metaUri = uriFor(dir, 'meta.tw');
    const session = await startLsp(chapters, {}, {}, [chapters, excluded]);
    const format = () => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });

    expect(await format()).toBeNull();
    await didOpen(session, metaUri, metadata);
    expect(await format()).toBeNull();
    await didClose(session, metaUri);
    expect(await format()).toBeNull();

    writeFileSync(join(dir, 'meta.tw'), metadata.replace('SugarCube', 'Spindle'));
    await watchedFileChanged(session, metaUri, 2);
    expect(await format()).toEqual([expect.objectContaining({ newText: ':: Start\n[[Lobby]]\n' })]);
    expect(await session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri }, position: { line: 1, character: 4 },
    })).toMatchObject({ uri: metaUri });
  });

  it('watches sibling stories after deleting the editor folder project marker (#437)', async () => {
    const dir = makeTempWorkspace({ 'package.json': '{}', 'meta.tw': ':: StoryData\n{"format":"SugarCube"}\n' });
    const chapters = join(dir, 'chapters');
    mkdirSync(chapters);
    writeFileSync(join(chapters, 'package.json'), '{}');
    writeFileSync(join(chapters, 'start.tw'), '::  Start\n');
    const session = await startLsp(chapters, {}, { workspace: { didChangeWatchedFiles: {
      dynamicRegistration: true, relativePatternSupport: true,
    } } });
    const format = () => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri: uriFor(chapters, 'start.tw') }, options: { tabSize: 2, insertSpaces: true },
    });
    const parentWatch = { globPattern: { baseUri: pathToFileURL(dir).href, pattern: TWEE_SOURCE_GLOB } };
    expect(await format()).toEqual([expect.objectContaining({ newText: ':: Start\n' })]);
    expect(session.watchers).not.toContainEqual(parentWatch);

    unlinkSync(join(chapters, 'package.json'));
    await watchedFileChanged(session, uriFor(chapters, 'package.json'), 3);
    await expect.poll(() => session.watchers).toContainEqual(parentWatch);
    expect(await format()).toBeNull();
    writeFileSync(join(dir, 'meta.tw'), ':: StoryData\n{"format":"Spindle"}\n');
    await watchedFileChanged(session, uriFor(dir, 'meta.tw'), 2);
    await expect.poll(format).toEqual([expect.objectContaining({ newText: ':: Start\n' })]);
  });

  it.each([false, true])('uses one identity for definition and rename through a story symlink (#438, compiler configured=%s)', async configured => {
    const disk = ':: Start\n[[Lobby]]\n:: Lobby\nFrom disk.\n';
    const editor = ':: Start\n[[Lobby]]\n\n:: Lobby\nFrom editor.\n';
    const dir = makeTempWorkspace({ 'a.tw': disk });
    const diskUri = uriFor(dir, 'a.tw');
    const editorUri = uriFor(dir, 'z.tw');
    symlinkSync('a.tw', join(dir, 'z.tw'));
    if (configured) writeFileSync(join(dir, 'twee-ts.config.json'), '{"sources":["z.tw","a.tw"]}');
    const session = await startLsp(dir);
    const at = { textDocument: { uri: diskUri }, position: { line: 1, character: 4 } };
    const verify = async (uri: string, line: number) => {
      expect(await session.conn.sendRequest('textDocument/definition', at)).toMatchObject({
        uri, range: { start: { line } },
      });
      const rename = await session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', { ...at, newName: 'Room' });
      expect(Object.keys(rename.changes!)).toEqual([uri]);
      expect(rename.changes![uri]).toHaveLength(2);
    };

    await verify(diskUri, 2);
    await didOpen(session, editorUri, editor);
    await verify(editorUri, 3);
    await watchedFileChanged(session, diskUri, 2);
    await verify(editorUri, 3);
    await didOpen(session, diskUri, disk);
    const unformatted = editor.replace(':: Start', '::  Start');
    await didChangeFull(session, editorUri, 2, unformatted);
    const format = (uri: string) => session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri }, options: { tabSize: 2, insertSpaces: true },
    });
    expect(await format(diskUri)).toBeNull();
    expect(await format(editorUri)).toEqual([expect.objectContaining({ newText: editor })]);
    expect(await session.conn.sendRequest('textDocument/rename', { ...at, newName: 'Room' })).toBeNull();
    await didClose(session, diskUri);
    unlinkSync(join(dir, 'z.tw'));
    await didClose(session, editorUri);
    await verify(diskUri, 2);
  });

  it.each([false, true])('retires an open alias buffer after a retarget (target already selected=%s) (#571)', async alreadySelected => {
    const old = ':: Old\n';
    const target = alreadySelected ? 'new.tw' : 'new.txt';
    const sources = ['start.tw', 'alias.tw', ...(alreadySelected ? [target] : [])];
    const dir = makeTempWorkspace({
      'twee-ts.config.json': JSON.stringify({ sources }),
      'start.tw': ':: Start\n',
      'old.txt': old,
      [target]: ':: New\n',
    });
    const alias = join(dir, 'alias.tw');
    const uri = pathToFileURL(alias).href;
    symlinkSync('old.txt', alias);
    const session = await startLsp(dir);
    await didOpen(session, uri, old);
    const symbols = () => session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' });
    expect(await symbols()).toContainEqual(expect.objectContaining({
      name: 'Old', location: expect.objectContaining({ uri }),
    }));

    unlinkSync(alias);
    symlinkSync(target, alias);
    await session.conn.sendNotification('workspace/didChangeWatchedFiles', {
      changes: alreadySelected ? [{ uri, type: 2 }] : [{ uri, type: 3 }, { uri, type: 1 }],
    });
    const names = async () => (await symbols()).map(symbol => symbol.name).sort();
    await expect.poll(names).toEqual(['New', 'Start']);
    await didChangeFull(session, uri, 2, ':: Stale edit\n');
    expect(await names()).toEqual(['New', 'Start']);

    await didClose(session, uri);
    await didOpen(session, uri, ':: New edit\n');
    expect(await names()).toEqual(['New edit', 'Start']);
  });

  it('rescans a closed compiler alias retargeted to an already selected source (#575)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["start.tw","alias.tw","new.tw"]}',
      'start.tw': ':: Start\n[[Old]]\n',
      'old.txt': ':: Old\n',
      'new.tw': ':: New\n',
    });
    const alias = join(dir, 'alias.tw');
    symlinkSync('old.txt', alias);
    const session = await startLsp(dir);
    const names = async () => (await session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' }))
      .map(symbol => symbol.name).sort();
    const definition = () => session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri: uriFor(dir, 'start.tw') }, position: { line: 1, character: 4 },
    });
    expect(await names()).toEqual(['New', 'Old', 'Start']);
    expect(await definition()).toMatchObject({ uri: uriFor(dir, 'old.txt') });

    unlinkSync(alias);
    symlinkSync('new.tw', alias);
    await watchedFileChanged(session, pathToFileURL(alias).href, 2);
    await expect.poll(names).toEqual(['New', 'Start']);
    expect(await definition()).toBeNull();
  });

  it('refreshes compiler order when a deduplicated alias is retargeted (#696)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["."]}',
      '00-start.tw': ':: Start\n[[Room]]\n',
      '01-original.tw': ':: Original\n',
      '03-later.tw': ':: Room\nMiddle\n',
      '04-target.tw': ':: Room\nLast\n',
    });
    const alias = join(dir, '02-alias.tw');
    symlinkSync('01-original.tw', alias);
    const session = await startLsp(dir);
    const definition = () => session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri: uriFor(dir, '00-start.tw') }, position: { line: 1, character: 4 },
    });
    const winner = async () => {
      const { story } = await compile({ sources: [dir], outputMode: 'twee3' });
      return story.passages.find(passage => passage.name === 'Room')?.text.trim();
    };
    expect(await winner()).toBe('Last');
    expect(await definition()).toMatchObject({ uri: uriFor(dir, '04-target.tw') });

    unlinkSync(alias);
    symlinkSync('04-target.tw', alias);
    await watchedFileChanged(session, pathToFileURL(alias).href, 2);
    expect(await winner()).toBe('Middle');
    await expect.poll(definition).toMatchObject({ uri: uriFor(dir, '03-later.tw') });
  });

  it.each([false, true])('restores the latest remaining alias (oldest tab edited=%s) (#576)', async edited => {
    const dir = makeTempWorkspace({ 'story.tw': ':: Disk\n' });
    symlinkSync('story.tw', join(dir, 'first.tw'));
    symlinkSync('story.tw', join(dir, 'second.tw'));
    const session = await startLsp(dir);
    const physical = uriFor(dir, 'story.tw');
    const first = uriFor(dir, 'first.tw');
    const second = uriFor(dir, 'second.tw');
    const expectOwner = async (uri: string, name: string) => {
      expect(await session.conn.sendRequest('workspace/symbol', { query: '' })).toEqual([
        expect.objectContaining({ name, location: expect.objectContaining({ uri }) }),
      ]);
    };
    await didOpen(session, physical, ':: Physical\n');
    await didOpen(session, first, ':: First\n');
    if (edited) await didChangeFull(session, physical, 2, ':: Edited physical\n');
    await didOpen(session, second, ':: Second\n');
    await expectOwner(second, 'Second');

    await didClose(session, second);
    await expectOwner(edited ? physical : first, edited ? 'Edited physical' : 'First');
    await didClose(session, edited ? physical : first);
    await expectOwner(edited ? first : physical, edited ? 'First' : 'Physical');
  });

  it('rejects rename edits through two hard links to one file (#578)', async () => {
    const story = ':: Start\n[[Hall]]\n:: Hall\n';
    const dir = makeTempWorkspace({ 'story.tw': story, 'chapter.tw': ':: Chapter\n[[Hall]]\n' });
    const alias = join(dir, 'alias.tw');
    linkSync(join(dir, 'story.tw'), alias);
    const session = await startLsp(dir);
    const chapter = uriFor(dir, 'chapter.tw');
    const rename = () => session.conn.sendRequest<WorkspaceEdit>('textDocument/rename', {
      textDocument: { uri: chapter }, position: { line: 1, character: 4 }, newName: 'Long Hallway',
    });
    await expect(rename()).rejects.toThrow(/hard links/);

    // The same text in two independent files needs an edit in each.
    unlinkSync(alias);
    writeFileSync(alias, story);
    await watchedFileChanged(session, pathToFileURL(alias).href, 2);
    expect(Object.keys((await rename()).changes!).sort()).toEqual([uriFor(dir, 'alias.tw'), chapter, uriFor(dir, 'story.tw')]);
  });

  it('rejects rename from or through a retargeted editor alias before a watcher update (#580)', async () => {
    const story = ':: Start\n[[Hall]]\n:: Hall\n';
    const dir = makeTempWorkspace({ 'story.tw': story, 'chapter.tw': ':: Chapter\n[[Hall]]\n', 'other.tw': ':: Other\n' });
    const path = join(dir, 'alias.tw');
    symlinkSync('story.tw', path);
    const session = await startLsp(dir, {}, { workspace: { workspaceEdit: { documentChanges: true } } });
    const physical = uriFor(dir, 'story.tw');
    const alias = uriFor(dir, 'alias.tw');
    const chapter = uriFor(dir, 'chapter.tw');
    await didOpen(session, physical, story);
    await didOpen(session, alias, story);
    const request = (uri: string) => ({ textDocument: { uri }, position: { line: 1, character: 4 } });
    const rename = (uri: string) => session.conn.sendRequest<WorkspaceEdit | null>('textDocument/rename', {
      ...request(uri), newName: 'Long Hallway',
    });
    expect((await rename(physical))?.documentChanges).toContainEqual(expect.objectContaining({
      textDocument: { uri: alias, version: 1 },
    }));

    unlinkSync(path);
    symlinkSync('other.tw', path);
    for (const uri of [alias, physical]) {
      expect(await session.conn.sendRequest('textDocument/prepareRename', request(uri))).toBeNull();
      expect(await rename(uri)).toBeNull();
    }
    await expect(rename(chapter)).rejects.toThrow(/source path.*changed/);
  });

  it('rejects a cross-file quick fix targeting a retargeted editor alias (#588)', async () => {
    const variables = ':: StoryVariables\n$known = 1\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","vars.tw"]}',
      'story.tw': ':: Start\n{print $missing}\n',
      'old.txt': variables,
      'new.txt': ':: Other\n',
    });
    const path = join(dir, 'vars.tw');
    symlinkSync('old.txt', path);
    const session = await startLsp(dir, {}, { workspace: { workspaceEdit: { documentChanges: true } } });
    const alias = pathToFileURL(path).href;
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, alias, variables);
    const diagnostics = (await session.waitForDiagnostics(uri, hasCode('SP200'))).filter(d => d.code === 'SP200');
    const actions = () => session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
    });
    expect(await actions()).toContainEqual(expect.objectContaining({
      title: "Declare '$missing' in StoryVariables",
      edit: { documentChanges: [expect.objectContaining({ textDocument: { uri: alias, version: 1 } })] },
    }));

    unlinkSync(path);
    symlinkSync('new.txt', path);
    expect(await actions()).toEqual([]);
  });

  it('keeps a compiler-omitted replacement available only as a source symbol (#584)', async () => {
    const story = ':: Start\n[[Hall]]\n:: Hall\nEarlier text\n:: Hall [Twine.private]\nPrivate text\n';
    const dir = makeTempWorkspace({ 'story.tw': story });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    expect(await session.conn.sendRequest('textDocument/definition', {
      textDocument: { uri }, position: { line: 1, character: 4 },
    })).toBeNull();
    const symbols = await session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: 'Hall' });
    expect(symbols).toContainEqual(expect.objectContaining({
      name: 'Hall', location: expect.objectContaining({ uri, range: expect.objectContaining({ start: { line: 4, character: 0 } }) }),
    }));
  });

  it('clears and restores diagnostics when an open source changes compiler role (#572)', async () => {
    const story = ':: Mixed\n{unknownMacro}\n';
    const dir = makeTempWorkspace({ 'start.tw': ':: Start\n', 'mixed.tw': story });
    symlinkSync('mixed.tw', join(dir, 'script.js'));
    const configPath = join(dir, 'twee-ts.config.json');
    const select = (source: string) => writeFileSync(configPath, JSON.stringify({ sources: ['start.tw', source] }));
    select('mixed.tw');
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'mixed.tw');
    await didOpen(session, uri, story);
    await session.waitForDiagnostics(uri, hasCode('SP100'));

    let from = session.publishes.length;
    select('script.js');
    await watchedFileChanged(session, pathToFileURL(configPath).href, 2);
    await session.waitForDiagnostics(uri, diagnostics => diagnostics.length === 0, from);

    from = session.publishes.length;
    select('mixed.tw');
    await watchedFileChanged(session, pathToFileURL(configPath).href, 2);
    await session.waitForDiagnostics(uri, hasCode('SP100'), from);
  });

  it('retains editor ownership on first save through a linked workspace (#446)', async () => {
    const dir = makeTempWorkspace({ 'package.json': '{}' });
    mkdirSync(join(dir, 'src'));
    symlinkSync('src', join(dir, 'linked'), 'dir');
    const session = await startLsp(join(dir, 'linked'));
    const editorUri = uriFor(dir, 'linked/new.tw');
    const diskUri = uriFor(dir, 'src/new.tw');
    const symbols = () => session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' });
    const expected = (uri: string) => [expect.objectContaining({ name: 'Added', location: expect.objectContaining({ uri }) })];
    await didOpen(session, editorUri, ':: Added\nFrom editor.\n');
    expect(await symbols()).toEqual(expected(editorUri));
    writeFileSync(fileURLToPath(diskUri), ':: Added\nFrom disk.\n');
    await watchedFileChanged(session, diskUri, 1);
    await watchedFileChanged(session, editorUri, 1);
    expect(await symbols()).toEqual(expected(editorUri));
    await didClose(session, editorUri);
    expect(await symbols()).toEqual(expected(diskUri));
  });

  it('withholds partial rename edits while discovering the parent project (#451)', async () => {
    const dir = makeTempWorkspace({ 'package.json': '{}', 'outside.tw': ':: Outside\n[[Lobby]]\n' });
    const chapters = join(dir, 'chapters');
    mkdirSync(chapters);
    writeFileSync(join(chapters, 'package.json'), '{}');
    writeFileSync(join(chapters, 'start.tw'), ':: Lobby\nHello\n');
    const session = await startLsp(chapters);
    const uri = uriFor(chapters, 'start.tw');
    const rename = () => session.conn.sendRequest<WorkspaceEdit | null>('textDocument/rename', {
      textDocument: { uri }, position: { line: 0, character: 4 }, newName: 'Room',
    });
    const full = { changes: expect.objectContaining({
      [uri]: [expect.objectContaining({ newText: 'Room' })],
      [uriFor(dir, 'outside.tw')]: [expect.objectContaining({ newText: 'Room' })],
    }) };
    expect(Object.keys((await rename())!.changes!)).toEqual([uri]);
    unlinkSync(join(chapters, 'package.json'));
    await watchedFileChanged(session, uriFor(chapters, 'package.json'), 3);
    const immediate = await rename();
    if (immediate !== null) expect(immediate).toMatchObject(full);
    await expect.poll(rename).toMatchObject(full);
  });

  it('suppresses edits while a StoryData source is unreadable (#439 and #451)', async () => {
    const dir = makeTempWorkspace({ 'start.tw': '::  Start\nLeave this  \n' });
    const meta = ':: StoryData\n{"format":"SugarCube"}\n:: Credits\n';
    const invalid = Buffer.concat([Buffer.from(meta + 'Caf'), Buffer.from([0xe9, 0x0a])]);
    writeFileSync(join(dir, 'meta.tw'), invalid);
    const session = await startLsp(dir);
    const options = { textDocument: { uri: uriFor(dir, 'start.tw') }, options: { tabSize: 2, insertSpaces: true } };
    const format = () => session.conn.sendRequest('textDocument/formatting', options);
    const rename = () => session.conn.sendRequest('textDocument/rename', {
      textDocument: options.textDocument, position: { line: 0, character: 5 }, newName: 'Room',
    });
    expect(await format()).toBeNull();
    expect(await rename()).toBeNull();
    expect(await session.conn.sendRequest('textDocument/rangeFormatting', {
      ...options, range: { start: { line: 1, character: 10 }, end: { line: 1, character: 12 } },
    })).toBeNull();

    const metaUri = uriFor(dir, 'meta.tw');
    const spindle = meta.replace('SugarCube', 'Spindle');
    await didOpen(session, metaUri, spindle);
    expect(await format()).toEqual([expect.objectContaining({ newText: ':: Start\nLeave this\n' })]);
    expect(await rename()).toMatchObject({ changes: expect.objectContaining({ [options.textDocument.uri]: expect.any(Array) }) });
    await didClose(session, metaUri);
    expect(await format()).toBeNull();
    writeFileSync(join(dir, 'meta.tw'), spindle);
    await watchedFileChanged(session, metaUri, 2);
    expect(await format()).toEqual([expect.objectContaining({ newText: ':: Start\nLeave this\n' })]);

    const directory = join(dir, 'folder.tw');
    mkdirSync(directory);
    await watchedFileChanged(session, pathToFileURL(directory).href, 1);
    expect(await format()).toEqual([expect.objectContaining({ newText: ':: Start\nLeave this\n' })]);
  });

  it('clears Spindle diagnostics and analysis while a source prevents format detection (#559)', async () => {
    const dir = makeTempWorkspace({
      'package.json': '{}',
      'start.tw': ':: StoryVariables\n:: Start\n{unknownMacro}\n',
    });
    const uri = uriFor(dir, 'start.tw');
    const metaUri = uriFor(dir, 'meta.tw');
    const metaPath = join(dir, 'meta.tw');
    const metadata = (format: string) => `:: StoryData\n{"format":"${format}"}\n:: Credits\n`;
    const invalid = Buffer.from(metadata('SugarCube') + 'Café\n', 'latin1');
    writeFileSync(metaPath, invalid);

    const session = await startLsp(dir);
    const symbols = () => session.conn.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
    expect(await symbols()).toBeNull();
    expect(await session.waitForDiagnostics(uri, () => true)).toEqual([]);
    expect(session.errors).toEqual([expect.stringContaining(`Cannot determine the story format: ${metaPath}`)]);

    let from = session.publishes.length;
    writeFileSync(metaPath, metadata('Spindle'));
    await watchedFileChanged(session, metaUri, 2);
    await session.waitForDiagnostics(uri, hasCode('SP100'), from);
    expect(await symbols()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Start' })]));

    from = session.publishes.length;
    writeFileSync(metaPath, invalid);
    await watchedFileChanged(session, metaUri, 2);
    await session.waitForDiagnostics(uri, diagnostics => diagnostics.length === 0, from);
    expect(await symbols()).toBeNull();

    from = session.publishes.length;
    writeFileSync(metaPath, metadata('SugarCube'));
    await watchedFileChanged(session, metaUri, 2);
    await session.waitForDiagnostics(uri, diagnostics => diagnostics.length === 0, from);
    expect(await symbols()).toBeNull();
  });

  it('refuses partial renames while a workspace story source is skipped (#524)', async () => {
    const dir = makeTempWorkspace({
      'package.json': '{}',
      'story.tw': '::  Start\n:: Target\n',
    });
    const legacy = ':: Legacy\nCafé [[Target]]\n';
    writeFileSync(join(dir, 'legacy.tw'), Buffer.from(legacy, 'latin1'));
    const session = await startLsp(dir);
    const textDocument = { uri: uriFor(dir, 'story.tw') };
    const position = { line: 1, character: 4 };
    const prepare = () => session.conn.sendRequest('textDocument/prepareRename', { textDocument, position });
    const rename = () => session.conn.sendRequest<WorkspaceEdit | null>('textDocument/rename', {
      textDocument, position, newName: 'Lobby',
    });
    expect(await prepare()).toBeNull();
    expect(await rename()).toBeNull();
    expect(await session.conn.sendRequest('textDocument/formatting', {
      textDocument, options: { tabSize: 2, insertSpaces: true },
    })).toEqual([expect.objectContaining({ newText: ':: Start\n:: Target\n' })]);

    const legacyUri = uriFor(dir, 'legacy.tw');
    await didOpen(session, legacyUri, legacy);
    expect(await prepare()).toMatchObject({ placeholder: 'Target' });
    expect((await rename())?.changes?.[legacyUri]).toEqual([expect.objectContaining({ newText: 'Lobby' })]);
    await didClose(session, legacyUri);
    expect(await rename()).toBeNull();
    writeFileSync(join(dir, 'legacy.tw'), legacy);
    await watchedFileChanged(session, legacyUri, 2);
    expect((await rename())?.changes?.[legacyUri]).toEqual([expect.objectContaining({ newText: 'Lobby' })]);
  });

  it('loads and reloads an inherited macro config and edits that same file (#429)', async () => {
    const configFile = 'spindle.config.yaml';
    const dir = makeTempWorkspace({ [configFile]: 'macros:\n  acme: {}\n' });
    const chapters = join(dir, 'chapters');
    mkdirSync(chapters);
    const story = ':: StoryVariables\n:: Start\n{acme}\n{newMacro}\n';
    writeFileSync(join(chapters, 'story.tw'), story);
    const session = await startLsp(chapters);
    const uri = uriFor(chapters, 'story.tw');
    const configUri = uriFor(dir, configFile);
    const diagnostics = (await session.waitForDiagnostics(uri, hasCode('SP100'))).filter(d => d.code === 'SP100');
    expect(diagnostics.map(d => d.message)).toEqual(['Unknown macro {newMacro}.']);
    const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
    });
    const fix = actions.find(action => action.title === `Add 'newMacro' to ${configFile}`);
    expect(Object.keys(fix?.edit?.changes ?? {})).toEqual([configUri]);

    const mark = session.publishes.length;
    writeFileSync(join(dir, configFile), 'macros:\n  acme: {}\n  newMacro: {}\n');
    await watchedFileChanged(session, configUri, 2);
    await session.waitForDiagnostics(uri, lacksCode('SP100'), mark);
  });

  it('reports invalid macro schemas at startup and on config reload (#527)', async () => {
    const config = 'spindle.config.json';
    const dir = makeTempWorkspace({
      'story.tw': ':: Start\n{caption true}\n',
      [config]: '{"macros":{"caption":{"parameters":["boolean number"]}}}',
    });
    const session = await startLsp(dir);
    await expect.poll(() => session.errors).toEqual([
      expect.stringContaining('Invalid macro parameter schema for {caption}'),
    ]);
    const configUri = uriFor(dir, config);
    writeFileSync(join(dir, config), '{"macros":{"caption":{"parameters":["boolean)"]}}}');
    await watchedFileChanged(session, configUri, 2);
    await expect.poll(() => session.errors[1]).toContain('Unexpected closing parenthesis');

    writeFileSync(join(dir, config), '{"macros":{"caption":{"parameters":["number|(string)"]}}}');
    await watchedFileChanged(session, configUri, 2);
    await session.waitForDiagnostics(uriFor(dir, 'story.tw'), hasCode('SP109'));
    expect(session.errors).toHaveLength(2);
  });

  it('reports mismatched macro names and retains valid macros on reload (#573)', async () => {
    const config = 'spindle.config.json';
    const mismatch = '{"macros":{"caption":{"name":"legend"}}}';
    const story = ':: Start\n{caption}\n';
    const dir = makeTempWorkspace({ 'story.tw': story, [config]: mismatch });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const configUri = uriFor(dir, config);
    const message = 'macros.caption.name must match its mapping key';
    await expect.poll(() => session.errors[0]).toContain(message);
    await session.waitForDiagnostics(uri, hasCode('SP100'));

    let from = session.publishes.length;
    writeFileSync(join(dir, config), '{"macros":{"caption":{"name":"Caption"}}}');
    await watchedFileChanged(session, configUri, 2);
    await session.waitForDiagnostics(uri, lacksCode('SP100'), from);

    writeFileSync(join(dir, config), mismatch);
    await watchedFileChanged(session, configUri, 2);
    await expect.poll(() => session.errors[1]).toContain(message);
    from = session.publishes.length;
    await didOpen(session, uri, story + '{missing}\n');
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP100'), from);
    expect(diagnostics.filter(d => d.code === 'SP100').map(d => d.message)).toEqual(['Unknown macro {missing}.']);
  });

  it('scopes range edits and formats only story documents (#427, #428)', async () => {
    const story = '::  Start\nHello  \n::  Next\nLeave this  \n';
    const js = 'export const text = `a\n    b`;\n';
    const dir = makeTempWorkspace({ 'story.tw': story, 'macros.js': js });
    const session = await startLsp(dir);
    const formatting = (uri: string, range?: LspDiagnostic['range']) =>
      session.conn.sendRequest<TextEdit[]>(range ? 'textDocument/rangeFormatting' : 'textDocument/formatting', {
        textDocument: { uri }, options: { tabSize: 2, insertSpaces: true }, ...(range ? { range } : {}),
      });
    const selection = { start: { line: 1, character: 0 }, end: { line: 1, character: 7 } };
    const storyUri = uriFor(dir, 'story.tw');
    const edits = await formatting(storyUri, selection);
    expect(edits).toEqual([{
      range: { start: { line: 1, character: 5 }, end: selection.end },
      newText: '',
    }]);
    expect(TextDocument.applyEdits(TextDocument.create(storyUri, 'twee', 1, story), edits))
      .toBe('::  Start\nHello\n::  Next\nLeave this  \n');

    const jsUri = uriFor(dir, 'macros.js');
    expect(await formatting(jsUri)).toEqual([]);
    expect(await formatting(jsUri, selection)).toEqual([]);
    for (const language of ['twee', 'spindle']) {
      for (const uri of [`untitled:${language}`, uriFor(dir, `associated-${language}.story`)]) {
        await didOpen(session, uri, story, language);
        expect(await formatting(uri)).toEqual([expect.objectContaining({ newText: ':: Start\nHello\n:: Next\nLeave this\n' })]);
      }
    }
  });

  it('uses one file identity from the initial scan through close and watch events (#414)', async () => {
    const name = 'a@chapter.tw';
    const dir = makeTempWorkspace({ [name]: ':: Disk\nOn disk.\n', 'story.tw': ':: Start\n[[Edited]]\n[[Disk]]\n' });
    const diskUri = uriFor(dir, name);
    const editorUri = diskUri.replace(/^file:\/\//, 'file://localhost').replaceAll('@', '%40');
    const session = await startLsp(dir);
    const symbols = async () => (await session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' }))
      .filter(symbol => [diskUri, editorUri].includes(symbol.location.uri))
      .map(symbol => [symbol.name, symbol.location.uri]);
    const definition = (line: number) => session.conn.sendRequest<Location | null>('textDocument/definition', {
      textDocument: { uri: uriFor(dir, 'story.tw') }, position: { line, character: 4 },
    });
    await didOpen(session, editorUri, ':: Unsaved\nIn editor.\n');
    expect(await symbols()).toEqual([['Unsaved', editorUri]]);
    expect(await documentSymbolNames(session, editorUri)).toEqual(['Unsaved']);
    expect(await definition(2)).toBeNull();
    await didChangeFull(session, editorUri, 2, ':: Edited\nChanged in editor.\n');
    writeFileSync(join(dir, name), ':: DiskChanged\nChanged on disk.\n');
    await watchedFileChanged(session, diskUri, 2);
    expect(await symbols()).toEqual([['Edited', editorUri]]);
    expect(await definition(1)).toMatchObject({ uri: editorUri });

    const nested = join(dir, 'nested');
    mkdirSync(nested);
    writeFileSync(join(nested, 'story.tw'), ':: Nested\nNested story.\n');
    writeFileSync(join(nested, 'package.json'), '{}');
    await watchedFileChanged(session, uriFor(nested, 'package.json'), 1);
    unlinkSync(join(nested, 'package.json'));
    await watchedFileChanged(session, uriFor(nested, 'package.json'), 3);
    await session.waitForDiagnostics(uriFor(nested, 'story.tw'), () => true);
    expect(await symbols()).toEqual([['Edited', editorUri]]);

    await didClose(session, editorUri);
    expect(await symbols()).toEqual([['DiskChanged', diskUri]]);
    writeFileSync(join(dir, name), ':: Watched\nChanged again.\n');
    await watchedFileChanged(session, editorUri, 2);
    expect(await symbols()).toEqual([['Watched', diskUri]]);
    unlinkSync(join(dir, name));
    await watchedFileChanged(session, editorUri, 3);
    expect(await symbols()).toEqual([]);
    writeFileSync(join(dir, 'story.tw'), ':: Start\n[[Shared]]\n:: Shared\nLater in source order.\n');
    const storyUri = uriFor(dir, 'story.tw');
    await watchedFileChanged(session, storyUri, 2);
    await didOpen(session, editorUri, ':: Shared\nEarlier in source order.\n');
    expect(await definition(1)).toMatchObject({ uri: storyUri });
  });

  it('creates a missing config in the parent project and rejects a stale create (#415 and #445)', async () => {
    const text = ':: Start\n{unknownOne}\n{unknownTwo}\n[[Lobby]]\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'lobby.tw': ':: StoryVariables\n:: Lobby\nHello\n' });
    const chapters = join(dir, 'chapters');
    mkdirSync(chapters);
    writeFileSync(join(chapters, 'story.tw'), text);
    const session = await startLsp(chapters, {}, { workspace: { workspaceEdit: { documentChanges: true, resourceOperations: ['create'] } } });
    const uri = uriFor(chapters, 'story.tw');
    await didOpen(session, uri, text);
    const diagnostics = await session.waitForDiagnostics(uri, ds => ds.filter(d => d.code === 'SP100').length === 2);
    const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri },
      range: { start: { line: 1, character: 0 }, end: { line: 3, character: 0 } },
      context: { diagnostics: diagnostics.filter(d => d.code === 'SP100') },
    });
    const path = join(dir, 'spindle.config.yaml');
    const apply = (name: string) => {
      const action = actions.find(candidate => candidate.title === `Add '${name}' to spindle.config.yaml`);
      const changes = action?.edit?.documentChanges;
      expect(changes).toHaveLength(2);
      const [create, insert] = changes!;
      if (!('kind' in create) || create.kind !== 'create' || !('edits' in insert)) {
        throw new Error('Expected an ordered create and insertion');
      }
      expect(create.uri).toBe(pathToFileURL(path).href);
      try {
        writeFileSync(path, '', { flag: create.options?.overwrite ? 'w' : 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!create.options?.ignoreIfExists) return false;
      }
      const document = TextDocument.create(create.uri, 'yaml', 0, readFileSync(path, 'utf8'));
      writeFileSync(path, TextDocument.applyEdits(document, insert.edits));
      return true;
    };
    expect(apply('unknownOne')).toBe(true);
    expect(apply('unknownTwo')).toBe(false);
    expect(parseYaml(readFileSync(path, 'utf8'))).toEqual({ macros: { unknownOne: { description: '' } } });
    const mark = session.publishes.length;
    await watchedFileChanged(session, pathToFileURL(path).href, 1);
    const refreshed = await session.waitForDiagnostics(uri, ds => ds.filter(d => d.code === 'SP100').length === 1, mark);
    expect(refreshed.some(d => d.code === 'SP300')).toBe(false);
    const symbols = await session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: 'Lobby' });
    expect(symbols).toEqual([expect.objectContaining({ name: 'Lobby' })]);
  });

  it.each([
    {}, { documentChanges: true }, { resourceOperations: ['create'] },
  ])('omits config creation with incomplete workspace edit capabilities %j (#441)', async workspaceEdit => {
    const story = ':: Start\n{prnit 1}\n';
    const dir = makeTempWorkspace({ 'story.tw': story });
    const session = await startLsp(dir, {}, { workspace: { workspaceEdit } });
    const uri = uriFor(dir, 'story.tw');
    const diagnostics = (await session.waitForDiagnostics(uri, hasCode('SP100'))).filter(d => d.code === 'SP100');
    const request = () => session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
    });
    const actions = await request();
    expect(actions.map(action => action.title)).toContain("Change to '{print}'");
    expect(actions.some(action => action.edit?.documentChanges)).toBe(false);
    expect(actions.some(action => action.title.includes('spindle.config.yaml'))).toBe(false);

    writeFileSync(join(dir, 'spindle.config.yaml'), 'macros: {}\n');
    const existing = (await request()).find(action => action.title.includes('spindle.config.yaml'));
    expect(Object.keys(existing?.edit?.changes ?? {})).toEqual([uriFor(dir, 'spindle.config.yaml')]);
  });

  it.each([true, false])('uses the open config for a macro quick fix, on disk=%s (#414)', async onDisk => {
    const configName = 'spindle.config.yaml';
    const text = ':: Start\n{unknownMacro}\n';
    const dir = makeTempWorkspace({
      'story.tw': text,
      ...(onDisk ? { [configName]: 'macros: {}\n' } : {}),
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const editorUri = uriFor(dir, configName).replace(/^file:\/\//, 'file://localhost');
    const config = '# Unsaved comment\nmacros:\n  existing:\n    description: Unsaved macro\n';
    await didOpen(session, editorUri, config);
    await didOpen(session, uri, text);
    const diagnostics = await session.waitForDiagnostics(uri, ds => ds.some(d => d.code === 'SP100'));
    const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
      textDocument: { uri },
      range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } },
      context: { diagnostics: diagnostics.filter(d => d.code === 'SP100') },
    });
    const changes = actions.find(action => action.title === `Add 'unknownMacro' to ${configName}`)?.edit?.changes;
    expect(Object.keys(changes ?? {})).toEqual([editorUri]);
    const document = TextDocument.create(editorUri, 'yaml', 1, config);
    expect(parseYaml(TextDocument.applyEdits(document, changes![editorUri]))).toEqual({
      macros: { existing: { description: 'Unsaved macro' }, unknownMacro: { description: '' } },
    });
  });

  it('targets the most recently changed config buffer when two editor URIs share a file', async () => {
    const configName = 'spindle.config.yaml';
    const config = 'macros: {}\n';
    const story = ':: Start\n{unknownMacro}\n';
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw"]}',
      'story.tw': story,
      [configName]: config,
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const configUri = uriFor(dir, configName);
    const alias = configUri.replace(/^file:\/\//, 'file://localhost');
    const diagnostics = (await session.waitForDiagnostics(uri, hasCode('SP100'))).filter(d => d.code === 'SP100');
    const quickFix = async () => {
      const actions = await session.conn.sendRequest<CodeAction[]>('textDocument/codeAction', {
        textDocument: { uri }, range: diagnostics[0].range, context: { diagnostics },
      });
      return actions.find(action => action.title === `Add 'unknownMacro' to ${configName}`)?.edit?.changes;
    };
    await didOpen(session, alias, config, 'yaml');
    await didOpen(session, configUri, config, 'yaml');
    expect(Object.keys(await quickFix() ?? {})).toEqual([configUri]);

    const latest = '# Unsaved alias changes\nmacros:\n  existing:\n    description: Draft\n';
    await didChangeFull(session, alias, 2, latest);
    const changes = await quickFix();
    expect(Object.keys(changes ?? {})).toEqual([alias]);
    expect(parseYaml(TextDocument.applyEdits(TextDocument.create(alias, 'yaml', 2, latest), changes![alias]))).toEqual({
      macros: { existing: { description: 'Draft' }, unknownMacro: { description: '' } },
    });
    await didClose(session, alias);
    expect(Object.keys(await quickFix() ?? {})).toEqual([configUri]);
  });

  it.each([undefined, false, true])('negotiates duplicate signature labels, labelOffsetSupport=%s (#417)', async labelOffsetSupport => {
    const dir = makeTempWorkspace({
      'story.tw': ':: Start\n{sample 1 2}\n',
      'spindle.config.json': JSON.stringify({ macros: { sample: {
        parameters: ['number &+ number'], parameterDocs: [{ name: 'value' }, { name: 'value' }],
      } } }),
    });
    const session = await startLsp(dir, {}, labelOffsetSupport === undefined ? {} : {
      textDocument: { signatureHelp: { signatureInformation: { parameterInformation: { labelOffsetSupport } } } },
    });
    const help = await session.conn.sendRequest<SignatureHelp>('textDocument/signatureHelp', {
      textDocument: { uri: uriFor(dir, 'story.tw') }, position: { line: 1, character: 10 },
    });
    expect(help.signatures[0].label).toBe('{sample value value}');
    expect(help.signatures[0].parameters?.map(parameter => parameter.label)).toEqual(labelOffsetSupport
      ? [[8, 13], [14, 19]] : ['value', 'value']);
  });

  it('removes external macro definitions when their tab closes (#373)', async () => {
    const dir = makeTempWorkspace({ 'story.tw': ':: StoryVariables\n:: Start\n{external}\n' });
    const external = makeTempWorkspace({ 'macro.js': 'Story.defineMacro({name:"external",render(){}});' });
    const session = await startLsp(dir);
    const storyUri = uriFor(dir, 'story.tw');
    await session.waitForDiagnostics(storyUri, hasCode('SP100'));
    const uri = uriFor(external, 'macro.js');
    const from = session.publishes.length;
    await didOpen(session, uri, readFileSync(join(external, 'macro.js'), 'utf8'));
    await session.waitForDiagnostics(storyUri, lacksCode('SP100'), from);
    const closed = session.publishes.length;
    await didClose(session, uri);
    await session.waitForDiagnostics(storyUri, hasCode('SP100'), closed);
  });

  it('ignores watched-file changes and deletions for open documents until didClose (#14)', async () => {
    const dir = makeTempWorkspace({
      'story.twee': ':: Disk\nOn disk.\n',
      'other.twee': ':: Other\n[[Disk]]\n',
    });
    const uri = uriFor(dir, 'story.twee');
    const session = await startLsp(dir);
    await session.waitForDiagnostics(uri, () => true);

    await didOpen(session, uri, ':: Disk\nOn disk.\n');
    await didChangeFull(session, uri, 2, ':: Edited\nUnsaved edit.\n');

    // External change to the file on disk while it has unsaved edits
    writeFileSync(join(dir, 'story.twee'), ':: DiskChanged\nChanged on disk.\n');
    await watchedFileChanged(session, uri, 2);
    expect(await documentSymbolNames(session, uri)).toEqual(['Edited']);

    // External deletion while the editor still holds the buffer
    unlinkSync(join(dir, 'story.twee'));
    await watchedFileChanged(session, uri, 3);
    expect(await documentSymbolNames(session, uri)).toEqual(['Edited']);
  });

  it('keeps passages of an on-disk file after its editor tab closes (#9)', async () => {
    const dir = makeTempWorkspace({
      'start.twee': ':: Start\n[[Target]]\n',
      'target.twee': ':: Target\nArrived.\n',
    });
    const startUri = uriFor(dir, 'start.twee');
    const targetUri = uriFor(dir, 'target.twee');
    const session = await startLsp(dir);
    await session.waitForDiagnostics(startUri, lacksCode('SP300'));

    await didOpen(session, targetUri, ':: Target\nArrived.\n');
    await didClose(session, targetUri);
    const mark = session.publishes.length;
    await sleep(400);

    expect(await documentSymbolNames(session, targetUri)).toEqual(['Target']);
    const startDiags = session.publishes.slice(mark).filter(p => p.uri === startUri);
    for (const p of startDiags) {
      expect(codesOf(p.diagnostics)).not.toContain('SP300');
    }
  });

  // -----------------------------------------------------------------------
  // #30: per-code diagnostic disable settings
  // -----------------------------------------------------------------------

  it('honors diagnostics: {SP100: false} from initializationOptions (#30)', async () => {
    const story = ':: Start\n{newmacro}\n[[Missing]]\n';
    const dir = makeTempWorkspace({ 'story.twee': story });
    const uri = uriFor(dir, 'story.twee');
    const session = await startLsp(dir, { diagnostics: { SP100: false } });

    // modelReady path: other codes stay enabled, SP100 is filtered
    const ready = await session.waitForDiagnostics(uri, hasCode('SP300'));
    expect(codesOf(ready)).not.toContain('SP100');

    // Immediate (documentChanged) path
    const mark = session.publishes.length;
    await didOpen(session, uri, story);
    await didChangeFull(session, uri, 2, story + '{othermacro}\n');
    await sleep(400);
    const later = session.publishes.slice(mark).filter(p => p.uri === uri);
    expect(later.length).toBeGreaterThan(0);
    for (const p of later) {
      expect(codesOf(p.diagnostics)).toContain('SP300');
      expect(codesOf(p.diagnostics)).not.toContain('SP100');
    }
  });

  // -----------------------------------------------------------------------
  // #31: clear diagnostics when a document leaves the store
  // -----------------------------------------------------------------------

  it('clears diagnostics when a closed untitled document leaves the store (#31)', async () => {
    const dir = makeTempWorkspace({ 'story.twee': ':: Start\nHello.\n' });
    const session = await startLsp(dir);
    await session.waitForDiagnostics(uriFor(dir, 'story.twee'), () => true);

    const uri = 'untitled:Untitled-1';
    await didOpen(session, uri, ':: Scratch\n{newmacro}\n');
    const mark = session.publishes.length;
    await session.waitForDiagnostics(uri, hasCode('SP100'));

    await didClose(session, uri);
    await session.waitForDiagnostics(uri, diags => diags.length === 0, mark);
    await sleep(400);
    expect(session.latest(uri)).toEqual([]);
  });

  it('publishes SP200 for undeclared variables in StoryInit, interpolations and receivers, not prose (#62)', async () => {
    const dir = makeTempWorkspace({
      'story.twee': [
        ':: StoryVariables',
        '$x = 1',
        ':: StoryInit',
        '{set $missingInit = 2}',
        ':: Start',
        '{print `${$missingTemplate}`}',
        '{textbox "$missingReceiver"}',
        '{print $missingCode}',
        'It costs $missingProse today.',
        '',
      ].join('\n'),
    });
    const uri = uriFor(dir, 'story.twee');
    const session = await startLsp(dir);
    const diags = await session.waitForDiagnostics(uri, hasCode('SP200'));
    expect(diags.filter(d => d.code === 'SP200').map(d => d.message)).toEqual([
      'Undeclared variable: $missingInit',
      'Undeclared variable: $missingTemplate',
      'Undeclared variable: $missingReceiver',
      'Undeclared variable: $missingCode',
    ]);
  });

  it('clears diagnostics for a file deleted on disk (#31)', async () => {
    const dir = makeTempWorkspace({
      'start.twee': ':: Start\nHello.\n',
      'broken.twee': ':: Broken\n{newmacro}\n',
    });
    const uri = uriFor(dir, 'broken.twee');
    const session = await startLsp(dir);
    await session.waitForDiagnostics(uri, hasCode('SP100'));

    const mark = session.publishes.length;
    unlinkSync(join(dir, 'broken.twee'));
    await watchedFileChanged(session, uri, 3);
    await session.waitForDiagnostics(uri, diags => diags.length === 0, mark);
    await sleep(400);
    expect(session.latest(uri)).toEqual([]);
  });

  it('clears diagnostics when an open file deleted on disk is closed (#14, #31)', async () => {
    const dir = makeTempWorkspace({ 'story.twee': ':: Start\n{newmacro}\n' });
    const uri = uriFor(dir, 'story.twee');
    const session = await startLsp(dir);
    await session.waitForDiagnostics(uri, hasCode('SP100'));

    await didOpen(session, uri, ':: Start\n{newmacro}\n');
    unlinkSync(join(dir, 'story.twee'));
    await watchedFileChanged(session, uri, 3);
    // Still open in the editor: diagnostics remain
    expect(await documentSymbolNames(session, uri)).toEqual(['Start']);

    const mark = session.publishes.length;
    await didClose(session, uri);
    await session.waitForDiagnostics(uri, diags => diags.length === 0, mark);
    expect(await documentSymbolNames(session, uri)).toEqual([]);
  });

  it('keeps diagnostics for an on-disk document that merely closes in the editor (#31)', async () => {
    const story = ':: Start\n{newmacro}\n';
    const dir = makeTempWorkspace({ 'story.twee': story });
    const uri = uriFor(dir, 'story.twee');
    const session = await startLsp(dir);
    await session.waitForDiagnostics(uri, hasCode('SP100'));

    await didOpen(session, uri, story);
    await didClose(session, uri);
    await sleep(400);
    expect(codesOf(session.latest(uri)!)).toContain('SP100');
  });

  // -----------------------------------------------------------------------
  // #29: reload macro configuration on watched config-file changes
  // -----------------------------------------------------------------------

  it('reloads macros when spindle.config.json is created, changed, and deleted (#29)', async () => {
    const story = ':: Start\n{newmacro}\n';
    const dir = makeTempWorkspace({ 'story.twee': story });
    const uri = uriFor(dir, 'story.twee');
    const configPath = join(dir, 'spindle.config.json');
    const configUri = uriFor(dir, 'spindle.config.json');
    const withMacro = JSON.stringify({ macros: { newmacro: { parameters: [] } } });
    const session = await startLsp(dir);

    await didOpen(session, uri, story);
    await session.waitForDiagnostics(uri, hasCode('SP100'));

    // Created
    let mark = session.publishes.length;
    writeFileSync(configPath, withMacro);
    await watchedFileChanged(session, configUri, 1);
    await session.waitForDiagnostics(uri, lacksCode('SP100'), mark);

    // Changed: macro removed from config
    mark = session.publishes.length;
    writeFileSync(configPath, JSON.stringify({ macros: {} }));
    await watchedFileChanged(session, configUri, 2);
    await session.waitForDiagnostics(uri, hasCode('SP100'), mark);

    // Changed: macro added back
    mark = session.publishes.length;
    writeFileSync(configPath, withMacro);
    await watchedFileChanged(session, configUri, 2);
    await session.waitForDiagnostics(uri, lacksCode('SP100'), mark);

    // Deleted
    mark = session.publishes.length;
    unlinkSync(configPath);
    await watchedFileChanged(session, configUri, 3);
    await session.waitForDiagnostics(uri, hasCode('SP100'), mark);

    // The config file must never be treated as a story document
    expect(session.publishes.some(p => p.uri === configUri)).toBe(false);
    expect(await documentSymbolNames(session, configUri)).toEqual([]);
  });

  // -----------------------------------------------------------------------
  // #47: discover JS/TS custom macros during the initial workspace scan
  // -----------------------------------------------------------------------

  it('discovers custom macros from existing JS/TS files during the initial scan (#47)', async () => {
    const dir = makeTempWorkspace({
      'macros.js': 'Story.defineMacro({ name: "hello", render() { return null; } });\n',
      'story.tw': ':: Start\n{hello}\n{greet}\n{vendored}\n{bundled}\n[[Missing]]\n',
    });
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(
      join(dir, 'scripts', 'greet.ts'),
      'Story.defineMacro({ name: "greet", render(): null { return null; } });\n',
    );
    // Dependency and build-output directories are not macro sources
    mkdirSync(join(dir, 'node_modules', 'some-lib'), { recursive: true });
    writeFileSync(
      join(dir, 'node_modules', 'some-lib', 'index.js'),
      'Story.defineMacro({ name: "vendored", render() { return null; } });\n',
    );
    mkdirSync(join(dir, 'dist'));
    writeFileSync(
      join(dir, 'dist', 'app.bundle.js'),
      'Story.defineMacro({ name: "bundled", render() { return null; } });\n',
    );
    const uri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, uri, readFileSync(join(dir, 'story.tw'), 'utf-8'));

    // SP300 (broken link) is only reported once the initial scan has
    // completed, so this publish reflects the scanned workspace.
    const diags = await session.waitForDiagnostics(uri, hasCode('SP300'));
    const sp100 = diags.filter(d => d.code === 'SP100').map(d => d.message);
    expect(sp100).toEqual([
      'Unknown macro {vendored}.',
      'Unknown macro {bundled}.',
    ]);

    // Watcher events for excluded files don't add them either
    await watchedFileChanged(session, uriFor(dir, 'node_modules/some-lib/index.js'), 2);
    await watchedFileChanged(session, uriFor(dir, 'dist/app.bundle.js'), 2);
    const mark = session.publishes.length;
    await didChangeFull(session, uri, 2, ':: Start\n{vendored}\n{bundled}\n[[Missing]]\n');
    const after = await session.waitForDiagnostics(uri, hasCode('SP300'), mark);
    expect(after.filter(d => d.code === 'SP100').map(d => d.message)).toEqual([
      'Unknown macro {vendored}.',
      'Unknown macro {bundled}.',
    ]);
  });

  it('discovers uppercase and mixed-case macro extensions in cold LSP and selected-file checks (#464)', async () => {
    const dir = makeTempWorkspace({
      'package.json': '{}',
      'macros.JS': 'Story.defineMacro({ name: "hello", render() { return null; } });\n',
      'greet.MtS': 'Story.defineMacro({ name: "greet", render(): null { return null; } });\n',
      'story.tw': ':: Start\n{hello}{greet}[[Missing]]\n',
    });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    const diags = await session.waitForDiagnostics(uri, hasCode('SP300'));
    expect(codesOf(diags)).toEqual(['SP300']);
    const { output } = await captureStdout(() => runCheck(['--format', 'json', join(dir, 'story.tw')]));
    const diagnostics = JSON.parse(output).files[0].diagnostics as Array<{ code: string }>;
    expect(diagnostics.map(d => d.code)).toEqual(['SP300']);
  });

  it('skips JS/TS in dot-folders both in the initial scan and on watcher events (#47)', async () => {
    const dir = makeTempWorkspace({
      'macros.js': 'Story.defineMacro({ name: "hello", render() { return null; } });\n',
      'story.tw': ':: Start\n{hello}\n{storybook}\n{cfg}\n[[Missing]]\n',
    });
    mkdirSync(join(dir, '.storybook'));
    writeFileSync(
      join(dir, '.storybook', 'preview.js'),
      'Story.defineMacro({ name: "storybook", render() { return null; } });\n',
    );
    mkdirSync(join(dir, '.config'));
    writeFileSync(
      join(dir, '.config', 'macros.ts'),
      'Story.defineMacro({ name: "cfg", render(): null { return null; } });\n',
    );
    const uri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, uri, readFileSync(join(dir, 'story.tw'), 'utf-8'));

    const expected = ['Unknown macro {storybook}.', 'Unknown macro {cfg}. Did you mean {if}?'];
    const diags = await session.waitForDiagnostics(uri, hasCode('SP300'));
    expect(diags.filter(d => d.code === 'SP100').map(d => d.message)).toEqual(expected);

    // Watcher events for them must agree with the initial scan
    await watchedFileChanged(session, uriFor(dir, '.storybook/preview.js'), 2);
    await watchedFileChanged(session, uriFor(dir, '.config/macros.ts'), 2);
    const mark = session.publishes.length;
    await didChangeFull(session, uri, 2, ':: Start\n{hello}\n{storybook}\n{cfg}\n[[Missing]]\n\n');
    const after = await session.waitForDiagnostics(uri, hasCode('SP300'), mark);
    expect(after.filter(d => d.code === 'SP100').map(d => d.message)).toEqual(expected);
  });

  // -----------------------------------------------------------------------
  // #60: format requests indent block widget bodies like other containers
  // -----------------------------------------------------------------------

  it('indents block widget bodies in formatting and range formatting requests (#60)', async () => {
    const story = ':: Widgets [widget]\n{widget "box"}\n{@children}\n{/widget}\n'
      + '{widget "greet"}\nHi\n{/widget}\n\n'
      + ':: Start\n{box}\nHello\n{/box}\n{greet}\nAfter\n{if true}\nYes\n{/if}\n';
    const dir = makeTempWorkspace({ 'story.twee': story });
    const uri = uriFor(dir, 'story.twee');
    const session = await startLsp(dir);
    await didOpen(session, uri, story);
    await session.waitForDiagnostics(uri, () => true);

    // {box} renders {@children}, so it is a container; {greet} is inline.
    const expected = ':: Widgets [widget]\n{widget "box"}\n  {@children}\n{/widget}\n'
      + '{widget "greet"}\n  Hi\n{/widget}\n\n'
      + ':: Start\n{box}\n  Hello\n{/box}\n{greet}\nAfter\n{if true}\n  Yes\n{/if}\n';
    const options = { tabSize: 2, insertSpaces: true };

    const edits = await session.conn.sendRequest('textDocument/formatting', {
      textDocument: { uri },
      options,
    }) as Array<{ newText: string }>;
    expect(edits).toHaveLength(1);
    expect(edits[0].newText).toBe(expected);

    const rangeEdits = await session.conn.sendRequest('textDocument/rangeFormatting', {
      textDocument: { uri },
      range: { start: { line: 8, character: 0 }, end: { line: 11, character: 0 } },
      options,
    }) as TextEdit[];
    expect(rangeEdits).toHaveLength(1);
    expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 1, story), rangeEdits))
      .toBe(story.replace('\nHello\n', '\n  Hello\n'));
  });

  it('reloads macros from a legacy t3lt.twee-config.yaml change (#29)', async () => {
    const story = ':: Start\n{legacymacro}\n';
    const dir = makeTempWorkspace({
      'story.twee': story,
      't3lt.twee-config.yaml': 'spindle-0:\n  macros: {}\n',
    });
    const uri = uriFor(dir, 'story.twee');
    const configUri = uriFor(dir, 't3lt.twee-config.yaml');
    const session = await startLsp(dir);
    await session.waitForDiagnostics(uri, hasCode('SP100'));

    const mark = session.publishes.length;
    writeFileSync(
      join(dir, 't3lt.twee-config.yaml'),
      'spindle-0:\n  macros:\n    legacymacro:\n      parameters: []\n',
    );
    await watchedFileChanged(session, configUri, 2);
    await session.waitForDiagnostics(uri, lacksCode('SP100'), mark);
    expect(session.publishes.some(p => p.uri === configUri)).toBe(false);
  });
  // -----------------------------------------------------------------------
  // Projects in other story formats (SugarCube, Harlowe, ...)
  // -----------------------------------------------------------------------

  it.each([true, false])('honors code lens refresh support %s after cross-file edits (#593)', async refreshSupport => {
    const start = ':: Start\n';
    const other = ':: Other\n';
    const dir = makeTempWorkspace({ 'Start.tw': start, 'Other.tw': other });
    const startUri = uriFor(dir, 'Start.tw');
    const otherUri = uriFor(dir, 'Other.tw');
    const session = await startLsp(dir, {}, { workspace: { codeLens: { refreshSupport } } });
    let refreshes = 0;
    session.conn.onRequest('workspace/codeLens/refresh', () => { refreshes++; return null; });
    await didOpen(session, startUri, start);
    await didOpen(session, otherUri, other);
    await session.waitForDiagnostics(otherUri, () => true);
    const lenses = () => session.conn.sendRequest<CodeLens[]>('textDocument/codeLens', { textDocument: { uri: startUri } });
    expect((await lenses()).map(lens => lens.command?.title)).toEqual(['0 references']);
    const before = refreshes;
    const mark = session.publishes.length;
    await didChangeFull(session, otherUri, 2, other + '[[Start]]');
    await didChangeFull(session, otherUri, 3, other + '[[Start]]\n');
    await session.waitForDiagnostics(otherUri, () => true, mark);
    expect((await lenses()).map(lens => lens.command?.title)).toEqual(['1 reference']);
    expect(refreshes - before).toBe(refreshSupport ? 1 : 0);
  });

  it.each([true, false])('honors markup refresh support %s after cross-file widget changes (#603)', async refreshSupport => {
    const story = ':: Start\n{button "Run"}Running{/button}\n';
    const library = ':: Library [widget]\n';
    const dir = makeTempWorkspace({ 'story.tw': story, 'library.tw': library });
    const storyUri = uriFor(dir, 'story.tw');
    const libraryUri = uriFor(dir, 'library.tw');
    const session = await startLsp(dir, {}, {
      workspace: { semanticTokens: { refreshSupport }, inlayHint: { refreshSupport } },
    });
    const refreshes: string[] = [];
    for (const method of ['workspace/semanticTokens/refresh', 'workspace/inlayHint/refresh']) {
      session.conn.onRequest(method, () => { refreshes.push(method); return null; });
    }
    await didOpen(session, storyUri, story);
    await didOpen(session, libraryUri, library);
    await session.waitForDiagnostics(libraryUri, () => true);
    const textDocument = { uri: storyUri };
    const range = { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } };
    const hints = () => session.conn.sendRequest<InlayHint[]>('textDocument/inlayHint', { textDocument, range });
    const tokens = () => session.conn.sendRequest<{ data: number[] }>('textDocument/semanticTokens/full', { textDocument });
    expect(await hints()).toEqual([]);
    const originalTokens = await tokens();
    const before = refreshes.length;
    const mark = session.publishes.length;
    const widget = '{widget "button" @caption}{@children}{/widget}';
    await didChangeFull(session, libraryUri, 2, library + widget);
    await didChangeFull(session, libraryUri, 3, library + widget + '\n');
    await session.waitForDiagnostics(libraryUri, () => true, mark);
    expect((await hints()).map(hint => hint.label)).toEqual(['@caption:']);
    expect(await tokens()).not.toEqual(originalTokens);
    expect(refreshes.slice(before).sort()).toEqual(refreshSupport
      ? ['workspace/inlayHint/refresh', 'workspace/semanticTokens/refresh'] : []);
  });

  it('disables every feature while StoryData names another story format, live', async () => {
    const storyData = (format: string) =>
      `:: StoryData\n{\n\t"ifid": "D674C58C-DEFA-4F70-B7A2-27742230C0FC",\n\t"format": "${format}"\n}\n`;
    // SugarCube markup: <</if>> reads as a stray closing tag in Spindle
    const start = ':: Start\n<<if $gold > 5>>Rich<</if>>\n{nope}\n[[Missing]]\n';
    const dir = makeTempWorkspace({
      'StoryData.twee': storyData('SugarCube'),
      'Start.twee': start,
      'Other.twee': ':: Other\n{nope}\n',
    });
    const dataUri = uriFor(dir, 'StoryData.twee');
    const startUri = uriFor(dir, 'Start.twee');
    const otherUri = uriFor(dir, 'Other.twee');
    const refreshes: string[] = [];
    const session = await startLsp(dir, {}, {
      workspace: { semanticTokens: { refreshSupport: true }, inlayHint: { refreshSupport: true } },
    });
    session.conn.onRequest('workspace/semanticTokens/refresh', () => { refreshes.push('semanticTokens'); return null; });
    session.conn.onRequest('workspace/inlayHint/refresh', () => { refreshes.push('inlayHint'); return null; });

    await didOpen(session, startUri, start);
    await session.waitForDiagnostics(otherUri, () => true);
    await sleep(400);
    for (const p of session.publishes) expect(p.diagnostics, p.uri).toEqual([]);
    expect(session.log()).toContain(
      '[spindle-lsp] story format "SugarCube" is not Spindle; language features disabled',
    );

    const position = { line: 2, character: 2 };
    const textDocument = { uri: startUri };
    const range = { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } };
    const requests: Array<[string, Record<string, unknown>]> = [
      ['textDocument/hover', { textDocument, position }],
      ['textDocument/semanticTokens/full', { textDocument }],
      ['textDocument/completion', { textDocument, position }],
      ['textDocument/definition', { textDocument, position: { line: 3, character: 4 } }],
      ['textDocument/documentSymbol', { textDocument }],
      ['textDocument/foldingRange', { textDocument }],
      ['textDocument/documentLink', { textDocument }],
      ['textDocument/codeLens', { textDocument }],
      ['textDocument/inlayHint', { textDocument, range }],
      ['textDocument/codeAction', { textDocument, range, context: { diagnostics: [] } }],
      ['textDocument/formatting', { textDocument, options: { tabSize: 2, insertSpaces: true } }],
      ['textDocument/prepareRename', { textDocument, position: { line: 0, character: 4 } }],
      ['workspace/symbol', { query: '' }],
    ];
    for (const [method, params] of requests) {
      expect(await session.conn.sendRequest(method, params), method).toBeNull();
    }

    // Fixing the format in StoryData enables everything and republishes
    // the diagnostics of every document, not just StoryData's
    await didOpen(session, dataUri, storyData('SugarCube'));
    // The client was asked to refresh once when the scan found SugarCube
    expect(refreshes).toEqual(['semanticTokens', 'inlayHint']);
    let mark = session.publishes.length;
    await didChangeFull(session, dataUri, 2, storyData('spindle'));
    await session.waitForDiagnostics(startUri, hasCode('SP100'), mark);
    await session.waitForDiagnostics(otherUri, hasCode('SP100'), mark);
    expect(await session.conn.sendRequest('textDocument/semanticTokens/full', { textDocument }))
      .toEqual({ data: expect.any(Array) });
    expect(await documentSymbolNames(session, startUri)).toEqual(['Start']);
    expect(session.log()).toContain('[spindle-lsp] story format is Spindle; language features enabled');
    expect(refreshes).toEqual(['semanticTokens', 'inlayHint', 'semanticTokens', 'inlayHint']);

    // ... and back
    mark = session.publishes.length;
    await didChangeFull(session, dataUri, 3, storyData('Harlowe'));
    await session.waitForDiagnostics(otherUri, diags => diags.length === 0, mark);
    await session.waitForDiagnostics(startUri, diags => diags.length === 0, mark);
    expect(await session.conn.sendRequest('textDocument/hover', { textDocument, position })).toBeNull();
    expect(session.log().match(/is not Spindle; language features disabled/g)).toHaveLength(2);
  });

  // -----------------------------------------------------------------------
  // Closing-macro completion and SP202 fix through the real server (framed
  // JSON-RPC over stdio): the response is applied, not just inspected.
  // -----------------------------------------------------------------------

  it.each([
    [String.raw`{print $fo¦\u006f}`, '$foobar', '{print $foobar}', 'chosen'],
    [String.raw`{print $obj.fo¦\u{6f}}`, 'first-name', '{print $obj["first-name"]}', 'chosen'],
    ['{print 5 % %co¦unt}', '%count', '{print 5 % %count}', '1'],
  ])('applies safe completion edits over stdio and plays the result: %s (#232, #238)', async (marked, label, expected, rendered) => {
    const prefix = ':: StoryTitle\nCompletions\n:: StoryData\n'
      + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n'
      + ':: StoryVariables\n$foo = "old"\n$foobar = "chosen"\n$obj = {foo:"old", "first-name":"chosen"}\n'
      + ':: StoryTransients\n%count = 2\n:: Start\n';
    const text = prefix + marked.replace('¦', '');
    const dir = makeTempWorkspace({ 'story.tw': text });
    const storyUri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, storyUri, text);
    const doc = TextDocument.create(storyUri, 'twee', 1, text);
    const items = await session.conn.sendRequest('textDocument/completion', {
      textDocument: { uri: storyUri }, position: doc.positionAt(prefix.length + marked.indexOf('¦')),
    }) as CompletionItem[];
    const item = items.find(item => item.label === label);
    expect(item?.textEdit).toBeDefined();
    const edited = TextDocument.applyEdits(doc, [item!.textEdit as never]);
    expect(edited).toBe(prefix + expected);
    const published = session.publishes.length;
    await didChangeFull(session, storyUri, 2, edited);
    await session.waitForDiagnostics(storyUri, diagnostics => diagnostics.every(d => d.severity !== 1), published);
    const compiled = await compile({
      sources: [{ filename: storyUri, content: edited }], formatId: 'pkg',
      formatPaths: [fileURLToPath(new URL('../../node_modules/@rohal12/spindle/dist/', import.meta.url))],
      noRemote: true, useTweegoPath: false,
    });
    expect(compiled.diagnostics.filter(d => d.level === 'error')).toEqual([]);
    const play = await openPlaySession({ html: compiled.output, trusted: true });
    try {
      const observation = await play.observe();
      expect(observation.errors).toEqual([]);
      expect(observation.text).toBe(rendered);
    } finally { await play.close(); }
  });

  it('rejects modulo and identifier substring completions over stdio (#238)', async () => {
    const prefix = ':: StoryVariables\n$foo = 1\n:: StoryTransients\n%count = 2\n'
      + ':: Start\n{set _hello = 1}\n';
    const marked = '{print 5 %¦2} {print ({foo_bar:3}).foo_¦bar} {print ({$foo:3}).$¦foo}';
    const text = prefix + marked.replaceAll('¦', '');
    const dir = makeTempWorkspace({ 'story.tw': text });
    const storyUri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, storyUri, text);
    const doc = TextDocument.create(storyUri, 'twee', 1, text);
    let removed = 0;
    for (let i = 0; i < marked.length; i++) {
      if (marked[i] !== '¦') continue;
      const items = await session.conn.sendRequest('textDocument/completion', {
        textDocument: { uri: storyUri }, position: doc.positionAt(prefix.length + i - removed++),
      });
      expect(items).toEqual([]);
    }
  });

  it.each(['listbox', 'cycle'])('suppresses unrelated widget signatures in unfinished %s options over stdio (#234)', async control => {
    const prefix = ':: StoryVariables\n$x = "A"\n:: W [widget]\n'
      + '{widget "option" @widgetOnly}Widget:{@widgetOnly}{/widget}\n:: Start\n';
    const dir = makeTempWorkspace();
    const storyUri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, storyUri, prefix);
    let version = 1;
    for (const [body, expected] of [
      ['{option "A', '{option @widgetOnly}'],
      [`{${control} "$x"}{option "A`, null],
      [`{${control} "$x"}{button "label"}{option "A`, '{option @widgetOnly}'],
    ]) {
      const text = prefix + body;
      await didChangeFull(session, storyUri, ++version, text);
      const doc = TextDocument.create(storyUri, 'twee', version, text);
      const signature = await session.conn.sendRequest('textDocument/signatureHelp', {
        textDocument: { uri: storyUri }, position: doc.positionAt(text.length),
      }) as SignatureHelp | null;
      expect(signature?.signatures[0].label ?? null).toBe(expected);
    }
  });

  it.each(['listbox', 'cycle'])('respects parent-owned %s options in widget help over stdio (#234)', async control => {
    const text = ':: StoryVariables\n$x = "A"\n:: W [widget]\n'
      + '{widget "option" @widgetOnly}Widget:{@widgetOnly}{/widget}\n:: Start\n{option "standalone"}\n'
      + `{${control} "$x"}{option "A"}{option "B"}{/${control}}`;
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': text });
    const storyUri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, storyUri, text);
    await session.waitForDiagnostics(storyUri, diags => diags.length === 0);
    const doc = TextDocument.create(storyUri, 'twee', 1, text);
    const textDocument = { uri: storyUri };
    const range = { start: doc.positionAt(text.indexOf(':: Start')), end: doc.positionAt(text.length) };
    const hints = await session.conn.sendRequest('textDocument/inlayHint', { textDocument, range }) as InlayHint[];
    expect(hints.map(hint => hint.label)).toEqual(['@widgetOnly:']);
    for (const value of ['"A"', '"B"', '"standalone"']) {
      const start = text.indexOf(value, text.indexOf(':: Start'));
      const hover = await session.conn.sendRequest('textDocument/hover', {
        textDocument, position: doc.positionAt(start - 3),
      }) as Hover | null;
      const signature = await session.conn.sendRequest('textDocument/signatureHelp', {
        textDocument, position: doc.positionAt(start + 1),
      }) as SignatureHelp | null;
      if (value === '"standalone"') {
        expect(JSON.stringify(hover)).toContain('widgetOnly');
        expect(signature?.signatures[0].label).toBe('{option @widgetOnly}');
      } else {
        expect(JSON.stringify(hover)).not.toContain('widgetOnly');
        expect(signature).toBeNull();
      }
    }
  });

  it('completes {/if} after "{/i" through the server and the applied textEdit closes the block', async () => {
    const text = ':: Start\n{if true}\nbody\n{/i\n';
    const dir = makeTempWorkspace({ 'story.tw': text });
    const storyUri = uriFor(dir, 'story.tw');
    const session = await startLsp(dir);
    await didOpen(session, storyUri, text);
    await session.waitForDiagnostics(storyUri, () => true);

    const position = { line: 3, character: 3 };
    const result = await session.conn.sendRequest('textDocument/completion', {
      textDocument: { uri: storyUri },
      position,
      context: { triggerKind: 2, triggerCharacter: '/' },
    }) as { items?: Array<{ label: string; textEdit?: { range: unknown; newText: string } }> }
      | Array<{ label: string; textEdit?: { range: unknown; newText: string } }>
      | null;
    const items = Array.isArray(result) ? result : result?.items ?? [];
    const item = items.find(i => i.label === '{/if}');
    expect(item, JSON.stringify(items.map(i => i.label))).toBeDefined();
    expect(item!.textEdit).toBeDefined();

    const applied = TextDocument.applyEdits(
      TextDocument.create(storyUri, 'twee', 1, text),
      [item!.textEdit as { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }],
    );
    expect(applied).toBe(':: Start\n{if true}\nbody\n{/if}\n');
  });

  it('offers the SP202 fix through textDocument/codeAction for a non-.tw story document and it applies', async () => {
    const text = ':: StoryData\n{"format":"Spindle"}\n:: Start\nhi\n';
    const dir = makeTempWorkspace();
    const storyUri = 'untitled:Untitled-1';
    const session = await startLsp(dir);
    await didOpen(session, storyUri, text);
    const diags = await session.waitForDiagnostics(storyUri, hasCode('SP202'));
    const sp202 = diags.find(d => d.code === 'SP202')!;
    expect(sp202.severity).toBe(1);
    const actions = await session.conn.sendRequest('textDocument/codeAction', {
      textDocument: { uri: storyUri },
      range: sp202.range,
      context: { diagnostics: [sp202] },
    }) as Array<{ title: string; edit?: { changes?: Record<string, Array<{ range: never; newText: string }>>; documentChanges?: Array<{ textDocument: { uri: string }; edits: Array<{ range: never; newText: string }> }> } }>;
    const fix = actions.find(a => a.title === 'Create StoryVariables passage');
    expect(fix, JSON.stringify(actions.map(a => a.title))).toBeDefined();
    const edits = fix!.edit?.changes?.[storyUri]
      ?? fix!.edit?.documentChanges?.find(c => c.textDocument.uri === storyUri)?.edits;
    expect(edits).toBeDefined();
    const applied = TextDocument.applyEdits(TextDocument.create(storyUri, 'twee', 1, text), edits as never);
    expect(applied).toBe(`${text}\n:: StoryVariables\n`);
    const mark = session.publishes.length;
    await didChangeFull(session, storyUri, 2, applied);
    await session.waitForDiagnostics(storyUri, lacksCode('SP202'), mark);
  });
});
