import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverMacros } from '@rohal12/spindle/tooling';
import type { DiscoveredMacro } from '@rohal12/spindle/tooling';
import type { FileCacheEntry } from '@rohal12/twee-ts';
import { DocumentStore } from './document-store.js';
import { compareSourceUris, PassageIndex } from './passage-index.js';
import { MacroRegistry } from './macro-registry.js';
import { VariableTracker } from './variable-tracker.js';
import { WidgetRegistry } from './widget-registry.js';
import { MarkupIndex } from '../markup/markup-index.js';
import type { PassageMarkup } from '../markup/passage-markup.js';
import { isMacroSource, isTweeFile, isTweeLanguage } from './macro-sources.js';
import {
  UNDECLARED_STORY_FORMAT,
  resolveStoryFormat,
  storyDataFormats,
  storyDataFormatVersion,
  readStoryDataFormat,
  readStoryDataFormatVersion,
} from './story-format.js';
import { readInstalledSpindleVersion, resolveSpindleTarget } from './spindle-version.js';
import type { SpindleTarget } from './spindle-version.js';
import type { StoryFormat } from './story-format.js';
import type { Passage } from '../types.js';
import { isRuntimePassage, parseCompilerTwee } from '../parsing/passage-parser.js';
import { allocateMediaDestinations, formattingSourcePath, isCompilerHtmlSource, isLegacyFormattingPath, mediaStoryKey, usesTwee2, type CompilerProject, type TagAliases } from './compiler-project.js';
import { effectiveStorySources, type ImportedPassage, type StoryPassage, type StorySource } from './story-sources.js';
import supplements from '../../macro-supplements.json' with { type: 'json' };

export interface WorkspaceModelConfig {
  disabledPlugins?: string[];
  /**
   * Directory of the story project. Builtin macros are read from the
   * @rohal12/spindle installed there (or in an ancestor's node_modules).
   */
  workspaceRoot?: string;
  /** Selected paths can classify a physical batch source by its explicit alias. */
  sourcePaths?: ReadonlyMap<string, string>;
  tagAliases?: TagAliases;
  compilerProject?: CompilerProject;
  /** Keep each unsaved editor draft separate from the file-backed project. */
  isolateDrafts?: boolean;
  /** Whether a file-backed editor buffer is being edited outside compiler membership. */
  isFileDraft?(uri: string): boolean;
  /** The disk identity of an open editor buffer. */
  diskUri?(uri: string): string;
}

/**
 * The macros defined in the `{do}` code of a StoryInit passage's `content`
 * (the code the tooling API finds in it).
 */
function storyInitMacros(passage: PassageMarkup): DiscoveredMacro[] {
  return passage.pieces
    .flatMap((piece) => piece.kind === 'code' && piece.goal === 'statements' ? discoverMacros(piece.code) : []);
}

/**
 * Orchestrates all workspace-level data structures.
 *
 * Event cascade on document change:
 *   document change → passage rebuild → widget/variable rescan → emit 'modelReady'
 *
 * Changes are debounced at 200ms for rapid edits.
 *
 * Also emits 'storyFormatChanged' when the story format declared by
 * StoryData changes (see {@link isSpindleProject}).
 */
export class WorkspaceModel extends EventEmitter {
  readonly documents: DocumentStore;
  readonly passages: PassageIndex;
  private readonly _macros: MacroRegistry;
  get macros(): MacroRegistry {
    this.ensureCurrent();
    return this._macros;
  }
  private readonly _variables: VariableTracker;
  get variables(): VariableTracker {
    this.ensureCurrent();
    return this._variables;
  }
  private readonly _widgets: WidgetRegistry;
  get widgets(): WidgetRegistry {
    this.ensureCurrent();
    return this._widgets;
  }
  /** Every document's markup, read through Spindle's tooling API. */
  private readonly _markup: MarkupIndex;
  get markup(): MarkupIndex {
    this.ensureCurrent();
    return this._markup;
  }

  /** True after initialize() has completed (full workspace scan done). */
  initialized = false;

  /** The effective story format, updated with the compiler project and passages. */
  private format: StoryFormat = UNDECLARED_STORY_FORMAT;
  private formatContextAvailable = true;

