import {
  createConnection,
  ProposedFeatures,
  DidChangeWatchedFilesNotification,
  ErrorCodes,
  FileChangeType,
  WatchKind,
  MessageType,
  ResponseError,
  ShowMessageNotification,
} from 'vscode-languageserver/node';
import type { Connection, Diagnostic, DidChangeTextDocumentParams, DidChangeWatchedFilesParams, DidCloseTextDocumentParams,
  DidOpenTextDocumentParams, Disposable, FileSystemWatcher, InitializeParams, Position, SymbolInformation } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { escape } from 'glob';
import { isRegularFile, readRegularFile } from '../core/workspace/regular-files.js';
import { readFormatContextSource } from '../core/workspace/format-context-source.js';
import { missingStoryVariablesOwner } from '../core/workspace/story-variables-owner.js';
import { canonicalSourceUri, physicalSourcePath } from '../core/workspace/source-order.js';

import { WorkspaceModel } from '../core/workspace/workspace-model.js';
import { loadPlugins } from '../core/plugin/plugin-loader.js';
import { buildCapabilities } from './capabilities.js';
import { gateConnection, requestDocumentUri, type Handler, type RegisterRequest } from './story-format-gate.js';
import { allPlugins } from '../plugins/index.js';
import type { PluginContext, SpindleConfig, SpindlePlugin, StorySourceChecks } from '../core/plugin/plugin-api.js';
import type { Passage } from '../core/types.js';
import type { StoryFormat } from '../core/workspace/story-format.js';
import { findConfigRoot, loadConfigFromDisk } from '../core/workspace/config-loader.js';
import {
  COMPILER_CONFIG_FILENAME, COMPILER_SCRIPT_GLOB, compilerFormatError, isCompilerScript, readCompilerProject,
  sameCompilerProject, TWEE_SOURCE_GLOB,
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
  return isAbsolute(path) ? fsPathToUri(physicalSourcePath(path)) : canonicalSourceUri(uri);
}

/**
 * Whether a URI names a project config file (matches the
 * `spindle.config.*` and `*twee-config.*` watcher globs).
 */
function isConfigFileUri(uri: string): boolean {
  const name = basename(uriToFsPath(uri));
  return name.startsWith('spindle.config.') || name.includes('twee-config.');
}

function isProjectMarker(uri: string): boolean {
  const name = basename(uriToFsPath(uri));
  return name === 'package.json' || name === '.git' || name === COMPILER_CONFIG_FILENAME || isConfigFileUri(uri);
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
  let session: ReturnType<typeof createProjectSession>;
  let rootless: ReturnType<typeof routeRootlessProjects> | undefined;
  connection.onInitialize(params => {
    const options = (params.initializationOptions ?? {}) as Partial<SpindleConfig>;
    const rootUri = options.workspaceRoot ?? params.workspaceFolders?.[0]?.uri ?? params.rootUri;
    const root = rootUri === undefined ? params.rootPath : rootUri === null ? null : uriToFsPath(rootUri);
    if (root == null) {
      rootless = routeRootlessProjects(connection, params);
      session = rootless.drafts;
    } else {
      session = createProjectSession(connection, params, resolve(root));
    }
    return { capabilities: session.capabilities };
  });
  connection.onInitialized(() => session.initialized());
  connection.onDidOpenTextDocument(params => (rootless ?? session).open(params));
  connection.onDidChangeTextDocument(params => (rootless ?? session).change(params));
  connection.onDidCloseTextDocument(params => (rootless ?? session).close(params));
  connection.onDidChangeWatchedFiles(params => {
    if (rootless) rootless.watched(params);
    else session.watched(params);
  });
  connection.onShutdown(() => {
    for (const project of rootless?.projects() ?? [session]) project.shutdown();
  });
  connection.listen();
}

