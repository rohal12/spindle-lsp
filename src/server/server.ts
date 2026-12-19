import {
  createConnection,
  ProposedFeatures,
  DidChangeWatchedFilesNotification,
  FileChangeType,
} from 'vscode-languageserver/node';
import type { FileSystemWatcher } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { readRegularFile } from '../core/workspace/regular-files.js';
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
import { unsupportedVersionMessage, type SpindleTarget } from '../core/workspace/spindle-version.js';
import {
  MACRO_SOURCE_GLOB,
  canDiscoverProjectPath,
  findProjectSources,
  findProjectRoot,
  isExcludedProjectFile,
  isMacroSource,
  isTweeFile,
  isWithin,
} from '../core/workspace/macro-sources.js';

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
  const target = isAbsolute(path) ? realPath(path) : undefined;
  return target ? fsPathToUri(target) : canonicalSourceUri(uri);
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
  const unreadableStories = new Set<string>();
  let workspace: WorkspaceModel;
  let activePlugins: SpindlePlugin[] = [];
  let workspaceRoot: string | undefined;
  let projectRoot: string | undefined;
  let realWorkspaceRoot: string | undefined;
  let realProjectRoot: string | undefined;
  let otherRoots: string[] = [];
  let watchRelativePaths = false;
  let startupWarning: string | undefined;
  let scanRevision = 0;
  let rescanPending = false;
  let rescanFailed = false;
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
      diskUri: uri => documentIdentities.get(uri) ?? uri,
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
    const openDocumentUri = (uri: string) => {
      const editor = editorUris.get(documentIdentities.get(uri) ?? sourceIdentity(uri));
      return editor === uri || (editor && belongsToModel(uriToFsPath(uri))) ? editor : undefined;
    };
    const pluginConnection = gateConnection(connection, async () => {
      await initialScan;
      return model.initialized && model.isSpindleProject();
    }, uri => openDocumentUri(uri) ?? uri);

    // Initialize each plugin with context
    const workspaceEdit = params.capabilities.workspace?.workspaceEdit;
    for (const plugin of activePlugins) {
      plugin.initialize({
        connection: pluginConnection, workspace, config,
        canApplyEdit: params.capabilities.workspace?.applyEdit === true,
        canCreateFile: workspaceEdit?.documentChanges === true && workspaceEdit.resourceOperations?.includes('create'),
        hasFormatContext: () => !rescanPending && !rescanFailed && unreadableStories.size === 0,
        signatureLabelOffsetSupport: params.capabilities.textDocument?.signatureHelp
          ?.signatureInformation?.parameterInformation?.labelOffsetSupport,
        openDocumentUri,
        documentLanguageId: uri => documents.get(uri)?.languageId,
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
      console.error(format.isSpindle
        ? '[spindle-lsp] story format is Spindle; language features enabled'
        : `[spindle-lsp] story format "${format.name}" is not Spindle; language features disabled`);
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
      console.error('[spindle-lsp] loaded config macros:', Object.keys(projectConfig.macros).length);
    }

    return {
      capabilities: buildCapabilities(activePlugins),
    };
  });

  connection.onInitialized(() => {
    if (startupWarning) void connection.window.showWarningMessage(startupWarning);
    // Register for file watching (fire-and-forget — don't block the connection)
    const patterns = [
      '**/*.tw', '**/*.twee', MACRO_SOURCE_GLOB,
      '**/spindle.config.*', '**/*twee-config.*', '**/{package.json,.git}',
    ];
    const watchers: FileSystemWatcher[] = patterns.map(globPattern => ({ globPattern }));
    if (realWorkspaceRoot && watchRelativePaths) {
      if (realProjectRoot && realProjectRoot !== workspaceRoot) {
        const baseUri = fsPathToUri(realProjectRoot);
        watchers.push(...patterns.map(pattern => ({ globPattern: { baseUri, pattern } })));
      }
      for (let dir = realWorkspaceRoot; dirname(dir) !== dir;) {
        dir = dirname(dir);
        watchers.push({
          globPattern: { baseUri: fsPathToUri(dir), pattern: '{spindle.config,t3lt.twee-config}.{yaml,yml,json}' },
        });
      }
    }
    connection.client.register(DidChangeWatchedFilesNotification.type, { watchers })
      .catch(() => { /* client may not support dynamic registration */ });

    // Initial workspace scan — deferred so it doesn't block request processing
    if (workspace) {
      setImmediate(async () => {
        try {
          const fileContents = new Map<string, string>();
          let root: string | undefined;
          let paths: string[];
          do {
            root = realProjectRoot;
            paths = root ? await findProjectSources(root) : [];
          } while (root !== realProjectRoot);
          for (const path of paths) {
            const uri = fsPathToUri(path);
            if (editorUris.has(uri) || !canDiscoverWorkspaceFile(path)) continue;
            const text = readDiskSource(uri, path);
            if (text !== undefined) fileContents.set(uri, text);
          }
          console.error('[spindle-lsp] scanned', fileContents.size, 'files from root:', root ?? 'undefined');
          workspace.initialize(fileContents);
          console.error('[spindle-lsp] workspace initialized, macros:', workspace.macros.getAllMacros().length);
        } catch (err) {
          console.error('[spindle-lsp] workspace scan failed:', err);
        } finally {
          // Failed scans release pending requests too, without enabling edits
          // against a partial model.
          completeInitialScan();
        }
      });
    }
  });

  // --- Document synchronization ---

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
    if (realDirectory !== directory && isWithin(directory, workspaceRoot)
      && findProjectRoot(directory, projectRoot) !== projectRoot) return false;
    return findProjectRoot(realDirectory, realProjectRoot) === realProjectRoot;
  }

  /** Match automatic discovery when an editor buffer no longer owns a source. */
  function canDiscoverWorkspaceFile(fsPath: string): boolean {
    return (isTweeFile(fsPath) || isMacroSource(fsPath))
      && (!realProjectRoot || isWithin(fsPath, realProjectRoot))
      && !isExcludedProjectFile(fsPath, realProjectRoot)
      && canDiscoverProjectPath(fsPath, realProjectRoot ?? dirname(fsPath))
      && belongsToModel(fsPath);
  }

  function syncEditorDocument(doc: TextDocument, identity: string): void {
    if (!belongsToModel(uriToFsPath(doc.uri))) return;
    const previous = editorUris.get(identity) ?? identity;
    if (previous !== doc.uri && workspace.documents.has(previous)) workspace.documents.close(previous);
    editorUris.set(identity, doc.uri);
    unreadableStories.delete(identity);
    workspace.documents.update(doc.uri, doc.getText(), doc.version);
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
      syncEditorDocument(updated, documentIdentities.get(updated.uri)!);
    }
  });

  connection.onDidCloseTextDocument(({ textDocument }) => {
    documents.delete(textDocument.uri);
    const identity = documentIdentities.get(textDocument.uri);
    documentIdentities.delete(textDocument.uri);
    if (!identity || editorUris.get(identity) !== textDocument.uri) return;

    const otherEditor = [...documents.values()].find(doc =>
      documentIdentities.get(doc.uri) === identity && belongsToModel(uriToFsPath(doc.uri)),
    );
    if (otherEditor) {
      syncEditorDocument(otherEditor, identity);
      return;
    }
    editorUris.delete(identity);
    if (identity !== textDocument.uri) workspace.documents.close(textDocument.uri);
    refreshDiskDocument(identity, uriToFsPath(identity));
  });

  // --- File watcher events ---

  function readDiskSource(uri: string, fsPath: string): string | undefined {
    unreadableStories.delete(uri);
    try {
      return isTweeFile(fsPath) ? readFormatContextSource(fsPath) : readRegularFile(fsPath);
    } catch (error) {
      if (isTweeFile(fsPath)) {
        unreadableStories.add(uri);
        console.error('[spindle-lsp]', error);
      }
    }
  }

  /** Refresh discoverable disk sources and drop deleted, excluded or unreadable files. */
  function refreshDiskDocument(uri: string, fsPath: string, deleted = false): void {
    const discoverable = !deleted && canDiscoverWorkspaceFile(fsPath);
    if (!discoverable) unreadableStories.delete(uri);
    const text = discoverable ? readDiskSource(uri, fsPath) : undefined;
    if (text !== undefined) {
      workspace.documents.update(uri, text);
    } else if (workspace.documents.has(uri)) {
      workspace.documents.close(uri);
    }
  }

  /** Re-read the project config and replace the user macro overrides. */
  function reloadProjectConfig(): void {
    if (!realWorkspaceRoot) return;
    try {
      const projectConfig = loadConfigFromDisk(findConfigRoot(realWorkspaceRoot));
      workspace.macros.loadConfig(projectConfig.macros);
      console.error('[spindle-lsp] reloaded config macros:', Object.keys(projectConfig.macros).length);
    } catch (err) {
      // Keep the previous config (e.g. file saved mid-edit with a syntax error)
      console.error('[spindle-lsp] config reload failed:', err);
      return;
    }
    workspace.refresh();
  }

  /** Drop sources that moved into another project, then discover newly eligible files. */
  function refreshProjectMembership(root: string): void {
    updateProjectRoots(root);
    for (const uri of workspace.documents.getUris()) {
      const identity = documentIdentities.get(uri);
      if (identity ? belongsToModel(uriToFsPath(uri)) : canDiscoverWorkspaceFile(uriToFsPath(uri))) continue;
      if (identity) editorUris.delete(identity);
      workspace.documents.close(uri);
    }
    for (const uri of unreadableStories) {
      if (!canDiscoverWorkspaceFile(uriToFsPath(uri))) unreadableStories.delete(uri);
    }
    for (const doc of documents.values()) {
      const identity = documentIdentities.get(doc.uri)!;
      if (!editorUris.has(identity)) syncEditorDocument(doc, identity);
    }
    if (!workspace.initialized || !realProjectRoot) return;
    const revision = ++scanRevision;
    rescanPending = true;
    void findProjectSources(realProjectRoot).then(paths => {
      if (revision !== scanRevision) return;
      for (const path of paths) {
        const uri = fsPathToUri(path);
        if (!editorUris.has(uri) && !workspace.documents.has(uri)) refreshDiskDocument(uri, path);
      }
      rescanFailed = false;
    }).catch(error => {
      if (revision !== scanRevision) return;
      rescanFailed = true;
      console.error('[spindle-lsp] workspace rescan failed:', error);
    }).finally(() => {
      if (revision === scanRevision) rescanPending = false;
    });
  }

  connection.onDidChangeWatchedFiles(({ changes }) => {
    if (!workspace) return;

    let configChanged = false;
    let rootsChanged = false;
    for (const change of changes) {
      let fsPath = uriToFsPath(change.uri);
      if (!isAbsolute(fsPath)) continue;
      // Relative watchers can report paths through a linked workspace root.
      // Preserve the relative suffix so links below that root stay excluded.
      if (workspaceRoot && realWorkspaceRoot && workspaceRoot !== realWorkspaceRoot && isWithin(fsPath, workspaceRoot)) {
        fsPath = resolve(realWorkspaceRoot, relative(workspaceRoot, fsPath));
      }
      const configFile = isConfigFileUri(change.uri);
      const name = basename(fsPath);
      if (configFile || name === 'package.json' || name === '.git') {
        if (!realWorkspaceRoot || !realProjectRoot) continue;
        const ancestor = isWithin(realWorkspaceRoot, dirname(fsPath));
        if (ancestor && configFile) configChanged = true;
        const nested = isWithin(fsPath, realProjectRoot) && !isExcludedProjectFile(dirname(fsPath), realProjectRoot);
        if (change.type !== FileChangeType.Changed && (ancestor || nested)) rootsChanged = true;
        continue;
      }

      // The editor owns open documents: ignore disk changes/deletions until
      // didClose, which re-reads the file from disk (or removes it).
      const identity = fsPathToUri(fsPath);
      const openIdentity = documentIdentities.get(identity);
      if (editorUris.has(identity) || (openIdentity && editorUris.get(openIdentity) === identity)) continue;
      refreshDiskDocument(identity, fsPath, change.type === FileChangeType.Deleted);
    }

    if (rootsChanged && workspaceRoot) refreshProjectMembership(workspaceRoot);
    if (configChanged) {
      reloadProjectConfig();
    }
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