  /**
   * The Spindle the project targets: the version installed under the
   * workspace root, else StoryData's `format-version`. Only a version below
   * {@link MINIMUM_SPINDLE_VERSION} matters (it is reported, not emulated).
   */
  private _target: SpindleTarget;
  get target(): SpindleTarget {
    this.ensureCurrent();
    return this._target;
  }

  private readonly workspaceRoot: string | undefined;
  private readonly isolateDrafts: boolean;
  private readonly isFileDraft?: WorkspaceModelConfig['isFileDraft'];
  private readonly sourcePaths: ReadonlyMap<string, string> | undefined;
  private readonly diskUri: (uri: string) => string;
  private readonly compareSources: typeof compareSourceUris;
  private compilerOrder = new Map<string, number>();
  private compilerProject?: CompilerProject;
  private compilerSources?: ReadonlyMap<string, 'story' | 'script'>;
  private compilerStoryData = new Map<string, { text: string; twee2Compat: boolean; formats: Array<string | undefined> }>();
  get compilerStart(): string | undefined { return this.compilerProject?.startPassage; }
  private liveMedia?: NonNullable<CompilerProject['media']>;
  private mediaDirty = true;
  private mediaKey?: string;
  private mediaRefresh?: Promise<void>;
  get compilerMedia(): NonNullable<CompilerProject['media']> { return this.liveMedia ?? this.compilerProject?.media ?? []; }
  private importedSources = new Map<string, FileCacheEntry['passages']>();
  private storySources?: { ordered: StorySource[]; passages: Map<string, StoryPassage> };
  private _tagAliases?: TagAliases;
  get tagAliases(): TagAliases | undefined { return this._tagAliases; }
  /** The version installed under the workspace root, read at startup and on refresh(). */
  private installedVersion: string | undefined;

  private analysisPending = false;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly DEBOUNCE_MS = 200;

  /** Bound listeners for cleanup in dispose(). */
  private onDocumentChanged: (uri: string) => void;
  private onDocumentOpened: (uri: string) => void;
  private onDocumentClosed: (uri: string) => void;

  constructor(config?: WorkspaceModelConfig) {
    super();
    this.documents = new DocumentStore();
    this.sourcePaths = config?.sourcePaths;
    this.isolateDrafts = config?.isolateDrafts ?? false;
    this.isFileDraft = config?.isFileDraft;
    this.diskUri = config?.diskUri ?? (uri => uri);
    this.compareSources = (left, right) => {
      const a = this.diskUri(left);
      const b = this.diskUri(right);
      const fallback = this.compilerOrder.size;
      return (this.compilerOrder.get(a) ?? fallback) - (this.compilerOrder.get(b) ?? fallback)
        || compareSourceUris(a, b);
    };
    this.setCompilerProject(config?.compilerProject, config?.tagAliases);
    this.passages = new PassageIndex(this.compareSources);
    this._macros = new MacroRegistry();
    this.macros.onChange = () => this.markup?.invalidate();
    this._variables = new VariableTracker();
    this._widgets = new WidgetRegistry();
    this._markup = new MarkupIndex({
      text: (uri) => this.documents.getText(uri),
      passages: (uri) => this.passages.getPassagesInDocument(uri),
      context: () => ({
        macros: this.toolingMacros(),
        isBlock: (name) => this.isContainer(name),
      }),
    });

    this.workspaceRoot = config?.workspaceRoot;
    this.installedVersion = this.workspaceRoot ? readInstalledSpindleVersion(this.workspaceRoot) : undefined;
    this._target = resolveSpindleTarget(this.installedVersion);

    // Load builtins + supplements eagerly so macros are available
    // even before initialize() is called (LSP didOpen may arrive first)
    this.macros.loadBuiltins();
    this.macros.loadSupplements(supplements as Record<string, any>);

    // Bind event handlers
    this.onDocumentChanged = (uri: string) => this.handleDocumentChange(uri);
    this.onDocumentOpened = (uri: string) => this.handleDocumentChange(uri);
    this.onDocumentClosed = (uri: string) => this.handleDocumentClose(uri);

    // Wire up the event cascade
    this.documents.on('documentChanged', this.onDocumentChanged);
    this.documents.on('documentOpened', this.onDocumentOpened);
    this.documents.on('documentClosed', this.onDocumentClosed);
  }