/** A rootless client can have open files from several independent projects. */
function routeRootlessProjects(connection: Connection, params: InitializeParams) {
  type Project = ReturnType<typeof createProjectSession>;
  type ProjectHandlers = {
    root: string | undefined;
    project: Project;
    handlers: Map<string, Handler>;
    suspendDiagnostics(): void;
    resumeDiagnostics(): void;
  };
  const openProjects = new Map<string, ProjectHandlers>();
  const projects = new Map<string | undefined, ProjectHandlers>();
  const registeredMethods = new Set<string>();
  const projectDiagnostics = new Map<string, Map<Project, Diagnostic[]>>();
  const openingDocuments = new Map<string, Promise<void>>();
  let membershipRefresh: Promise<void> | undefined;

  function publishDiagnostics(uri: string) {
    const owner = openProjects.get(uri)?.project;
    const reports = projectDiagnostics.get(uri);
    const diagnostics = owner ? reports?.get(owner) ?? []
      : distinct([...reports?.values() ?? []].flat(), diagnostic => JSON.stringify(diagnostic));
    void connection.sendDiagnostics({ uri, diagnostics });
  }

  const liveDocument = (uri: string) => {
    for (const { project } of projects.values()) {
      const document = project.openDocument(uri);
      if (document) return document;
    }
  };
  const diskProject = (path: string) => {
    const root = findProjectRoot(dirname(path));
    return getProject(root, root);
  };
  const activeProjects = () => new Set(openProjects.values());
  const compilerOwner = (path: string) => {
    const active = activeProjects();
    return [...projects.values()].find(entry => active.has(entry) && entry.project.isCompilerMember(path));
  };
  const forUri = (uri: string) => {
    const path = uriToFsPath(sourceIdentity(uri));
    if (!isAbsolute(path)) return getProject(uri, undefined);
    return compilerOwner(path) ?? diskProject(path);
  };

  function getProject(key: string | undefined, root: string | undefined) {
    const existing = projects.get(key);
    if (existing) return existing;
    const handlers = new Map<string, Handler>();
    let diagnosticsSuspended = false;
    const hasSharedProjectConflict = async (check: (peer: Project) => Promise<boolean>) => {
      const active = activeProjects();
      const conflicts = await Promise.all([...active].filter(entry => entry.project !== project).map(entry => check(entry.project)));
      return conflicts.some(Boolean) || [...activeProjects()].some(entry => !active.has(entry));
    };
    const project = createProjectSession(connection, params, root, (method, handler, register) => {
      handlers.set(method, handler);
      if (registeredMethods.has(method)) return;
      registeredMethods.add(method);
      register(async (...args) => {
        const uri = requestDocumentUri(method, args[0]);
        const waitForProjects = FORMAT_REQUESTS.has(method) || method === 'onRenameRequest' || method === 'onCodeAction'
          || method === 'onExecuteCommand';
        const trackBuffer = EDIT_REQUESTS.has(method) && (waitForProjects || membershipRefresh !== undefined
          || (uri !== undefined && openingDocuments.has(uri)));
        const editor = () => uri !== undefined
          ? openProjects.get(uri)?.project.ownedDocument(uri) ?? liveDocument(sourceIdentity(uri))
          : undefined;
        const before = trackBuffer ? editor() : undefined;
        const version = before?.version;
        const text = before?.getText();
        if (waitForProjects) await Promise.all([...projects.values()].map(entry => entry.project.ready));
        if (uri !== undefined) {
          let opening: Promise<void> | undefined;
          while ((opening = openingDocuments.get(uri))) await opening;
        }
        if (method === 'onWorkspaceSymbol') await Promise.all(openingDocuments.values());
        while (membershipRefresh) await membershipRefresh;
        if (trackBuffer) {
          const current = editor();
          if (current?.uri !== before?.uri || current?.version !== version || current?.getText() !== text) return null;
        }
        if (method === 'onWorkspaceSymbol') {
          const results = await Promise.all([...activeProjects()].map(entry => entry.handlers.get(method)?.(...args)));
          if (!results.length) return drafts.handlers.get(method)?.(...args) ?? null;
          const symbols = results.filter(result => Array.isArray(result)).flat() as SymbolInformation[];
          return results.some(Array.isArray) ? distinct(symbols, symbol =>
            JSON.stringify([symbol.name, symbol.kind, symbol.location.uri, symbol.location.range])) : null;
        }
        if (uri === undefined) return null;
        const selected = openProjects.get(uri) ?? (isAbsolute(uriToFsPath(uri)) ? forUri(uri) : undefined);
        return selected?.handlers.get(method)?.(...args) ?? null;
      });
    }, {
      liveDocument,
      diagnosticsActive: () => !diagnosticsSuspended,
      publishDiagnostics: ({ uri, diagnostics }) => {
        if (diagnosticsSuspended) return;
        const reports = projectDiagnostics.get(uri) ?? new Map<Project, Diagnostic[]>();
        if (diagnostics.length) reports.set(project, diagnostics);
        else reports.delete(project);
        if (reports.size) projectDiagnostics.set(uri, reports);
        else projectDiagnostics.delete(uri);
        const owner = openProjects.get(uri);
        if (!owner || owner.project === project) publishDiagnostics(uri);
      },
      isSharedPassageSource: (uri, options) => {
        const identity = sourceIdentity(uri);
        return [...projects.values()].some(entry => entry.project !== project
          && entry.project.hasSharedStorySource(identity, options));
      },
      hasFormattingConflict: (uri, text, agrees) => {
        const identity = sourceIdentity(uri);
        return hasSharedProjectConflict(peer => peer.hasFormattingConflict(identity, text, agrees));
      },
      hasStaleSharedDestinations: uri => {
        const identity = sourceIdentity(uri);
        return hasSharedProjectConflict(peer => peer.hasStaleSharedDestinations(identity));
      },
      hasNewSharedSources: uris => {
        const identities = [...new Set(uris.map(sourceIdentity))];
        return hasSharedProjectConflict(peer => peer.hasUnindexedSharedSources(identities));
      },
      hasVariableDeclarationConflict: (passage, name) => {
        const identity = sourceIdentity(passage.uri);
        return [...projects.values()].some(entry => entry.project !== project
          && entry.project.hasVariableDeclarationConflict(identity, passage, name));
      },
    });
    const entry = {
      root, project, handlers,
      suspendDiagnostics() {
        diagnosticsSuspended = true;
        for (const [uri, reports] of projectDiagnostics) {
          if (!reports.delete(project)) continue;
          if (!reports.size) projectDiagnostics.delete(uri);
          publishDiagnostics(uri);
        }
      },
      resumeDiagnostics() {
        if (!diagnosticsSuspended) return;
        diagnosticsSuspended = false;
        project.refreshDiagnostics();
      },
    };
    projects.set(key, entry);
    if (key !== undefined) project.initialized(root !== undefined);
    return entry;
  }

  function refreshSource(uri: string) {
    const identity = sourceIdentity(uri);
    const path = uriToFsPath(identity);
    if (!isAbsolute(path)) return;
    for (const { project } of projects.values()) project.refreshOpenSource(identity, path);
  }

  function assignDocument(uri: string, entry: ProjectHandlers) {
    if (entry.root !== undefined && !activeProjects().has(entry)) refreshMembership([entry.project.ready]);
    openProjects.set(uri, entry);
    entry.resumeDiagnostics();
  }

  function suspendIfIdle(entry: ProjectHandlers) {
    // Keep known shared source membership current for edit safety.
    if (!activeProjects().has(entry)) entry.suspendDiagnostics();
  }

  function moveDocument(uri: string, previous: ProjectHandlers, next: ProjectHandlers, document: TextDocument) {
    if (next === previous) return;
    assignDocument(uri, next);
    previous.project.close({ textDocument: { uri } });
    suspendIfIdle(previous);
    next.project.open({ textDocument: {
      uri, languageId: document.languageId, version: document.version, text: document.getText(),
    } });
    if (projects.get(uri) === previous) {
      projects.delete(uri);
      previous.project.retire();
    }
    refreshSource(uri);
  }

  async function reconcileDocument(uri: string, previous: ProjectHandlers, isCurrent: () => boolean) {
    const path = uriToFsPath(sourceIdentity(uri));
    if (!isAbsolute(path) || previous.project.isCompilerMember(path)) return;
    const document = previous.project.ownedDocument(uri);
    if (!document) return;
    const compiler = compilerOwner(path);
    if (compiler) {
      moveDocument(uri, previous, compiler, document);
    } else if (!previous.project.acceptsDocument(document)) {
      const local = diskProject(path);
      await local.project.ready;
      if (!isCurrent() || openProjects.get(uri) !== previous) return;
      const live = previous.project.ownedDocument(uri);
      if (!live) return;
      const next = local.project.acceptsDocument(live) ? local : getProject(uri, undefined);
      moveDocument(uri, previous, next, live);
    }
  }

  async function reconcileCompilerMembership(isCurrent: () => boolean) {
    for (const [uri, previous] of openProjects) {
      if (!isCurrent()) return;
      await reconcileDocument(uri, previous, isCurrent);
    }
  }

  function refreshMembership(scans: Promise<void>[]) {
    const isCurrent = () => membershipRefresh === refresh;
    const refresh: Promise<void> = Promise.all([membershipRefresh, ...scans])
      .then(() => { if (isCurrent()) return reconcileCompilerMembership(isCurrent); })
      .finally(() => { if (isCurrent()) membershipRefresh = undefined; });
    membershipRefresh = refresh;
  }

  const drafts = getProject(undefined, undefined);
  return {
    drafts: drafts.project,
    projects: () => [...projects.values()].map(entry => entry.project),
    open(params: DidOpenTextDocumentParams) {
      const { uri, languageId } = params.textDocument;
      const entry = forUri(uri);
      assignDocument(uri, entry);
      entry.project.open(params);
      refreshSource(uri);
      if (entry.root !== undefined && (isTweeFile(uriToFsPath(uri)) || isTweeLanguage(languageId))) {
        // Compiler selection may still be loading when the editor opens the file.
        const isCurrent = () => openingDocuments.get(uri) === opening;
        const opening: Promise<void> = entry.project.ready.then(() => {
          if (!isCurrent() || openProjects.get(uri) !== entry) return;
          const document = entry.project.ownedDocument(uri);
          if (document && !entry.project.acceptsDocument(document)) return reconcileDocument(uri, entry, isCurrent);
        })
          .finally(() => { if (isCurrent()) openingDocuments.delete(uri); });
        openingDocuments.set(uri, opening);
      }
    },
    change(params: DidChangeTextDocumentParams) {
      const { uri } = params.textDocument;
      openProjects.get(uri)?.project.change(params);
      refreshSource(uri);
    },
    close(params: DidCloseTextDocumentParams) {
      const { uri } = params.textDocument;
      const project = openProjects.get(uri);
      openingDocuments.delete(uri);
      openProjects.delete(uri);
      project?.project.close(params);
      if (project) suspendIfIdle(project);
      refreshSource(uri);
      if (projectDiagnostics.has(uri)) publishDiagnostics(uri);
      if (project && projects.get(uri) === project) {
        projects.delete(uri);
        project.project.shutdown();
      }
    },
    watched(params: DidChangeWatchedFilesParams) {
      const markerDirs = params.changes
        .filter(change => change.type !== FileChangeType.Changed && isProjectMarker(change.uri))
        .map(change => dirname(uriToFsPath(change.uri)))
        .filter(isAbsolute).map(physicalSourcePath);
      if (markerDirs.length) {
        for (const [uri, previous] of openProjects) {
          const path = uriToFsPath(sourceIdentity(uri));
          const owner = previous.root;
          if (!isAbsolute(path) || !markerDirs.some(dir => isWithin(path, dir) || (owner && isWithin(owner, dir)))) continue;
          const document = previous.project.ownedDocument(uri);
          if (!document || previous.project.isCompilerMember(path)) continue;
          moveDocument(uri, previous, diskProject(path), document);
        }
        const active = activeProjects();
        for (const [root, entry] of projects) {
          if (root === undefined || !isAbsolute(root) || active.has(entry)) continue;
          // A former project with no open buffers should not become a fallback scan root.
          if (findProjectRoot(root, markerDirs.includes(root) ? '' : root) === root) continue;
          projects.delete(root);
          entry.suspendDiagnostics();
          entry.project.retire();
        }
      }
      const scans = [...projects.values()].flatMap(({ project }) => project.watched(params) ?? []);
      if (scans.length) refreshMembership(scans);
    },
  };
}

