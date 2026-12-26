import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { existsSync, linkSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { compile } from '@rohal12/twee-ts';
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
  WatchKind,
  type MessageConnection,
  type Diagnostic as LspDiagnostic,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { CodeAction, CodeLens, CompletionItem, DidChangeWatchedFilesRegistrationOptions, DocumentLink, FileSystemWatcher, Hover, InlayHint, Location, RegistrationParams, SignatureHelp, SymbolInformation, TextEdit, WorkspaceEdit } from 'vscode-languageserver';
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
  rootDir: string,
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

  await conn.sendRequest('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(rootDir).toString(),
    capabilities,
    initializationOptions,
    workspaceFolders: folders?.map(root => ({ uri: pathToFileURL(root).href, name: root })),
  });
  await conn.sendNotification('initialized', {});

  const session: LspSession = {
    conn,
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

  it('publishes diagnostics within the response bound for a 12 KB unmatched link target (#320)', async () => {
    const source = ':: StoryVariables\n:: Start\n[[go->' + '{$x'.repeat(4000) + ']]';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': source });
    const session = await startLsp(dir);
    const uri = uriFor(dir, 'story.tw');
    await didOpen(session, uri, source);
    const diagnostics = await session.waitForDiagnostics(uri, hasCode('SP300'));
    expect(codesOf(diagnostics)).toEqual(['SP300']);
  });

  it('offers a large batch of link fixes and executes a selected deferred fix (#321)', async () => {
    const source = ':: StoryVariables\n:: Target\n{print 1}\n:: Start\n' + '[[Targte]]'.repeat(800);
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': source });
    const session = await startLsp(dir, {}, { workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } } });
    const uri = uriFor(dir, 'story.tw');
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
    expect(session.warnings).toEqual([expect.stringContaining('0.59.0')]);
    expect(await documentSymbolNames(session, uri)).toContain('Start');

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

  it.each(['Spindle', 'SugarCube'])('keeps Markdown examples out of the %s story (#521)', async format => {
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
    if (format === 'Spindle') {
      await didOpen(session, 'untitled:Draft', ':: Draft\n');
      const symbols = await session.conn.sendRequest<SymbolInformation[]>('workspace/symbol', { query: '' });
      expect(symbols.map(symbol => symbol.name).sort()).toEqual(['Draft', 'Start', 'StoryData']);
    }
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

  it.each(['formatting', 'rangeFormatting'])('discards %s edits when the buffer changes on the server (#565)', async method => {
    const source = '::  Start\nInitial draft\n';
    const changed = '::  Start\nNewer draft {unknownMacro}\n';
    const dir = makeTempWorkspace({ 'package.json': '{}', 'story.tw': source, '.prettierrc.json': '{}' });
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
        start: { line: 0, character: 0 }, end: { line: 0, character: 9 },
      } }),
    });
    const pending = format();
    try {
      await expect.poll(() => existsSync(ready), { timeout: 4000 }).toBe(true);
      await didChangeFull(session, uri, 2, changed);
      await session.waitForDiagnostics(uri, hasCode('SP100'));
    } finally {
      writeFileSync(release, '');
      await pending;
    }
    expect(await pending).toBeNull();
    const edits = await format();
    expect(TextDocument.applyEdits(TextDocument.create(uri, 'twee', 2, changed), edits ?? []))
      .toBe(':: Start\nNewer draft {unknownMacro}\n');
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

  it('refuses partial renames while a compiler story source is skipped (#524)', async () => {
    const dir = makeTempWorkspace({
      'twee-ts.config.json': '{"sources":["story.tw","legacy.tw"]}',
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
    for (const uri of ['untitled:Untitled-1', uriFor(dir, 'associated.story')]) {
      await didOpen(session, uri, story);
      expect(await formatting(uri)).toEqual([expect.objectContaining({ newText: ':: Start\nHello\n:: Next\nLeave this\n' })]);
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