  /**
   * Initialize the workspace in CLI/batch mode.
   * Loads all file contents, builds indices, and emits 'modelReady'.
   */
  initialize(fileContents: Map<string, string>): void {

    // Load all documents (this triggers documentOpened for each, which
    // will rebuild passages, but we do a bulk rebuild below anyway)
    // Temporarily detach listeners to avoid per-document cascading
    this.documents.removeListener('documentOpened', this.onDocumentOpened);
    this.documents.removeListener('documentChanged', this.onDocumentChanged);

    for (const [uri, text] of fileContents) {
      this.documents.open(uri, text);
    }

    // Reattach listeners
    this.documents.on('documentOpened', this.onDocumentOpened);
    this.documents.on('documentChanged', this.onDocumentChanged);

    // Bulk rebuild
    this.rebuildAll();

    this.initialized = true;

    // The batch is already fully analyzed. Publish it before returning,
    // rather than leaving a stale initialization event among later requests.
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.emit('modelReady');
  }

  /**
   * Re-run cross-document analysis and schedule 'modelReady', e.g. after
   * the macro configuration changed without any document changing.
   */
  refresh(): void {
    // The project's Spindle may have been upgraded meanwhile
    if (this.workspaceRoot) this.installedVersion = readInstalledSpindleVersion(this.workspaceRoot);
    this.analysisPending = true;
    this.ensureCurrent();
    this.scheduleModelReady();
  }

  /** Update the compiler's passage roles and source order before rebuilding open documents. */
  setCompilerProject(project?: CompilerProject, aliases = project?.tagAliases): void {
    this._tagAliases = aliases;
    this.compilerProject = project;
    this.storySources = undefined;
    this.liveMedia = undefined;
    this.mediaDirty = true;
    this.mediaKey = undefined;
    this.mediaRefresh = undefined;
    this.importedSources = new Map([...(project?.htmlSources ?? [])].map(([path, passages]) => [pathToFileURL(path).href, passages]));
    this.compilerSources = project?.sources
      && new Map([...project.sources].map(([path, kind]) => [pathToFileURL(path).href, kind]));
    this.compilerOrder = new Map([...(project?.sourcePaths?.keys() ?? [])]
      .map((path, index) => [pathToFileURL(path).href, index]));
    if (this.initialized) {
      this.rebuildAll();
      this.scheduleModelReady();
    }
  }

  /**
   * Whether `{name}` opens a container that needs a `{/name}` closing tag:
   * a block macro, or a block widget (one whose body renders `{@children}`).
   * A same-name block macro retains its syntax when a widget owns the call.
   */
  isContainer(name: string): boolean {
    // An effective widget owns its name: it takes no body of a same-name macro
    const widget = this.widgets.getEffectiveWidget(name);
    if (widget) return widget.block;
    return this.macros.isBlock(name) || (this.widgets.getWidget(name)?.block ?? false);
  }

  /** Runtime macro metadata, after effective widgets have claimed their names. */
  getEffectiveMacro(name: string) {
    return this.widgets.getEffectiveWidget(name) ? undefined : this.macros.getMacro(name);
  }

  /**
   * Whether document `uri` declares any passage. A Twee document with no
   * `::` header holds no passage (the compiler ignores text outside one), so
   * there is no markup in it for any consumer to read.
   */
  hasPassages(uri: string): boolean {
    return this.passages.getPassagesInDocument(uri).length > 0;
  }

  /** Whether the document is indexed as a standalone JS/TS macro source. */
  isMacroSource(uri: string): boolean {
    const disk = this.diskUri(uri);
    const kind = this.compilerSources?.get(disk);
    if (kind) return kind === 'script';
    if (this.isCompilerHtmlSource(uri)) return false;
    const selected = this.sourcePaths?.get(uri);
    if (selected) return isMacroSource(selected);
    return !isTweeFile(disk) && (isMacroSource(disk) || isMacroSource(uri));
  }

  isCompilerStorySource(uri: string): boolean {
    return this.compilerSources?.get(this.diskUri(uri)) === 'story';
  }

