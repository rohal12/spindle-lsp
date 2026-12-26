import {
  createConnection,
  ProposedFeatures,
  DidChangeWatchedFilesNotification,
  FileChangeType,
  WatchKind,
  MessageType,
  ShowMessageNotification,
} from 'vscode-languageserver/node';
import type { Disposable, FileSystemWatcher, Position } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { escape } from 'glob';
import { isRegularFile, readRegularFile } from '../core/workspace/regular-files.js';
import { readFormatContextSource } from '../core/workspace/format-context-source.js';
import { canonicalSourceUri } from '../core/workspace/source-order.js';

import { WorkspaceModel } from '../core/workspace/workspace-model.js';
import { loadPlugins } from '../core/plugin/plugin-loader.js';
import { buildCapabilities } from './capabilities.js';
import { gateConnection } from './story-format-gate.js';
import { allPlugins } from '../plugins/index.js';
import type { SpindleConfig, SpindlePlugin } from '../core/plugin/plugin-api.js';
import type { StoryFormat } from '../core/workspace/story-format.js';
import { findConfigRoot, loadConfigFromDisk } from '../core/workspace/config-loader.js';
import {
  COMPILER_CONFIG_FILENAME, COMPILER_SCRIPT_GLOB, compilerFormatError, isCompilerScript, readCompilerProject, TWEE_SOURCE_GLOB,
  usesTwee2, type CompilerProject, type CompilerSources,
} from '../core/workspace/compiler-project.js';
import { spindleWorkspaceManifests, unsupportedVersionMessage, type SpindleTarget } from '../core/workspace/spindle-version.js';
import {
  MACRO_SOURCE_GLOB,
  canDiscoverProjectPath,
  findProjectSources,
  findProjectRoot,
  isExcludedProjectFile,
  isMacroSource,
  isTweeFile,
  isTweeLanguage,
  isWithin,
} from '../core/workspace/macro-sources.js';

const SOURCE_WATCH_PATTERNS = [
  TWEE_SOURCE_GLOB, MACRO_SOURCE_GLOB,
  '**/spindle.config.*', '**/*twee-config.*', `**/{package.json,.git,${COMPILER_CONFIG_FILENAME}}`,
];
const SPINDLE_MANIFEST = 'node_modules/@rohal12/spindle/package.json';
const RENAME_REQUESTS = new Set(['onPrepareRename', 'onRenameRequest']);
const FORMAT_REQUESTS = new Set(['onDocumentFormatting', 'onDocumentRangeFormatting']);
const EDIT_REQUESTS = new Set([
  ...RENAME_REQUESTS, ...FORMAT_REQUESTS, 'onCodeAction', 'onExecuteCommand',
]);

/**
 * Convert a file:// URI to a filesystem path.
 * Returns the original string if it is not a file URI.
 */
function uriToFsPath(uri: string): string {
  try {
    return fileURLToPath(uri);
  } catch {
    return uri;
  }
}

/**
 * Convert a filesystem path to a file:// URI string.
 */