function distinct<T>(values: T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter(value => {
    const identity = key(value);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function createProjectSession(connection: Connection, params: InitializeParams, workspaceRoot: string | undefined,
  registerRequest?: RegisterRequest,
  routing?: Pick<PluginContext, 'publishDiagnostics' | 'diagnosticsActive' | 'isSharedPassageSource' | 'hasNewSharedSources'
    | 'hasVariableDeclarationConflict' | 'hasFormattingConflict'> & {
    liveDocument(uri: string): TextDocument | undefined;
    hasStaleSharedDestinations(uri: string): Promise<boolean>;
  },
) {
  const documents = new Map<string, TextDocument>();
  const documentIdentities = new Map<string, string>();
  const fileDrafts = new Set<string>();
  const sharedStories = new Map<string, { identity: string; document: TextDocument }>();
  const editorUris = new Map<string, string>();
  const unreadableStories = new Map<string, 'format' | 'references'>();
  let workspace: WorkspaceModel;
  let activePlugins: SpindlePlugin[] = [];
  let projectRoot: string | undefined;
  let realWorkspaceRoot: string | undefined;
  let realProjectRoot: string | undefined;
  let otherRoots: string[] = [];
  let watchRelativePaths = false;
  let sourceWatcher: Promise<Disposable | undefined> | undefined;
  let projectWatcher: Promise<Disposable | undefined> | undefined;
  let compilerWatchers: FileSystemWatcher[] = [];
  let manifestWatcher: Promise<Disposable | undefined> | undefined;
  let workspaceManifests: ReturnType<typeof spindleWorkspaceManifests> = [];
  let compilerPaths: CompilerSources | undefined;
  let compilerProject: CompilerProject | undefined;
  const secondaryCompilerPaths = new Set<string>();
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

  console.error('[spindle-lsp] onInitialize called');
  const initOptions = (params.initializationOptions ?? {}) as Partial<SpindleConfig>;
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
    isolateDrafts: realWorkspaceRoot !== undefined,
    isFileDraft: uri => fileDrafts.has(uri),
    diskUri: uri => {
      const identity = editorIdentity(uri);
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
  const canRunRequest = (method: string, uri?: string) => {
    if (uri !== undefined && FORMAT_REQUESTS.has(method) && isSecondarySource(uri)) return false;
    if (uri !== undefined && model.isDraft(uri)) return model.isSpindleDocument(uri);
    if (method === 'onWorkspaceSymbol') return model.initialized; // Search checks each story's format.
    if (scanError || !model.initialized) return false;
    if (EDIT_REQUESTS.has(method)) {
      if (rescanPending) return false;
      if (uri !== undefined && method === 'onPrepareRename' && isSecondarySource(uri)) return false;
      if (unreadableStories.size > 0 && RENAME_REQUESTS.has(method)) return false;
    }
    return uri === undefined ? model.isSpindleProject() : model.isSpindleDocument(uri);
  };
  const captureEditor = (uri: string) => {
    const document = editorDocument(uri);
    const version = document?.version;
    return () => editorDocument(uri) === document && document?.version === version;
  };
  const pluginConnection = gateConnection(connection, async (method, uri) => {
    await initialScan;
    if (!canRunRequest(method, uri)) return false;
    if (method === 'onWorkspaceSymbol' || (uri !== undefined && model.isDraft(uri))) return true;
    await model.refreshMediaDestinations();
    if (method === 'onRenameRequest' && canRunRequest(method, uri)) {
      const detail = await changedStoryProject();
      if (detail) throw new ResponseError(ErrorCodes.InvalidParams,
        `Cannot rename: ${detail} Reopen the project or wait for its files to be indexed.`);
    }
    return canRunRequest(method, uri);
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
        const isCurrent = () => scanRevision === revision && canRunRequest(method, uri)
          && model.documents.getText(uri) === text && resolveRequestUri(requestedUri, method, position) === uri
          && editorIsCurrent();
        if (!FORMAT_REQUESTS.has(method)) return isCurrent;
        const generation = model.isDraft(uri) ? undefined : model.markup.generation;
        const macros = projectConfig.macros;
        const formatIsCurrent = () => isCurrent() && projectConfig.macros === macros
          && (generation === undefined || model.markup.generation === generation);
        return async () => formatIsCurrent() && await isCurrentFormatContext(uri) && formatIsCurrent();
      },
    };
  }, registerRequest);

  // Initialize each plugin with context
  const workspaceEdit = params.capabilities.workspace?.workspaceEdit;
  for (const plugin of activePlugins) {
    plugin.initialize({
      connection: pluginConnection, workspace, config, clientCapabilities: params.capabilities,
      canApplyEdit: params.capabilities.workspace?.applyEdit === true,
      canCreateFile: workspaceEdit?.documentChanges === true && workspaceEdit.resourceOperations?.includes('create'),
      projectRoot: () => realProjectRoot,
      signatureLabelOffsetSupport: params.capabilities.textDocument?.signatureHelp
        ?.signatureInformation?.parameterInformation?.labelOffsetSupport,
      openDocument,
      documentLanguageId: uri => editorDocument(uri)?.languageId,
      isCurrentEditTarget: uri => !isSecondarySource(uri)
        && sourceIdentity(uri) === (editorIdentity(uri) ?? canonicalSourceUri(uri)),
      isCurrentIndexedSource,
      isCurrentMacroConfig,
      checkStorySources,
      hasFormattingConflict: routing?.hasFormattingConflict,
      hasNewSharedSources: routing?.hasNewSharedSources,
      publishDiagnostics: routing?.publishDiagnostics,
      diagnosticsActive: routing?.diagnosticsActive,
      isSharedPassageSource: (uri, options) => isSecondarySource(uri) || !!routing?.isSharedPassageSource?.(uri, options),
      hasVariableDeclarationConflict: routing?.hasVariableDeclarationConflict,
      ...(workspaceEdit?.documentChanges
        ? { documentVersion: (uri: string) => editorDocument(uri)?.version ?? null } : {}),
    });
  }

  const refresh = params.capabilities.workspace;
  const refreshMarkup = [
    refresh?.semanticTokens?.refreshSupport && 'workspace/semanticTokens/refresh',
    refresh?.inlayHint?.refreshSupport && 'workspace/inlayHint/refresh',
  ].filter((method): method is string => typeof method === 'string');
  const refreshLenses = refresh?.codeLens?.refreshSupport && activePlugins.some(plugin => plugin.id === 'code-lens');
  if (refreshMarkup.length || refreshLenses) {
    let previouslyEnabled: boolean | undefined;
    workspace.on('modelReady', () => {
      const enabled = workspace.isSpindleProject() || workspace.documents.getUris().some(uri => workspace.isDraft(uri));
      // Cached results can change after edits anywhere in the model. On the
      // initial scan, clear markup if the default Spindle features switched off.
      const requests = (previouslyEnabled === undefined ? !enabled : enabled || previouslyEnabled)
        ? [...refreshMarkup] : [];
      if (refreshLenses && previouslyEnabled !== undefined && (enabled || previouslyEnabled)) {
        requests.push('workspace/codeLens/refresh');
      }
      for (const method of requests) {
        void connection.sendRequest(method).catch(() => { /* client disconnected or declined */ });
      }
      previouslyEnabled = enabled;
    });
  }
  let spindle = workspace.isSpindleProject();
  workspace.on('storyFormatChanged', (format: StoryFormat) => {
    // Report changes to feature availability.
    if (format.isSpindle === spindle) return;
    spindle = format.isSpindle;
    if (format.isSpindle) {
      console.error('[spindle-lsp] story format is Spindle; language features enabled');
    } else if (format.name !== undefined) {
      console.error(`[spindle-lsp] story format "${format.name}" is not Spindle; language features disabled`);
    } else {
      console.error('[spindle-lsp] story format undetermined; language features disabled');
    }
  });

  // Load user-defined macros from project config
  if (Object.keys(projectConfig.macros).length > 0) {
    workspace.macros.loadConfig(projectConfig.macros);
    startupSchemaErrors = workspace.macros.configuredSchemaErrors();
    console.error('[spindle-lsp] loaded config macros:', Object.keys(projectConfig.macros).length);
  }

  function registerWatchers(watchers: FileSystemWatcher[]): Promise<Disposable | undefined> {
    return connection.client.register(DidChangeWatchedFilesNotification.type, { watchers })
      .catch(() => undefined); // The client may not support dynamic registration.
  }

  function watchProjectRoot(): void {
    if (!watchRelativePaths) return;
    const previous = projectWatcher;
    const watchers = [...compilerWatchers];
    if (realProjectRoot && (registerRequest || realProjectRoot !== workspaceRoot)) {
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

  function initialized(watchFiles = true): void {
    if (startupConfigError) showError(startupConfigError);
    showSchemaErrors(startupSchemaErrors);
    if (startupWarning) {
      void connection.sendNotification(ShowMessageNotification.type, {
        type: MessageType.Warning, message: startupWarning,
      }).catch(() => { /* The client may already have disconnected. */ });
    }
    const relativeProjectWatchers = registerRequest !== undefined && watchRelativePaths;
    const watchers: FileSystemWatcher[] = relativeProjectWatchers ? []
      : SOURCE_WATCH_PATTERNS.map(globPattern => ({ globPattern }));
    if (realWorkspaceRoot && watchRelativePaths) {
      for (let dir = realWorkspaceRoot; dirname(dir) !== dir;) {
        dir = dirname(dir);
        watchers.push({
          globPattern: { baseUri: fsPathToUri(dir), pattern: `{package.json,.git,{spindle.config,t3lt.twee-config}.{yaml,yml,json},${COMPILER_CONFIG_FILENAME},${SPINDLE_MANIFEST}}` },
        });
      }
    }
    // Rootless clients without relative patterns share one global registration.
    if (watchFiles && watchers.length && (!registerRequest || !workspaceRoot || relativeProjectWatchers)) {
      sourceWatcher = registerWatchers(watchers);
    }
    watchProjectRoot();
    watchWorkspaceManifests();

    // Initial workspace scan — deferred so it doesn't block request processing
    if (workspace) {
      setImmediate(() => {
        if (scanRevision === 0) void scanWorkspace();
      });
    }
  }

  // --- Document synchronization ---

  function editorIdentity(uri: string): string | undefined {
    return documentIdentities.get(uri) ?? sharedStories.get(uri)?.identity;
  }

  function editorDocument(uri: string): TextDocument | undefined {
    return documents.get(uri) ?? sharedStories.get(uri)?.document;
  }

  function ownedDocument(uri: string): TextDocument | undefined {
    return documentIdentities.get(uri) === sourceIdentity(uri) ? documents.get(uri) : undefined;
  }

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
    const identity = editorIdentity(uri);
    if (identity && identity !== sourceIdentity(uri)) return undefined;
    const editor = openDocumentUri(uri);
    if (!editor || editor === uri) return uri;
    if (sourceIdentity(editor) !== editorIdentity(editor)) return undefined;
    if (FORMAT_REQUESTS.has(method) && workspace.isLegacyFormatSource(uri)) return uri;
    const active = editorDocument(editor)!;
    const requested = editorDocument(uri);
    if (requested) return requested.getText() === active.getText() ? editor : undefined;
    if (canonicalSourceUri(uri) === canonicalSourceUri(editor)) return editor;

    // These responses carry their own target URIs. A request from the disk
    // name can use the live index if its source agrees through the cursor line.
    if (position && ['onDefinition', 'onReferences', 'onRenameRequest'].includes(method)) {
      try {
        const path = uriToFsPath(sourceIdentity(uri));
        if (!isAbsolute(path)) return undefined;
        const disk = TextDocument.create(uri, active.languageId, 0, readRegularFile(path, undefined, diskSourceEncoding(path)));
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

  function isSecondarySource(uri: string): boolean {
    if (!otherRoots.length) return false;
    const path = uriToFsPath(uri);
    if (!isAbsolute(path)) return false;
    const identity = uriToFsPath(sourceIdentity(uri));
    return secondaryCompilerPaths.has(identity) || isInOtherWorkspace(path, workspaceRoot)
      || isInOtherWorkspace(identity, realWorkspaceRoot, true);
  }

  function updateSecondaryCompilerPaths(project: CompilerProject | undefined): void {
    secondaryCompilerPaths.clear();
    if (!otherRoots.length) return;
    // An edit can target the canonical URI even when the compiler selected a link.
    for (const [selected, identity] of project?.sourceIdentities ?? []) {
      if (isInOtherWorkspace(selected, workspaceRoot) || isInOtherWorkspace(selected, realWorkspaceRoot, true)) {
        secondaryCompilerPaths.add(identity);
      }
    }
  }

  /** The selected model excludes independently marked and separately declared projects. */
  function belongsToModel(fsPath: string, ignoreCompilerSelection = false): boolean {
    if (!isAbsolute(fsPath)) return true;
    if (!workspaceRoot || !projectRoot || !realProjectRoot) return true;

    const directory = dirname(fsPath);
    const target = realPath(fsPath);
    const selected = !ignoreCompilerSelection && compilerPaths?.has(target ?? fsPath);
    // Explicit compiler inputs can contribute to the story across workspace boundaries.
    if (selected && !compilerProject?.implicitSources) return true;
    if (isInOtherWorkspace(fsPath, workspaceRoot)) return false;
    // An unsaved file can still be in a linked directory.
    const realDirectory = target ? dirname(target) : realPath(directory) ?? directory;
    if (isInOtherWorkspace(target ?? realDirectory, realWorkspaceRoot, true)) return false;
    if (selected) return true;
    const output = compilerProject?.output;
    if (output === fsPath || output === (target ?? fsPath) || compilerContextPaths.has(target ?? fsPath)) return false;
    if (!ignoreCompilerSelection && compilerPaths) return false;
    if (realDirectory !== directory && isWithin(directory, workspaceRoot)
      && findProjectRoot(directory, projectRoot) !== projectRoot) return false;
    // An explicitly opened project symlink or macro tab can supply editor context.
    return (isWithin(directory, projectRoot) || isWithin(realDirectory, realProjectRoot) || isMacroSource(fsPath))
      && findProjectRoot(realDirectory, realProjectRoot) === realProjectRoot;
  }

  /** Apply the receiving project's source discovery rules. */
  function canDiscoverWorkspaceFile(fsPath: string, keepOpen = false): boolean {
    if (registerRequest && !workspaceRoot) return false;
    if (compilerPaths) {
      return compilerPaths.has(fsPath) && belongsToModel(fsPath);
    }
    return (isTweeFile(fsPath) || isMacroSource(fsPath))
      && (!realProjectRoot || isWithin(fsPath, realProjectRoot))
      && !isExcludedProjectFile(fsPath, realProjectRoot)
      && canDiscoverProjectPath(fsPath, realProjectRoot ?? dirname(fsPath), keepOpen)
      && (keepOpen || isRegularFile(fsPath))
      && belongsToModel(fsPath);
  }

  function isModelDocument(doc: TextDocument, identity: string): boolean {
    // A retargeted alias still has the old target's text until the client reopens it.
    if (sourceIdentity(doc.uri) !== identity) return false;
    const path = uriToFsPath(doc.uri);
    if (!fileDrafts.has(doc.uri) && !belongsToModel(path)) return false;
    if (!isAbsolute(path)) return isTweeLanguage(doc.languageId);
    return compilerPaths !== undefined || isTweeFile(path) || isMacroSource(path) || isTweeLanguage(doc.languageId);
  }

  function updateFileDraft(doc: TextDocument, identity: string): void {
    const path = uriToFsPath(doc.uri);
    if (compilerPaths && isAbsolute(path) && !compilerPaths.has(uriToFsPath(identity))
      && (isTweeFile(path) || isTweeLanguage(doc.languageId)) && belongsToModel(path, true)) {
      fileDrafts.add(doc.uri);
    } else {
      fileDrafts.delete(doc.uri);
    }
  }

  function syncEditorDocument(doc: TextDocument, identity: string): void {
    if ((scanError && !workspace.isDraft(doc.uri)) || !isModelDocument(doc, identity)) return;
    const previous = editorUris.get(identity) ?? identity;
    if (previous !== doc.uri && workspace.documents.has(previous)) {
      workspace.documents.close(previous);
      sharedStories.delete(previous);
    }
    editorUris.set(identity, doc.uri);
    unreadableStories.delete(identity);
    workspace.documents.update(doc.uri, doc.getText(), doc.version);
    updateFormatContext();
  }

  function syncUnindexedEditorDocuments(): void {
    for (const [uri, identity] of [...documentIdentities].reverse()) {
      if (!editorUris.has(identity)) syncEditorDocument(documents.get(uri)!, identity);
    }
  }

  function open({ textDocument }: DidOpenTextDocumentParams): void {
    if (!workspace) return;
    const doc = TextDocument.create(
      textDocument.uri,
      textDocument.languageId,
      textDocument.version,
      textDocument.text,
    );
    documents.set(textDocument.uri, doc);
    sharedStories.delete(doc.uri);
    const identity = sourceIdentity(doc.uri);
    documentIdentities.set(doc.uri, identity);
    updateFileDraft(doc, identity);
    syncEditorDocument(doc, identity);
  }

  function change({ textDocument, contentChanges }: DidChangeTextDocumentParams): void {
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
  }

  function close({ textDocument }: DidCloseTextDocumentParams): void {
    const draft = workspace.isDraft(textDocument.uri);
    fileDrafts.delete(textDocument.uri);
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
    if (draft || identity !== textDocument.uri) workspace.documents.close(textDocument.uri);
    if (!draft) refreshDiskDocument(identity, uriToFsPath(identity));
  }

  // --- File watcher events ---

  function isStorySource(fsPath: string): boolean {
    const kind = compilerPaths?.get(fsPath);
    return kind ? kind === 'story' : isTweeFile(fsPath);
  }

  function diskSourceEncoding(path: string) {
    return compilerPaths?.has(path) ? 'compiler' : 'utf8';
  }

  async function changedStoryProject(storiesOnly = false): Promise<string | undefined> {
    const root = realProjectRoot;
    if (!root) return;
    const indexed = compilerProject;
    const revision = scanRevision;
    try {
      if (findProjectRoot(realWorkspaceRoot ?? root) !== root) return 'The project root changed.';
      const current = await readCompilerProject(root);
      const paths = await findProjectSources(root, current?.sources);
      if (scanRevision !== revision || !sameCompilerProject(indexed, current)) {
        return 'The compiler project or its inputs changed.';
      }
      const added = paths.find(path => {
        if ((storiesOnly && !isStorySource(path)) || !canDiscoverWorkspaceFile(path)) return false;
        const uri = fsPathToUri(path);
        return !workspace.documents.has(editorUris.get(uri) ?? uri) && !unreadableStories.has(uri);
      });
      if (added) return `${added} has not been indexed.`;
    } catch {
      return 'The current story sources could not be checked.';
    }
  }

  function storySourcesAreCurrent(includeMacroSources = false): boolean {
    return workspace.documents.getUris().every(source => {
      const relevant = workspace.isMacroSource(source) ? includeMacroSources && !workspace.isDraft(source)
        : workspace.includesStoryData(source);
      return !relevant || (belongsToModel(uriToFsPath(source)) && isCurrentIndexedSource(source));
    });
  }

  async function storySourcesMatchIndex(): Promise<boolean> {
    return !await changedStoryProject(true) && unreadableStories.size === 0 && storySourcesAreCurrent();
  }

  async function checkStorySources(uri: string, options: StorySourceChecks): Promise<StorySourceChecks | null> {
    if (workspace.isDraft(uri)) {
      const current = isCurrentIndexedSource(uri);
      return { sharedDestinations: current, storyVariablesOwner: current, variableDeclarations: current };
    }
    const generation = workspace.markup.generation;
    const editorIsCurrent = captureEditor(uri);
    const owner = options.storyVariablesOwner ? missingStoryVariablesOwner(workspace) : undefined;
    const [staleDestinations, sharedOwner] = await Promise.all([
      options.sharedDestinations && routing?.hasStaleSharedDestinations(uri),
      owner !== undefined && routing?.hasNewSharedSources?.([owner]),
    ]);
    const current = await storySourcesMatchIndex();
    if (!canRunRequest('onCodeAction', uri) || generation !== workspace.markup.generation || !editorIsCurrent()) return null;
    return {
      sharedDestinations: current && !staleDestinations,
      storyVariablesOwner: current && !sharedOwner,
      variableDeclarations: current,
    };
  }

  async function isCurrentFormatContext(uri: string): Promise<boolean> {
    if (workspace.isDraft(uri)) return isCurrentMacroConfig() && isCurrentIndexedSource(uri);
    return !await changedStoryProject() && isCurrentMacroConfig() && storySourcesAreCurrent(true) && [...unreadableStories.keys()].every(source => {
      // Malformed non-metadata sources can be skipped by the format scan.
      // A save may have turned one into a source of StoryData.
      const path = uriToFsPath(source);
      try {
        return readStoryFormatSource(path) === undefined;
      } catch {
        return false;
      }
    });
  }

  function isCurrentIndexedSource(uri: string, purpose?: 'edit'): boolean {
    const indexedText = workspace.documents.getText(uri);
    const editor = editorDocument(uri);
    if (editor) return editor.getText() === indexedText;
    if (!uri.startsWith('file:')) return true;
    const path = uriToFsPath(uri);
    const encoding = diskSourceEncoding(path);
    try {
      // Without an editor buffer, the compiler's Windows-1252 fallback
      // cannot establish the editor's character offsets.
      return readRegularFile(path, undefined, purpose === 'edit' && encoding === 'compiler'
        ? 'compiler-unicode' : encoding) === indexedText;
    } catch {
      return false;
    }
  }

  function readStoryFormatSource(path: string): string | undefined {
    return readFormatContextSource(path, usesTwee2(compilerProject?.sourcePaths?.get(path) ?? path, compilerProject), diskSourceEncoding(path));
  }

  function readDiskSource(uri: string, fsPath: string): string | undefined {
    const previous = unreadableStories.get(uri);
    unreadableStories.delete(uri);
    const story = isStorySource(fsPath);
    const encoding = diskSourceEncoding(fsPath);
    try {
      if (!story) {
        return routing?.liveDocument(uri)?.getText() ?? readRegularFile(fsPath, undefined, encoding);
      }
      const text = readStoryFormatSource(fsPath);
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
    workspace.setFormatContextAvailable(!scanError && ![...unreadableStories.values()].includes('format'));
  }

  /** Refresh discoverable disk sources and drop deleted, excluded or unreadable files. */
  function refreshDiskDocument(uri: string, fsPath: string, deleted = false): void {
    if (scanError || syncSharedStory(uri, fsPath)) return;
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

  function canShareStory(path: string, keepOpen = false): boolean {
    return isAbsolute(path) && isStorySource(path) && canDiscoverWorkspaceFile(path, keepOpen);
  }

  function hasPendingStorySource(identity: string): boolean {
    // A compiler project can discover sources outside its root while an edit request is in flight.
    return workspaceRoot !== undefined && (!workspace.initialized || rescanPending) && isAbsolute(uriToFsPath(identity));
  }

  function hasSharedStorySource(identity: string, options?: Parameters<NonNullable<PluginContext['isSharedPassageSource']>>[1]): boolean {
    if (options?.includePendingProjects && hasPendingStorySource(identity)) return true;
    const uri = editorUris.get(identity) ?? identity;
    const fixApplies = options?.diagnosticFixApplies;
    const name = options?.existingLinkTarget;
    if (fixApplies) {
      if (!usesStorySource(identity)) return false;
      if (scanError || unreadableStories.size > 0 || !isCurrentMacroConfig(true)) return true;
      // Unsaved passage names can shift generated destinations during media allocation.
      if (name !== undefined && (!workspace.isSpindleProject()
        || workspace.refreshMediaDestinations() !== undefined || workspace.hasPassageDestination(name))) return true;
      return !fixApplies(workspace, uri);
    }
    if (scanError) return false;
    if (workspace.isCompilerStorySource(identity)) return true;
    if (!workspace.documents.has(uri) || workspace.isDraft(uri) || workspace.isMacroSource(uri)) return false;
    // A standalone view of the edited file has no separate story sources to update.
    return [...unreadableStories.keys(), ...workspace.passages.getDocumentUris()]
      .some(other => other !== identity && other !== uri && !workspace.isDraft(other));
  }

  function usesStorySource(identity: string): boolean {
    const path = uriToFsPath(identity);
    if (compilerPaths?.get(path) === 'story') return true;
    const uri = editorUris.get(identity) ?? identity;
    return workspaceRoot !== undefined && workspace.documents.has(uri) && !workspace.isDraft(uri) && !workspace.isMacroSource(uri);
  }

  async function hasUnindexedSharedSources(identities: readonly string[]): Promise<boolean> {
    const paths = identities.filter(identity => !hasSharedStorySource(identity)).map(uriToFsPath).filter(isAbsolute);
    if (!realProjectRoot || !paths.length) return false;
    if (identities.some(hasPendingStorySource)) return true;
    try {
      const root = findProjectRoot(realWorkspaceRoot ?? realProjectRoot);
      const current = await readCompilerProject(root);
      const selected = current?.sourcePaths;
      if (selected) return paths.some(path => selected.has(path));
      const isLocalStory = (path: string) => path !== current?.output && isTweeFile(path)
        && findProjectRoot(dirname(path), root) === root;
      const candidates = paths.filter(path => isWithin(path, root) && isLocalStory(path));
      if (!candidates.length) return false;
      const sources = new Set((await findProjectSources(root)).filter(isLocalStory));
      // An already indexed standalone view becomes a separate story when another input appears.
      return candidates.some(path => sources.has(path) && (sources.size > 1 || !usesStorySource(fsPathToUri(path))));
    } catch {
      return false; // Indexed shared sources are guarded separately.
    }
  }

  async function hasStaleSharedDestinations(identity: string): Promise<boolean> {
    if (hasPendingStorySource(identity)) return true;
    if (!usesStorySource(identity)) return hasUnindexedSharedSources([identity]);
    const generation = workspace.markup.generation;
    return !await storySourcesMatchIndex() || generation !== workspace.markup.generation;
  }

  async function hasFormattingConflict(identity: string, text: string, agrees: (peer: WorkspaceModel) => Promise<boolean>): Promise<boolean> {
    if (hasPendingStorySource(identity)) return true;
    if (!usesStorySource(identity)) {
      return compilerProject?.sourcePaths?.has(uriToFsPath(identity)) || hasUnindexedSharedSources([identity]);
    }
    const uri = editorUris.get(identity) ?? identity;
    const generation = workspace.markup.generation;
    return !!scanError || !workspace.isSpindleDocument(uri) || workspace.isLegacyFormatSource(uri)
      || workspace.documents.getText(uri) !== text || !await agrees(workspace) || !await isCurrentFormatContext(uri)
      || generation !== workspace.markup.generation;
  }

  function hasVariableDeclarationConflict(identity: string, passage: Passage, name: string): boolean {
    if (hasPendingStorySource(identity)) return true;
    if (scanError || !workspace.documents.has(editorUris.get(identity) ?? identity)) return false;
    const target = workspace.getVariableDeclarationPassage(passage.name);
    if (target === undefined || target.range.start.line !== passage.range.start.line
      || sourceIdentity(target.uri) !== identity) return false;
    // Both sigils share the runtime's declaration namespace.
    return workspace.variables.getDeclared().has(name) || workspace.variables.getDeclaredTransient().has(name);
  }

  function syncSharedStory(identity: string, path: string): boolean {
    const editor = editorUris.get(identity);
    const shared = editor === undefined ? undefined : sharedStories.get(editor);
    const live = isStorySource(path) ? routing?.liveDocument(identity) : undefined;
    // As with a locally opened source, an existing overlay survives disk deletion.
    if (live && canShareStory(path, shared !== undefined) && isModelDocument(live, identity)) {
      // Index the actual editor URI and version so cross-project edits use its coordinates.
      if (shared?.document !== live || workspace.documents.getVersion(live.uri) !== live.version) {
        sharedStories.set(live.uri, { identity, document: live });
        syncEditorDocument(live, identity);
      }
      return true;
    }
    if (shared) {
      workspace.documents.close(shared.document.uri);
      sharedStories.delete(shared.document.uri);
      editorUris.delete(identity);
    }
    return false;
  }

  function refreshOpenSource(uri: string, path: string): void {
    const editor = editorUris.get(uri);
    if (editor === undefined ? compilerPaths?.has(path) || canDiscoverWorkspaceFile(path) : sharedStories.has(editor)) {
      refreshDiskDocument(uri, path);
    }
  }

  function isCurrentMacroConfig(allowStartupFallback = false): boolean {
    if (!realWorkspaceRoot) return true;
    try {
      const current = loadConfigFromDisk(findConfigRoot(realWorkspaceRoot));
      // Macro names are case-insensitive, so the order of overrides can matter.
      return isDeepStrictEqual(Object.entries(projectConfig.macros), Object.entries(current.macros));
    } catch (error) {
      // Quick fixes can still use built-ins when the same unavailable config was ignored at startup.
      return allowStartupFallback && startupConfigError === `Could not load macro config: ${(error as Error).message}`;
    }
  }

  /** Re-read the project config and replace the user macro overrides. */
  function reloadProjectConfig(): boolean {
    if (!realWorkspaceRoot) return false;
    try {
      const current = loadConfigFromDisk(findConfigRoot(realWorkspaceRoot));
      workspace.macros.loadConfig(current.macros);
      projectConfig = current;
      startupConfigError = undefined;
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
  function refreshProjectMembership(root: string): Promise<void> {
    const previousRoot = realProjectRoot;
    updateProjectRoots(root);
    if (realProjectRoot !== previousRoot) watchProjectRoot();
    return scanWorkspace();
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
      updateSecondaryCompilerPaths(project);
      compilerInputs = watchedPaths(project?.inputs?.filter(input => input !== '-'));
      compilerFormatDirs = watchedPaths(project?.formatDirs);
      compilerContextPaths = watchedPaths([...project?.sourcePaths ?? []]
        .filter(([path]) => !compilerPaths?.has(path))
        .flatMap(([path, selected]) => [path, selected]));
      watchCompilerSources();
      // Source membership is already known even when the story format is not.
      for (const [uri, identity] of documentIdentities) updateFileDraft(documents.get(uri)!, identity);
      const formatError = compilerFormatError(project);
      if (formatError) throw formatError;
      scanError = undefined;
      for (const uri of workspace.documents.getUris()) {
        const path = uriToFsPath(uri);
        const identity = editorIdentity(uri);
        if (identity && editorUris.get(identity) === uri) {
          const shared = sharedStories.has(uri);
          if ((!shared || canShareStory(uriToFsPath(identity), true))
            && isModelDocument(editorDocument(uri)!, identity)) continue;
          editorUris.delete(identity);
        } else if (canDiscoverWorkspaceFile(path)) continue;
        workspace.documents.close(uri);
        sharedStories.delete(uri);
      }
      for (const uri of unreadableStories.keys()) {
        if (!canDiscoverWorkspaceFile(uriToFsPath(uri))) unreadableStories.delete(uri);
      }
      syncUnindexedEditorDocuments();
      const initialContents = new Map<string, string>();
      for (const path of paths) {
        const uri = fsPathToUri(path);
        const editor = editorUris.get(uri);
        if ((editor !== undefined && !sharedStories.has(editor)) || !canDiscoverWorkspaceFile(path) || syncSharedStory(uri, path)) continue;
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
      unreadableStories.clear();
      for (const [identity, uri] of editorUris) {
        if (!workspace.isDraft(uri)) editorUris.delete(identity);
      }
      for (const uri of workspace.documents.getUris()) {
        if (!workspace.isDraft(uri)) workspace.documents.close(uri);
      }
      sharedStories.clear();
      updateFormatContext();
      workspace.setCompilerProject(undefined);
      if (!workspace.initialized) workspace.initialize(new Map());
      syncUnindexedEditorDocuments();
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

  function watched({ changes }: DidChangeWatchedFilesParams): Promise<void> | undefined {
    if (!workspaceRoot) return;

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
      const inCompilerInput = [...compilerInputs].some(input => isWithin(fsPath, input));
      if (compilerContextPaths.has(fsPath) || (membershipChange && inCompilerInput)) rootsChanged = true;
      const configFile = isConfigFileUri(change.uri);
      const name = basename(fsPath);
      const compilerConfigFile = name === COMPILER_CONFIG_FILENAME;
      if (isProjectMarker(change.uri)) {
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
      const trackedIdentity = editorIdentity(change.uri) ?? editorIdentity(fsPathToUri(fsPath));
      if (trackedIdentity && sourceIdentity(change.uri) !== trackedIdentity) rootsChanged = true;

      const selectedIdentity = compilerProject?.sourceIdentities?.get(fsPath);
      if (compilerPaths && (selectedIdentity !== undefined || compilerPaths.has(fsPath)
        || (inCompilerInput && (isTweeFile(fsPath) || isCompilerScript(fsPath) || compilerInputs.has(fsPath))))) {
        const target = realPath(fsPath);
        const selected = target !== undefined && compilerPaths.has(target);
        // A deduplicated spelling can have no saved identity. A link through
        // that spelling can still move an existing target to a new slot.
        if (membershipChange || !selected || target !== (selectedIdentity ?? fsPath)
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

    const scan = rootsChanged ? refreshProjectMembership(workspaceRoot) : undefined;
    if (manifestPatternsChanged) watchWorkspaceManifests();
    const macrosChanged = configChanged && reloadProjectConfig();
    if (macrosChanged || versionChanged) workspace.refresh();
    return scan;
  }

  function shutdown(): void {
    ++scanRevision;
    completeInitialScan();
    for (const watcher of [sourceWatcher, projectWatcher, manifestWatcher]) {
      void watcher?.then(registration => registration?.dispose());
    }
    for (const plugin of activePlugins) {
      plugin.dispose?.();
    }
    workspace.dispose();
  }

  function retire(): void {
    for (const uri of workspace.documents.getUris()) workspace.documents.close(uri);
    shutdown();
  }

  return { capabilities: buildCapabilities(activePlugins, params.capabilities), initialized, open, change, close, openDocument, ownedDocument, refreshOpenSource,
    watched, shutdown, retire, ready: initialScan,
    refreshDiagnostics: () => workspace.refresh(),
    acceptsDocument: (doc: TextDocument) => !!scanError || isModelDocument(doc, sourceIdentity(doc.uri)),
    hasSharedStorySource, hasVariableDeclarationConflict, hasFormattingConflict, hasStaleSharedDestinations, hasUnindexedSharedSources,
    isCompilerMember: (path: string) => compilerPaths?.has(path) && !compilerProject?.implicitSources
      && realProjectRoot !== undefined && findProjectRoot(realProjectRoot) === realProjectRoot
      && isRegularFile(resolve(realProjectRoot, COMPILER_CONFIG_FILENAME)),
  };
}