  /** Whether the editor should treat this buffer as a Twee source. */
  isStoryDocument(uri: string, languageId?: string): boolean {
    if (this.isMacroSource(uri) || this.isCompilerHtmlSource(uri)) return false;
    if (this.isCompilerStorySource(uri)) return true;
    let source = uri;
    if (uri.startsWith('file:')) {
      try { source = fileURLToPath(uri); } catch { return false; }
    }
    return isTweeFile(source) || isTweeLanguage(languageId);
  }

  /** The authored inputs eligible to supply project metadata. */
  includesStoryData(uri: string): boolean {
    return !this.isDraft(uri) && (!this.compilerSources || this.isCompilerStorySource(uri));
  }

  isDraft(uri: string): boolean {
    // Imported markup has an empty URI and belongs to the compiler story.
    return this.isFileDraft?.(uri) === true
      || ((this.isolateDrafts || this.compilerSources !== undefined) && uri !== '' && !/^file:/i.test(uri));
  }

  /** The compiled story and each draft have their own scope. */
  sharesStoryScope(uri: string, other: string): boolean {
    return uri === other || (!this.isDraft(uri) && !this.isDraft(other));
  }

  /** Use the draft's own story and configured macros for document features. */
  withDocumentScope<T>(uri: string, read: (workspace: WorkspaceModel) => T): T {
    if (!this.isDraft(uri)) return read(this);
    const text = this.documents.getText(uri);
    if (text === undefined) return read(this);
    const draft = new WorkspaceModel({ tagAliases: this.tagAliases, diskUri: this.diskUri });
    try {
      this._macros.copyConfigurationTo(draft._macros);
      draft.initialize(new Map([[uri, text]]));
      return read(draft);
    } finally {
      draft.dispose();
    }
  }

  isCompilerHtmlSource(uri: string): boolean {
    const disk = this.diskUri(uri);
    return !!this.compilerProject?.sourcePaths && disk.startsWith('file:')
      && isCompilerHtmlSource(this.compilerProject, fileURLToPath(disk));
  }

  formattingPath(uri: string): string {
    const disk = this.diskUri(uri);
    if (!uri.startsWith('file:') || !disk.startsWith('file:')) return uri;
    return formattingSourcePath(fileURLToPath(disk), fileURLToPath(uri), this.compilerProject);
  }

  usesTwee2(uri: string): boolean {
    const disk = this.diskUri(uri);
    const path = disk.startsWith('file:') ? fileURLToPath(disk) : disk;
    const legacyUri = disk !== uri && uri.startsWith('file:') && usesTwee2(fileURLToPath(uri));
    if (this.isDraft(uri)) return usesTwee2(path) || legacyUri;
    const selected = this.compilerProject?.sourcePaths?.get(path) ?? this.sourcePaths?.get(uri);
    if (selected !== undefined) return usesTwee2(selected, this.compilerProject);
    return usesTwee2(path, this.compilerProject) || legacyUri;
  }

  isLegacyFormatSource(uri: string): boolean {
    const disk = this.diskUri(uri);
    const path = disk.startsWith('file:') ? fileURLToPath(disk) : disk;
    const selected = this.sourcePaths?.get(uri) ?? this.formattingPath(uri);
    return isLegacyFormattingPath(path, selected, this.isDraft(uri) ? undefined : this.compilerProject);
  }

  /** Share one allocation between diagnostics and requests for this revision. */
  refreshMediaDestinations(): Promise<void> | undefined {
    const project = this.compilerProject;
    if (!project?.media?.length || !this.mediaDirty) return this.mediaRefresh;
    this.mediaDirty = false;
    const contents = this.compilerStoryContents();
    const key = mediaStoryKey(project, contents);
    if (key === this.mediaKey) return this.mediaRefresh;
    this.mediaKey = key;
    const diskKey = mediaStoryKey(project, new Map());
    if (key === diskKey) {
      this.mediaRefresh = undefined;
      this.updateMediaDestinations(project.media);
      return;
    }
    const request = allocateMediaDestinations(project, contents).then(media => {
      if (request === this.mediaRefresh) this.updateMediaDestinations(media);
    }, error => {
      if (request === this.mediaRefresh) {
        this.updateMediaDestinations(project.media!);
        console.error('[spindle-lsp] Could not update generated media destinations:', error);
      }
    }).then(() => {
      if (request === this.mediaRefresh) this.mediaRefresh = undefined;
      return this.refreshMediaDestinations();
    });
    return this.mediaRefresh = request;
  }