function fsPathToUri(fsPath: string): string {
  return pathToFileURL(fsPath).toString();
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function sourceIdentity(uri: string): string {
  const path = uriToFsPath(uri);
  if (isAbsolute(path)) {
    // A buffer can claim its file before the first save creates it.
    for (let ancestor = path; ; ancestor = dirname(ancestor)) {
      const target = realPath(ancestor);
      if (target) return fsPathToUri(resolve(target, relative(ancestor, path)));
      if (dirname(ancestor) === ancestor) break;
    }
  }
  return canonicalSourceUri(uri);
}

/**
 * Whether a URI names a project config file (matches the
 * `spindle.config.*` and `*twee-config.*` watcher globs).
 */
function isConfigFileUri(uri: string): boolean {
  const name = basename(uriToFsPath(uri));
  return name.startsWith('spindle.config.') || name.includes('twee-config.');
}

/**
 * Start the Spindle LSP server.
 *
 * Supports `--stdio` (default) and `--socket=<port>` transport modes.
 * Without a transport flag the server talks over stdin/stdout, which the
 * language-server library would otherwise refuse to guess.
 */
export function startServer(args: string[]): void {
  const hasTransport = args.some(arg => /^--(stdio|node-ipc|socket|pipe)(=|$)/.test(arg));
  const connection = hasTransport
    ? createConnection(ProposedFeatures.all)
    : createConnection(ProposedFeatures.all, process.stdin, process.stdout);
  const documents = new Map<string, TextDocument>();
  const documentIdentities = new Map<string, string>();
  const editorUris = new Map<string, string>();
  const unreadableStories = new Map<string, 'format' | 'references'>();
  let workspace: WorkspaceModel;
  let activePlugins: SpindlePlugin[] = [];
  let workspaceRoot: string | undefined;
  let projectRoot: string | undefined;
  let realWorkspaceRoot: string | undefined;
  let realProjectRoot: string | undefined;
  let otherRoots: string[] = [];
  let watchRelativePaths = false;
  let projectWatcher: Promise<Disposable | undefined> | undefined;
  let compilerWatchers: FileSystemWatcher[] = [];
  let manifestWatcher: Promise<Disposable | undefined> | undefined;
  let workspaceManifests: ReturnType<typeof spindleWorkspaceManifests> = [];
  let compilerPaths: CompilerSources | undefined;
  let compilerProject: CompilerProject | undefined;
  let compilerContextPaths = new Set<string>();
  let compilerInputs = new Set<string>();
  let compilerFormatDirs = new Set<string>();
  let startupWarning: string | undefined;
  let startupConfigError: string | undefined;
  let startupSchemaErrors: string[] = [];
  let scanRevision = 0;
  let rescanPending = false;
  let scanError: string | undefined;
  let completeInitialScan: () => void;
  const initialScan = new Promise<void>(resolve => { completeInitialScan = resolve; });

  connection.onInitialize((params) => {
    console.error('[spindle-lsp] onInitialize called');
    const initOptions = (params.initializationOptions ?? {}) as Partial<SpindleConfig>;

    // Determine workspace root from LSP params (try multiple sources)
    const root =
      (initOptions.workspaceRoot !== undefined ? uriToFsPath(initOptions.workspaceRoot) : undefined) ??
      (params.workspaceFolders?.[0]?.uri
        ? uriToFsPath(params.workspaceFolders[0].uri)
        : undefined) ??
      (params.rootUri ? uriToFsPath(params.rootUri) : undefined);
    workspaceRoot = root === undefined ? undefined : resolve(root);
    if (workspaceRoot) updateProjectRoots(workspaceRoot);
    otherRoots = (params.workspaceFolders ?? [])
      .map(folder => resolve(uriToFsPath(folder.uri)))
      .filter(folder => folder !== workspaceRoot);
    watchRelativePaths = params.capabilities.workspace?.didChangeWatchedFiles?.relativePatternSupport === true;

    // Load project config from disk if we have a workspace root
    let projectConfig: ReturnType<typeof loadConfigFromDisk> = { macros: {} };
    try {
      if (realWorkspaceRoot) projectConfig = loadConfigFromDisk(findConfigRoot(realWorkspaceRoot));
    } catch (error) {
      startupConfigError = `Could not load macro config: ${(error as Error).message}`;
      console.error('[spindle-lsp] config load failed:', error);
    }

    const config: SpindleConfig = {
      disabledPlugins: initOptions.disabledPlugins,
      diagnostics: initOptions.diagnostics,
      workspaceRoot: realWorkspaceRoot,
    };

    // Create workspace model
    workspace = new WorkspaceModel({
      workspaceRoot: realWorkspaceRoot,
      diskUri: uri => {
        const identity = documentIdentities.get(uri);
        return identity && editorUris.get(identity) === uri ? identity : uri;
      },
    });
    console.error('[spindle-lsp] workspaceRoot:', workspaceRoot ?? 'undefined');
    const target: SpindleTarget = workspace.target;
    console.error('[spindle-lsp] target Spindle:', target.version ? `${target.version} (${target.source})` : 'not detected');
    if (!target.supported) {
      const message = unsupportedVersionMessage(target);
      console.error('[spindle-lsp] WARNING:', message);
      // Shown once the client is connected; diagnostics (SP001) repeat it per project
      startupWarning = `spindle-lsp: ${message}`;
    }

    // Load and filter plugins
    activePlugins = loadPlugins(allPlugins, config);
    console.error('[spindle-lsp] plugins loaded:', activePlugins.map(p => p.id).join(', '));

    // Wait for the complete model before returning edits or deciding whether
    // StoryData enables Spindle semantics. Foreign projects answer null
    // (diagnostics are emptied in computeDiagnostics).
    const model = workspace;
    const canRunRequest = (method: string) => {
      if (scanError || !model.initialized || !model.isSpindleProject()) return false;
      if (EDIT_REQUESTS.has(method)) {
        if (rescanPending) return false;
        if (unreadableStories.size > 0 && RENAME_REQUESTS.has(method)) return false;
      }
      return true;
    };
    const captureEditor = (uri: string) => {
      const document = documents.get(uri);
      const version = document?.version;
      return () => documents.get(uri) === document && document?.version === version;
    };
    const pluginConnection = gateConnection(connection, async method => {
      await initialScan;
      if (!canRunRequest(method)) return false;
      await model.refreshMediaDestinations();
      return canRunRequest(method);
    }, resolveRequestUri, (method, requestedUri, position) => {
      if (!FORMAT_REQUESTS.has(method) && !RENAME_REQUESTS.has(method)) return;
      const editor = openDocumentUri(requestedUri);
      const requestedIsCurrent = captureEditor(requestedUri);
      const aliasIsCurrent = editor && editor !== requestedUri ? captureEditor(editor) : undefined;
      return {
        isCurrent: () => requestedIsCurrent() && (aliasIsCurrent?.() ?? true),
        captureDispatch(uri) {
          const revision = scanRevision;
          const text = model.documents.getText(uri);
          const editorIsCurrent = captureEditor(uri);
          return () => scanRevision === revision && canRunRequest(method)
            && model.documents.getText(uri) === text && resolveRequestUri(requestedUri, method, position) === uri
            && editorIsCurrent();
        },
      };
    });

    // Initialize each plugin with context
    const workspaceEdit = params.capabilities.workspace?.workspaceEdit;
    for (const plugin of activePlugins) {
      plugin.initialize({
        connection: pluginConnection, workspace, config,
        canApplyEdit: params.capabilities.workspace?.applyEdit === true,
        canCreateFile: workspaceEdit?.documentChanges === true && workspaceEdit.resourceOperations?.includes('create'),
        projectRoot: () => realProjectRoot,
        signatureLabelOffsetSupport: params.capabilities.textDocument?.signatureHelp
          ?.signatureInformation?.parameterInformation?.labelOffsetSupport,
        openDocument,
        documentLanguageId: uri => documents.get(uri)?.languageId,
        isCurrentEditTarget: uri => sourceIdentity(uri) === (documentIdentities.get(uri) ?? canonicalSourceUri(uri)),
        ...(workspaceEdit?.documentChanges
          ? { documentVersion: (uri: string) => documents.get(uri)?.version ?? null } : {}),
      });
    }

    const refresh = params.capabilities.workspace;
    let spindle = workspace.isSpindleProject();
    workspace.on('storyFormatChanged', (format: StoryFormat) => {
      // Log and refresh when the features switch on or off, not when only
      // the name of another format changes
      if (format.isSpindle === spindle) return;
      spindle = format.isSpindle;
      if (format.isSpindle) {
        console.error('[spindle-lsp] story format is Spindle; language features enabled');
      } else if (format.name !== undefined) {
        console.error(`[spindle-lsp] story format "${format.name}" is not Spindle; language features disabled`);
      } else {
        console.error('[spindle-lsp] story format undetermined; language features disabled');
      }
      // Ask the client to re-request what it caches for open documents
      // (diagnostics are republished by the diagnostics plugin)
      const requests = [
        refresh?.semanticTokens?.refreshSupport && 'workspace/semanticTokens/refresh',
        refresh?.inlayHint?.refreshSupport && 'workspace/inlayHint/refresh',
        refresh?.codeLens?.refreshSupport && 'workspace/codeLens/refresh',
      ];
      for (const method of requests) {
        if (method) connection.sendRequest(method).catch(() => { /* not answered */ });
      }
    });

    // Load user-defined macros from project config
    if (Object.keys(projectConfig.macros).length > 0) {
      workspace.macros.loadConfig(projectConfig.macros);
      startupSchemaErrors = workspace.macros.configuredSchemaErrors();
      console.error('[spindle-lsp] loaded config macros:', Object.keys(projectConfig.macros).length);
    }

    return {
      capabilities: buildCapabilities(activePlugins),
    };
  });

  function registerWatchers(watchers: FileSystemWatcher[]): Promise<Disposable | undefined> {
    return connection.client.register(DidChangeWatchedFilesNotification.type, { watchers })
      .catch(() => undefined); // The client may not support dynamic registration.
  }

  function watchProjectRoot(): void {
    if (!watchRelativePaths) return;
    const previous = projectWatcher;
    const watchers = [...compilerWatchers];
    if (realProjectRoot && realProjectRoot !== workspaceRoot) {
      const baseUri = fsPathToUri(realProjectRoot);
      watchers.push(...SOURCE_WATCH_PATTERNS.map(pattern => ({ globPattern: { baseUri, pattern } })));
    }
    projectWatcher = watchers.length > 0 ? registerWatchers(watchers) : undefined;
    void Promise.all([projectWatcher, previous]).then(([, registration]) => registration?.dispose());
  }

  function watchCompilerSources(): void {
    if (!watchRelativePaths || !realProjectRoot) return;
    const root = realProjectRoot;
    const outsideProject = (path: string) => !isWithin(path, root);
    const inputs = [...compilerInputs];
    const extraFiles = [...(compilerPaths?.keys() ?? [])].filter(path => {
      if (inputs.includes(path)) return false;
      // Watch physical targets whose suffix is outside the applicable source globs.
      if (!outsideProject(path)) return !isTweeFile(path) && !isMacroSource(path);
      return (!isTweeFile(path) && !isCompilerScript(path))
        || !inputs.some(input => outsideProject(input) && isWithin(path, input));
    });
    const watcher = (path: string, pattern: string): FileSystemWatcher => ({
      globPattern: { baseUri: fsPathToUri(dirname(path)), pattern },
    });
    const watchers = [
      ...inputs.flatMap(path => {
        const name = relative(dirname(path), path) || '.';
        const prefix = name === '.' ? '' : `${escape(name)}/`;
        // The global source globs already cover descendants inside the root.
        return [
          watcher(path, escape(name)),
          { ...watcher(path, `${prefix}**/*`), kind: WatchKind.Create | WatchKind.Delete },
          ...(outsideProject(path) ? [TWEE_SOURCE_GLOB, COMPILER_SCRIPT_GLOB]
            .map(pattern => watcher(path, `${prefix}${pattern}`)) : []),
        ];
      }),
      ...[...compilerFormatDirs].flatMap(path => {
        const name = escape(basename(path));
        return [watcher(path, name), watcher(path, `${name}/**/*`)];
      }),
      ...extraFiles.map(path => watcher(path, escape(basename(path)))),
      ...[...compilerContextPaths].map(path => watcher(path, escape(basename(path)))),
    ];
    // The compiler's search list omits default directories that do not exist yet.
    if (compilerProject?.formatDirs) {
      watchers.push({
        globPattern: { baseUri: fsPathToUri(root), pattern: '*' },
        kind: WatchKind.Create | WatchKind.Delete,
      });
    }
    if (JSON.stringify(watchers) === JSON.stringify(compilerWatchers)) return;
    compilerWatchers = watchers;
    watchProjectRoot();
  }

  function watchWorkspaceManifests(): void {
    workspaceManifests = realWorkspaceRoot ? spindleWorkspaceManifests(realWorkspaceRoot) : [];
    if (!watchRelativePaths) return;
    const previous = manifestWatcher;
    const watchers = workspaceManifests.flatMap(({ dir, patterns }) => patterns.map(pattern => ({
      globPattern: { baseUri: fsPathToUri(dir), pattern },
    })));
    manifestWatcher = watchers.length > 0 ? registerWatchers(watchers) : undefined;
    void Promise.all([manifestWatcher, previous]).then(([, registration]) => registration?.dispose());
  }

  function showSchemaErrors(errors: string[]): void {
    if (errors.length) showError(errors.join('\n'));
  }

  function showError(message: string): void {
    void connection.sendNotification(ShowMessageNotification.type, {
      type: MessageType.Error, message,
    }).catch(() => { /* The client may already have disconnected. */ });
  }

  connection.onInitialized(() => {
    if (startupConfigError) showError(startupConfigError);
    showSchemaErrors(startupSchemaErrors);
    if (startupWarning) {
      void connection.sendNotification(ShowMessageNotification.type, {
        type: MessageType.Warning, message: startupWarning,
      }).catch(() => { /* The client may already have disconnected. */ });
    }
    const watchers: FileSystemWatcher[] = SOURCE_WATCH_PATTERNS.map(globPattern => ({ globPattern }));
    if (realWorkspaceRoot && watchRelativePaths) {
      for (let dir = realWorkspaceRoot; dirname(dir) !== dir;) {
        dir = dirname(dir);
        watchers.push({
          globPattern: { baseUri: fsPathToUri(dir), pattern: `{package.json,.git,{spindle.config,t3lt.twee-config}.{yaml,yml,json},${COMPILER_CONFIG_FILENAME},${SPINDLE_MANIFEST}}` },
        });
      }
    }
    void registerWatchers(watchers);
    watchProjectRoot();
    watchWorkspaceManifests();

    // Initial workspace scan — deferred so it doesn't block request processing
    if (workspace) {
      setImmediate(() => {
        if (scanRevision === 0) void scanWorkspace();
      });
    }
  });

  // --- Document synchronization ---

  function openDocument(uri: string): TextDocument | undefined {
    const identity = documentIdentities.get(uri) ?? sourceIdentity(uri);
    let editor: string | undefined;
    for (const [candidate, target] of documentIdentities) {
      if (target === identity && sourceIdentity(candidate) === target) editor = candidate;
    }
    return editor === undefined ? undefined : documents.get(editor);
  }

  function openDocumentUri(uri: string): string | undefined {
    const editor = editorUris.get(documentIdentities.get(uri) ?? sourceIdentity(uri));
    return editor === uri || (editor && belongsToModel(uriToFsPath(uri))) ? editor : undefined;
  }

  function resolveRequestUri(uri: string, method: string, position?: Position): string | undefined {
    const identity = documentIdentities.get(uri);
    if (identity && identity !== sourceIdentity(uri)) return undefined;
    const editor = openDocumentUri(uri);
    if (!editor || editor === uri) return uri;
    if (sourceIdentity(editor) !== documentIdentities.get(editor)) return undefined;
    if (FORMAT_REQUESTS.has(method) && workspace.isLegacyFormatSource(uri)) return uri;
    const active = documents.get(editor)!;
    const requested = documents.get(uri);
    if (requested) return requested.getText() === active.getText() ? editor : undefined;
    if (canonicalSourceUri(uri) === canonicalSourceUri(editor)) return editor;

    // These responses carry their own target URIs. A request from the disk
    // name can use the live index if its source agrees through the cursor line.
    if (position && ['onDefinition', 'onReferences', 'onRenameRequest'].includes(method)) {
      try {
        const path = uriToFsPath(uri);
        if (!isAbsolute(path)) return undefined;
        const disk = TextDocument.create(uri, active.languageId, 0, readRegularFile(path));
        const prefix = { start: { line: 0, character: 0 }, end: { line: position.line + 1, character: 0 } };
        if (disk.getText(prefix) === active.getText(prefix)) return editor;
      } catch {
        // No readable source against which to validate the position.
      }
    }
  }

  function updateProjectRoots(root: string): void {
    projectRoot = findProjectRoot(root);
    realWorkspaceRoot = realPath(root) ?? root;
    realProjectRoot = realWorkspaceRoot === root ? projectRoot : findProjectRoot(realWorkspaceRoot);
  }

  function isInOtherWorkspace(path: string, selectedRoot: string | undefined, physical = false): boolean {
    return otherRoots.some(folder => {
      const root = physical ? realPath(folder) ?? folder : folder;
      return isWithin(path, root)
        && (!selectedRoot || !isWithin(path, selectedRoot) || (root !== selectedRoot && isWithin(root, selectedRoot)));
    });
  }

  /** The selected model excludes independently marked and separately declared projects. */
  function belongsToModel(fsPath: string): boolean {
    if (!isAbsolute(fsPath)) return true;
    if (isInOtherWorkspace(fsPath, workspaceRoot)) return false;
    if (!workspaceRoot || !projectRoot || !realProjectRoot) return true;

    const directory = dirname(fsPath);
    const target = realPath(fsPath);
    // An unsaved file can still be in a linked directory.
    const realDirectory = target ? dirname(target) : realPath(directory) ?? directory;
    if (isInOtherWorkspace(target ?? realDirectory, realWorkspaceRoot, true)) return false;
    if (compilerPaths?.has(target ?? fsPath)) return true;
    if (compilerContextPaths.has(target ?? fsPath)) return false;
    if (compilerPaths) return false;
    if (realDirectory !== directory && isWithin(directory, workspaceRoot)
      && findProjectRoot(directory, projectRoot) !== projectRoot) return false;
    // An explicitly opened project symlink or macro tab can supply editor context.
    return (isWithin(directory, projectRoot) || isWithin(realDirectory, realProjectRoot) || isMacroSource(fsPath))
      && findProjectRoot(realDirectory, realProjectRoot) === realProjectRoot;
  }

  /** Match automatic discovery when an editor buffer no longer owns a source. */
  function canDiscoverWorkspaceFile(fsPath: string): boolean {
    if (compilerPaths) {
      return compilerPaths.has(fsPath) && belongsToModel(fsPath);
    }
    return (isTweeFile(fsPath) || isMacroSource(fsPath))
      && (!realProjectRoot || isWithin(fsPath, realProjectRoot))
      && !isExcludedProjectFile(fsPath, realProjectRoot)
      && canDiscoverProjectPath(fsPath, realProjectRoot ?? dirname(fsPath))
      && isRegularFile(fsPath)
      && belongsToModel(fsPath);
  }

  function isModelDocument(doc: TextDocument, identity: string): boolean {
    // A retargeted alias still has the old target's text until the client reopens it.
    if (sourceIdentity(doc.uri) !== identity) return false;
    const path = uriToFsPath(doc.uri);
    if (!belongsToModel(path)) return false;
    if (!isAbsolute(path)) return isTweeLanguage(doc.languageId);
    return compilerPaths !== undefined || isTweeFile(path) || isMacroSource(path) || isTweeLanguage(doc.languageId);
  }

  function syncEditorDocument(doc: TextDocument, identity: string): void {
    if (scanError || !isModelDocument(doc, identity)) return;
    const previous = editorUris.get(identity) ?? identity;
    if (previous !== doc.uri && workspace.documents.has(previous)) workspace.documents.close(previous);
    editorUris.set(identity, doc.uri);
    unreadableStories.delete(identity);
    workspace.documents.update(doc.uri, doc.getText(), doc.version);
    updateFormatContext();
  }

  connection.onDidOpenTextDocument(({ textDocument }) => {
    if (!workspace) return;
    const doc = TextDocument.create(
      textDocument.uri,
      textDocument.languageId,
      textDocument.version,
      textDocument.text,
    );
    documents.set(textDocument.uri, doc);
    const identity = sourceIdentity(doc.uri);
    documentIdentities.set(doc.uri, identity);
    syncEditorDocument(doc, identity);
  });

  connection.onDidChangeTextDocument(({ textDocument, contentChanges }) => {
    const existing = documents.get(textDocument.uri);
    if (existing) {
      const updated = TextDocument.update(
        existing,
        contentChanges,
        textDocument.version,
      );
      documents.set(textDocument.uri, updated);
      const identity = documentIdentities.get(updated.uri)!;
      // Keep the last changed buffer last, even when it is outside the story model.
      documentIdentities.delete(updated.uri);
      documentIdentities.set(updated.uri, identity);
      syncEditorDocument(updated, identity);
    }
  });

  connection.onDidCloseTextDocument(({ textDocument }) => {
    documents.delete(textDocument.uri);
    const identity = documentIdentities.get(textDocument.uri);
    documentIdentities.delete(textDocument.uri);
    if (!identity || editorUris.get(identity) !== textDocument.uri) return;

    const otherEditor = [...documentIdentities].reverse().find(([uri, target]) =>
      target === identity && isModelDocument(documents.get(uri)!, identity),
    );
    if (otherEditor) {
      syncEditorDocument(documents.get(otherEditor[0])!, identity);
      return;
    }
    editorUris.delete(identity);
    if (identity !== textDocument.uri) workspace.documents.close(textDocument.uri);
    refreshDiskDocument(identity, uriToFsPath(identity));
  });

  // --- File watcher events ---

  function isStorySource(fsPath: string): boolean {
    const kind = compilerPaths?.get(fsPath);
    return kind ? kind === 'story' : isTweeFile(fsPath);
  }

  function readDiskSource(uri: string, fsPath: string): string | undefined {
    const previous = unreadableStories.get(uri);
    unreadableStories.delete(uri);
    const story = isStorySource(fsPath);
    try {
      if (!story) return readRegularFile(fsPath);
      const text = readFormatContextSource(fsPath, usesTwee2(compilerProject?.sourcePaths?.get(fsPath) ?? fsPath, compilerProject));
      // A skipped source can still contain references the compiler will load.
      if (text === undefined) unreadableStories.set(uri, 'references');
      return text;
    } catch (error) {
      if (story) {
        unreadableStories.set(uri, 'format');
        if (previous !== 'format') showError((error as Error).message);
        console.error('[spindle-lsp]', error);
      }
    }
  }

  function updateFormatContext(): void {
    workspace.setFormatContextAvailable(![...unreadableStories.values()].includes('format'));
  }

  /** Refresh discoverable disk sources and drop deleted, excluded or unreadable files. */
  function refreshDiskDocument(uri: string, fsPath: string, deleted = false): void {
    if (scanError) return;
    const discoverable = !deleted && canDiscoverWorkspaceFile(fsPath);
    if (!discoverable) unreadableStories.delete(uri);
    const text = discoverable ? readDiskSource(uri, fsPath) : undefined;
    if (text !== undefined) {
      workspace.documents.update(uri, text);
    } else if (workspace.documents.has(uri)) {
      workspace.documents.close(uri);
    }
    updateFormatContext();
  }

  /** Re-read the project config and replace the user macro overrides. */
  function reloadProjectConfig(): boolean {
    if (!realWorkspaceRoot) return false;
    try {
      const projectConfig = loadConfigFromDisk(findConfigRoot(realWorkspaceRoot));
      workspace.macros.loadConfig(projectConfig.macros);
      showSchemaErrors(workspace.macros.configuredSchemaErrors());
      console.error('[spindle-lsp] reloaded config macros:', Object.keys(projectConfig.macros).length);
    } catch (err) {
      // Keep the previous config (e.g. file saved mid-edit with a syntax error)
      showError(`Could not reload macro config: ${(err as Error).message}`);
      console.error('[spindle-lsp] config reload failed:', err);
      return false;
    }
    return true;
  }

  /** Drop sources that moved into another project, then discover newly eligible files. */
  function refreshProjectMembership(root: string): void {
    const previousRoot = realProjectRoot;
    updateProjectRoots(root);
    if (realProjectRoot !== previousRoot) watchProjectRoot();
    void scanWorkspace();
  }

  async function scanWorkspace(): Promise<void> {
    const revision = ++scanRevision;
    rescanPending = true;
    try {
      const root = realProjectRoot;
      const project = root ? await readCompilerProject(root) : undefined;
      const paths = root ? await findProjectSources(root, project?.sources) : [];
      if (revision !== scanRevision) return;
      compilerProject = project;
      compilerPaths = project?.sources;
      compilerInputs = watchedPaths(project?.inputs?.filter(input => input !== '-'));
      compilerFormatDirs = watchedPaths(project?.formatDirs);
      compilerContextPaths = watchedPaths([...project?.sourcePaths ?? []]
        .filter(([path]) => !compilerPaths?.has(path))
        .flatMap(([path, selected]) => [path, selected]));
      watchCompilerSources();
      const formatError = compilerFormatError(project);
      if (formatError) throw formatError;
      scanError = undefined;
      for (const uri of workspace.documents.getUris()) {
        const path = uriToFsPath(uri);
        const identity = documentIdentities.get(uri);
        if (identity && editorUris.get(identity) === uri) {
          if (isModelDocument(documents.get(uri)!, identity)) continue;
          editorUris.delete(identity);
        } else if (canDiscoverWorkspaceFile(path)) continue;
        workspace.documents.close(uri);
      }
      for (const uri of unreadableStories.keys()) {
        if (!canDiscoverWorkspaceFile(uriToFsPath(uri))) unreadableStories.delete(uri);
      }
      for (const [uri, identity] of [...documentIdentities].reverse()) {
        if (!editorUris.has(identity)) syncEditorDocument(documents.get(uri)!, identity);
      }
      const initialContents = new Map<string, string>();
      for (const path of paths) {
        const uri = fsPathToUri(path);
        if (editorUris.has(uri) || !canDiscoverWorkspaceFile(path)) continue;
        const text = readDiskSource(uri, path);
        if (text === workspace.documents.getText(uri)) continue;
        if (text === undefined) workspace.documents.close(uri);
        else if (workspace.initialized) workspace.documents.update(uri, text);
        else initialContents.set(uri, text);
      }
      updateFormatContext();
      workspace.setCompilerProject(project);
      if (!workspace.initialized) {
        console.error('[spindle-lsp] scanned', initialContents.size, 'files from root:', realProjectRoot ?? 'undefined');
        workspace.initialize(initialContents);
        console.error('[spindle-lsp] workspace initialized, macros:', workspace.macros.getAllMacros().length);
      }
    } catch (error) {
      if (revision !== scanRevision) return;
      const message = `Workspace scan failed: ${error instanceof Error ? error.message : String(error)}`;
      if (scanError !== message) showError(message);
      scanError = message;
      editorUris.clear();
      unreadableStories.clear();
      for (const uri of workspace.documents.getUris()) workspace.documents.close(uri);
      workspace.setCompilerProject(undefined);
      console.error('[spindle-lsp] workspace scan failed:', error);
    } finally {
      if (revision === scanRevision) {
        rescanPending = false;
        completeInitialScan();
      }
    }
  }

  function watchedPaths(paths: readonly string[] = []): Set<string> {
    return new Set(paths.flatMap(path => {
      const target = realPath(path);
      return target ? [resolve(path), target] : [resolve(path)];
    }));
  }

  connection.onDidChangeWatchedFiles(({ changes }) => {
    if (!workspace) return;

    let configChanged = false;
    let rootsChanged = false;
    let versionChanged = false;
    let manifestPatternsChanged = false;
    for (const change of changes) {
      let fsPath = uriToFsPath(change.uri);
      if (!isAbsolute(fsPath)) continue;
      // Relative watchers can report paths through a linked workspace root.
      // Preserve the relative suffix so links below that root stay excluded.
      if (workspaceRoot && realWorkspaceRoot && workspaceRoot !== realWorkspaceRoot && isWithin(fsPath, workspaceRoot)) {
        fsPath = resolve(realWorkspaceRoot, relative(workspaceRoot, fsPath));
      }
      if ([...compilerFormatDirs].some(dir => isWithin(fsPath, dir))) rootsChanged = true;
      const membershipChange = change.type !== FileChangeType.Changed;
      if (compilerProject?.formatDirs && membershipChange && dirname(fsPath) === realProjectRoot) rootsChanged = true;
      if (compilerContextPaths.has(fsPath) || (membershipChange
        && [...compilerInputs].some(input => isWithin(fsPath, input)))) rootsChanged = true;
      const configFile = isConfigFileUri(change.uri);
      const name = basename(fsPath);
      const compilerConfigFile = name === COMPILER_CONFIG_FILENAME;
      if (configFile || compilerConfigFile || name === 'package.json' || name === '.git') {
        if (!realWorkspaceRoot || !realProjectRoot) continue;
        const ancestor = isWithin(realWorkspaceRoot, dirname(fsPath));
        if (ancestor && configFile) configChanged = true;
        const nested = isWithin(fsPath, realProjectRoot) && !isExcludedProjectFile(dirname(fsPath), realProjectRoot);
        if (compilerConfigFile && dirname(fsPath) === realProjectRoot) rootsChanged = true;
        if (name === 'package.json') {
          // Ignore unrelated dependencies, but include Spindle installations
          // along the lookup path (including a hoisted installation).
          const installation = resolve(fsPath, '../../../..');
          manifestPatternsChanged ||= ancestor;
          versionChanged ||= ancestor || nested
            || workspaceManifests.some(source => source.matches(fsPath))
            || (resolve(installation, SPINDLE_MANIFEST) === fsPath
              && isWithin(realWorkspaceRoot, installation));
        }
        if (change.type !== FileChangeType.Changed && (ancestor || nested)) rootsChanged = true;
        continue;
      }

      // A client may report a retargeted alias as Changed, even if both targets were already indexed.
      const trackedIdentity = documentIdentities.get(change.uri) ?? documentIdentities.get(fsPathToUri(fsPath));
      if (trackedIdentity && sourceIdentity(change.uri) !== trackedIdentity) rootsChanged = true;

      const selectedIdentity = compilerProject?.sourceIdentities?.get(fsPath);
      if (compilerPaths && (selectedIdentity !== undefined || compilerPaths.has(fsPath)
        || isTweeFile(fsPath) || isCompilerScript(fsPath) || compilerInputs.has(fsPath))) {
        const target = realPath(fsPath);
        const selected = target !== undefined && compilerPaths.has(target);
        if (membershipChange || !selected || (selectedIdentity !== undefined && selectedIdentity !== target)
          || (compilerProject?.media?.length && isStorySource(target))) rootsChanged = true;
        if (selected) fsPath = target;
      }

      // The editor owns open documents: ignore disk changes/deletions until
      // didClose, which re-reads the file from disk (or removes it).
      const identity = fsPathToUri(fsPath);
      const openIdentity = documentIdentities.get(identity);
      if (editorUris.has(identity) || (openIdentity && editorUris.get(openIdentity) === identity)) continue;
      refreshDiskDocument(identity, fsPath, change.type === FileChangeType.Deleted);
    }

    if (rootsChanged && workspaceRoot) refreshProjectMembership(workspaceRoot);
    if (manifestPatternsChanged) watchWorkspaceManifests();
    const macrosChanged = configChanged && reloadProjectConfig();
    if (macrosChanged || versionChanged) workspace.refresh();
  });

  // --- Lifecycle ---

  connection.onShutdown(() => {
    for (const plugin of activePlugins) {
      plugin.dispose?.();
    }
    workspace?.dispose();
  });

  connection.listen();
}