  private updateMediaDestinations(media: NonNullable<CompilerProject['media']>): void {
    if (media === this.compilerMedia) return;
    this.liveMedia = media;
    this._markup.invalidate();
  }

  async movedMediaDestination(renamed: ReadonlyMap<string, string>): Promise<string | undefined> {
    const project = this.compilerProject;
    if (!project?.media?.length) return undefined;
    const current = this.compilerMedia;
    const after = await allocateMediaDestinations(project, this.compilerStoryContents(renamed));
    return current.find((passage, index) => passage.name !== after[index]?.name)?.name;
  }

  private compilerStoryContents(overrides?: ReadonlyMap<string, string>): Map<string, string> {
    const contents = new Map<string, string>();
    for (const uri of this.documents.getUris()) {
      if (!this.isCompilerStorySource(uri)) continue;
      const disk = this.diskUri(uri);
      contents.set(fileURLToPath(disk), overrides?.get(uri) ?? this.documents.getText(uri)!);
    }
    return contents;
  }

  /** Return imported metadata only when its source follows the live authored StoryData. */
  getEffectiveImportedStoryData(): string | undefined {
    return this.getEffectiveImportedPassage('StoryData')?.text;
  }

  getEffectiveImportedPassage(name: string): ImportedPassage | undefined {
    if (!this.importedSources.size) return undefined;
    const passage = this.effectiveStory().passages.get(name);
    return passage && !('uri' in passage) ? passage : undefined;
  }

  getEffectiveAuthoredPassage(name: string): Passage | undefined {
    const passage = this.effectiveStory().passages.get(name);
    return passage && 'uri' in passage ? passage : undefined;
  }

  hasPassageName(name: string): boolean {
    return this.passages.getPassages(name).some(passage => !this.isDraft(passage.uri)) || this.hasCompilerPassageName(name);
  }

  hasCompilerPassageName(name: string): boolean {
    return this.getEffectiveImportedPassage(name) !== undefined
      || (this.compilerProject?.compilerOwnedNames?.has(name) ?? false) || this.compilerMedia.some(passage => passage.name === name);
  }

  getEffectiveAuthoredPassages(): Passage[] {
    return [...this.effectiveStory().passages.values()].filter(passage => 'uri' in passage);
  }

  hasPassageDestination(name: string): boolean {
    const passage = this.effectiveStory().passages.get(name) ?? this.compilerMedia.find(passage => passage.name === name);
    return passage !== undefined && isRuntimePassage(passage);
  }

  getPassageDestinations() {
    const passages = this.effectiveStory().passages;
    return [...passages.values(), ...this.compilerMedia.filter(passage => !passages.has(passage.name))].filter(isRuntimePassage);
  }

  private effectiveStory() {
    if (this.storySources) return this.storySources;
    const uris = new Set([...this.documents.getUris().filter(uri => !this.isDraft(uri)), ...this.importedSources.keys()]);
    const inputs = [...uris].sort(this.compareSources).map(uri => {
      const script = this.isMacroSource(uri)
        && (!this.compilerSources || this.sourcePaths?.has(uri) || this.compilerSources.get(this.diskUri(uri)) === 'script');
      const imported = this.importedSources.get(uri);
      return {
        authored: this.passages.getPassagesInDocument(uri)
          .filter(passage => passage.name !== 'StoryData' || this.includesStoryData(uri)),
        scriptUri: script ? uri : undefined,
        imported: imported && { uri, passages: imported },
      };
    });
    const ordered = effectiveStorySources(inputs, this.compilerProject?.generatedHtmlCode, this.tagAliases);
    const passages = new Map(ordered.flatMap(source =>
      'scriptUri' in source || ('generated' in source && source.generated) ? [] : [[source.name, source] as const]));
    return this.storySources = { ordered, passages };
  }

  /**
   * The effective story format, or undefined if the project declares none.
   */
  get storyFormat(): string | undefined {
    this.ensureCurrent();
    return this.format.name;
  }

  /**
   * Whether Spindle semantics apply to this project. Projects without a
   * format declaration use Spindle by default.
   */
  isSpindleProject(): boolean {
    this.ensureCurrent();
    return this.format.isSpindle;
  }

  /** Check format eligibility from the draft's indexed headers before analyzing its markup. */
  isSpindleDocument(uri: string): boolean {
    if (!this.isDraft(uri)) return this.isSpindleProject();
    if (!this.documents.has(uri)) return false;
    const formats = storyDataFormats(this.passages.getPassagesInDocument(uri), source => this.documents.getText(source));
    return resolveStoryFormat(formats).isSpindle;
  }

  /** Republish when a disk source changes whether the format can be determined. */
  setFormatContextAvailable(available: boolean): void {
    if (this.formatContextAvailable === available) return;
    this.formatContextAvailable = available;
    this.updateStoryFormat();
    if (this.initialized) this.scheduleModelReady();
  }

  /** Clean up listeners and timers. */
  dispose(): void {
    this.documents.removeListener('documentChanged', this.onDocumentChanged);
    this.documents.removeListener('documentOpened', this.onDocumentOpened);
    this.documents.removeListener('documentClosed', this.onDocumentClosed);

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    this.removeAllListeners();
  }

  /** Index local headers immediately; defer expensive cross-document analysis. */
  private handleDocumentChange(uri: string): void {
    this.rebuildPassages(uri);
    this.analysisPending = true;
    this.updateStoryFormat();
    this.emit('documentChanged', uri);
    this.emit('passagesUpdated', uri);
    this.scheduleModelReady();
  }

  /** Remove local indices immediately and schedule cross-document analysis. */
  private handleDocumentClose(uri: string): void {
    this.storySources = undefined;
    this.mediaDirty ||= this.isCompilerStorySource(uri);
    this.passages.remove(uri);
    this._variables.removeDocument(uri);
    this.analysisPending = true;
    this.updateStoryFormat();
    this.emit('documentClosed', uri);
    this.emit('passagesUpdated', uri);
    this.scheduleModelReady();
  }

  /** Rebuild all indices from scratch. */
  private rebuildAll(): void {
    for (const uri of this.documents.getUris()) this.rebuildPassages(uri);
    this.analysisPending = true;
    this.ensureCurrent();
  }

  private rebuildPassages(uri: string): void {
    this.storySources = undefined;
    this.mediaDirty ||= this.isCompilerStorySource(uri);
    const text = this.documents.getText(uri);
    if (text !== undefined && !this.isMacroSource(uri) && !this.isCompilerHtmlSource(uri)) {
      this.passages.rebuild(uri, text, this.tagAliases, this.usesTwee2(uri));
    } else {
      this.passages.remove(uri);
    }
  }

  /** Finish pending cross-document work once, before a feature reads the indices. */
  ensureCurrent(): void {
    if (!this.analysisPending) return;
    // Internal reads during the cascade must not recursively start another one.
    this.analysisPending = false;
    this.refreshDiscoveredMacros();
    this.cascade();
    this.updateStoryFormat();
  }

  /**
   * Re-read the story format from the StoryData passages after the passage
   * index changed, emitting 'storyFormatChanged' if it differs. Listeners
   * that read the analysis indices finish pending analysis through getters.
   */
  private updateStoryFormat(): void {
    const format = this.formatContextAvailable ? this.resolveProjectFormat() : { name: undefined, isSpindle: false };
    if (format.name === this.format.name && format.isSpindle === this.format.isSpindle) return;
    this.format = format;
    this.emit('storyFormatChanged', format);
  }

  private resolveProjectFormat(): StoryFormat {
    const override = this.compilerProject?.format;
    if (override) return override.isTwine2 ? resolveStoryFormat([override.name]) : { name: override.name, isSpindle: false };
    const imported = this.getEffectiveImportedStoryData();
    if (imported !== undefined) return resolveStoryFormat([readStoryDataFormat(imported)]);
    const authored = this.getEffectiveAuthoredPassage('StoryData');
    if (!authored) return UNDECLARED_STORY_FORMAT;
    // The tolerant editor index keeps StoryData in a document whose header the
    // compiler rejects. Only compiler-accepted StoryData can decide the format
    // gate, so a malformed companion cannot silence compiler-syntax diagnostics.
    const formats = this.compilerStoryDataFormats();
    return resolveStoryFormat(formats.length > 0 ? [formats.at(-1)] : []);
  }

  /** StoryData formats from the public compiler, in source order, cached per document version. */
  private compilerStoryDataFormats(): Array<string | undefined> {
    const formats: Array<string | undefined> = [];
    for (const uri of [...this.documents.getUris()].sort(this.compareSources)) {
      if (!this.includesStoryData(uri) || this.isMacroSource(uri)) continue;
      const text = this.documents.getText(uri);
      if (text === undefined) continue;
      const twee2Compat = this.usesTwee2(uri);
      let cached = this.compilerStoryData.get(uri);
      if (!cached || cached.text !== text || cached.twee2Compat !== twee2Compat) {
        cached = {
          text, twee2Compat,
          formats: parseCompilerTwee(text, twee2Compat).passages
            .filter(passage => passage.name === 'StoryData')
            .map(passage => readStoryDataFormat(passage.text)),
        };
        this.compilerStoryData.set(uri, cached);
      }
      formats.push(...cached.formats);
    }
    return formats;
  }

  /**
   * Re-run static macro discovery over the workspace and replace the
   * registry's discovered tier (dropping definitions whose source is gone).
   *
   * Sources scanned for Story.defineMacro({...}) calls:
   *  - `{do}` blocks in StoryInit passages
   *  - passages tagged `script` (Story JavaScript)
   *  - JavaScript/TypeScript documents in the workspace
   */
  private refreshDiscoveredMacros(): void {
    const found: DiscoveredMacro[] = [];
    const init: StoryPassage[] = [];
    const scriptBodies = new Map<string, Map<Passage, string>>();

    // Use a stable source order within each runtime phase.
    for (const passage of this.effectiveStory().ordered) {
      if ('scriptUri' in passage) {
        for (const macro of discoverMacros(this.documents.getText(passage.scriptUri) ?? '')) found.push(macro);
        continue;
      }
      if (passage.tags?.includes('Twine.private')) continue;
      if (passage.tags?.includes('script')) {
        if ('uri' in passage) {
          // A replacement can live in another document while retaining this
          // source's slot. Index each document once, by passage identity.
          let bodies = scriptBodies.get(passage.uri);
          if (!bodies) {
            bodies = new Map(this.markup.get(passage.uri)?.passages.map(p => [p.passage, p.content]));
            scriptBodies.set(passage.uri, bodies);
          }
          for (const macro of discoverMacros(bodies.get(passage) ?? '')) found.push(macro);
        } else {
          for (const macro of discoverMacros(passage.text)) found.push(macro);
        }
      } else if (passage.name === 'StoryInit' && isRuntimePassage(passage)) init.push(passage);
    }

    // Story JavaScript and widget registration precede StoryInit. Read its
    // executable pieces only after dropping stale discoveries and installing
    // that phase's metadata, including the provenance of replaced macros.
    this.macros.setDiscoveredMacros(found);
    if (init.length === 0) return;
    this.rescanWidgets();
    for (const passage of init) {
      const markup = this.readPassage(passage);
      if (markup) {
        for (const macro of storyInitMacros(markup)) found.push(macro);
      }
    }
    this.macros.setDiscoveredMacros(found);
  }

  /**
   * Cascade: rescan variables and widgets based on current passages.
   * Called after any passage index update.
   *
   * The markup of every document is read again (the macros may have changed),
   * the widgets are defined from it, and then the variable usages and widget
   * invocations are read from the same markup, which pairs its tags with the
   * widgets just defined.
   */
  private cascade(): void {
    this.markup.invalidate();

    // The target version only decides whether to warn
    const override = this.compilerProject?.format;
    const imported = this.getEffectiveImportedStoryData();
    const authored = this.getEffectiveAuthoredPassage('StoryData');
    const version = override ? override.version : imported !== undefined ? readStoryDataFormatVersion(imported)
      : storyDataFormatVersion(authored ? [authored] : [], uri => this.documents.getText(uri));
    this._target = resolveSpindleTarget(this.installedVersion, version);

    // Declarations use the indexed passage body, including compact boundaries.
    this.variables.setDeclarations('$', this.getVariableDefaults('StoryVariables'));
    this.variables.setDeclarations('%', this.getVariableDefaults('StoryTransients'));

    // Rescan widgets: the markup pairs its tags with them once they are known
    this.rescanWidgets();

    // Rescan variable usages and widget invocations across all story documents
    // (empty documents are scanned too, dropping their previous usages)
    const effective = new Set(this.getEffectiveAuthoredPassages());
    const effectPassages = new Map<Passage, PassageMarkup>();
    this.widgets.clearInvocations();
    for (const doc of this.readDocuments()) {
      const passages = doc.passages.filter(p => effective.has(p.passage));
      for (const passage of passages) effectPassages.set(passage.passage, passage);
      this.variables.scanDocument(doc.uri, doc.text, { passages }, false);
      this.widgets.recordInvocations(doc.uri, passages);
    }
    for (const uri of this.documents.getUris()) {
      if (!this.isDraft(uri) && this.isMacroSource(uri)) this.variables.scanDocument(uri, this.documents.getText(uri)!, { passages: [] }, true);
    }
    const storyMarkup = this.getEffectiveStoryMarkup(effectPassages);
    this.widgets.recordImportedInvocations(storyMarkup.filter(passage => !passage.doc.uri));
    this.variables.setStoryPassages(storyMarkup);
  }

  *effectiveImportedMarkup() {
    for (const passage of this.effectiveStory().ordered) {
      if ('sourceUri' in passage) yield { passage, markup: this.markup.readImported(passage) };
    }
  }

  /** Include imported bodies in compiler order, with coordinates only for authored passages. */
  getEffectiveStoryMarkup(authored: ReadonlyMap<Passage, PassageMarkup>): PassageMarkup[] {
    return this.effectiveStory().ordered.flatMap(passage => {
      if ('scriptUri' in passage) return [];
      return ('uri' in passage ? authored.get(passage) : this.markup.readImported(passage)) ?? [];
    });
  }

  /** The editable runtime declaration for this scope. */
  getVariableDeclarationPassage(name: string): Passage | undefined {
    if (name !== 'StoryVariables' && name !== 'StoryTransients') return undefined;
    const passage = this.getEffectiveAuthoredPassage(name);
    return passage && isRuntimePassage(passage) ? passage : undefined;
  }

  getVariableDefaults(name: 'StoryVariables' | 'StoryTransients'): PassageMarkup | undefined {
    const passage = this.effectiveStory().passages.get(name);
    return passage && isRuntimePassage(passage) ? this.readPassage(passage) : undefined;
  }

  private readPassage(passage: StoryPassage): PassageMarkup | undefined {
    return 'uri' in passage ? this.markup.get(passage.uri)?.passages.find(p => p.passage === passage)
      : this.markup.readImported(passage);
  }

  /** The story documents' markup; JavaScript/TypeScript sources hold no passages. */
  private readDocuments() {
    return this.documents.getUris().flatMap(uri => {
      const markup = this.isDraft(uri) || this.isMacroSource(uri) ? undefined : this.markup.get(uri);
      return markup ? [markup] : [];
    });
  }

  /** Refresh widget registration before executable analysis reads its metadata. */
  private rescanWidgets(): void {
    const markups = new Map<Passage, PassageMarkup>();
    for (const doc of this.readDocuments()) for (const passage of doc.passages) markups.set(passage.passage, passage);
    const effective = this.getEffectiveStoryMarkup(markups);
    const selected = new Set(effective);
    this.widgets.scan(
      effective,
      this.macros.toolingMacros(),
      [...markups.values()].filter(markup => !selected.has(markup)),
    );

    // Discard the discovery context (which can contain definitions from the
    // previous scan) before any usage/code/pairing analysis is cached.
    this.markup.invalidate();
  }

  /** All runtime metadata, with effective widgets taking precedence over macros. */
  private toolingMacros() {
    const macros = this.macros.toolingMacros().filter(macro => !this.widgets.getEffectiveWidget(macro.name));
    return [...macros, ...this.widgets.getAllWidgets()
      .map(widget => ({ name: widget.name, block: widget.block, subMacros: [], widget: widget.tooling }))];
  }

  /** Coalesce analysis and diagnostics across a burst of document changes. */
  private scheduleModelReady(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.ensureCurrent();
      this.emit('modelReady');
    }, this.DEBOUNCE_MS);
  }
}
