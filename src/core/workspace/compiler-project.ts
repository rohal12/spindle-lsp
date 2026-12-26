import { lstatSync, realpathSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createRequire as createCompilerRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CompileOptions, FileCacheEntry, Passage, ReadonlyPassage, TweeTsConfig } from '@rohal12/twee-ts';
import { isRegularFile } from './regular-files.js';

const requireCompiler = createCompilerRequire(import.meta.url);

export const COMPILER_CONFIG_FILENAME = 'twee-ts.config.json';
export const TWEE_SOURCE_GLOB = '**/*.{[tT][wW],[tT][wW][eE][eE],[tT][wW]2,[tT][wW][eE][eE]2}';
export const COMPILER_SCRIPT_GLOB = '**/*.[jJ][sS]';
export type TagAliases = NonNullable<TweeTsConfig['tagAliases']>;
export type CompilerSources = ReadonlyMap<string, 'story' | 'script'>;

export interface CompilerProject {
  root: string;
  sources?: CompilerSources;
  sourcePaths?: ReadonlyMap<string, string>;
  sourceIdentities?: ReadonlyMap<string, string>;
  htmlSources?: ReadonlyMap<string, FileCacheEntry['passages']>;
  generatedHtmlCode?: ReadonlyMap<Passage, string>;
  formatErrors?: ReadonlyMap<string, Error>;
  media?: readonly { name: string; tags: string[] }[];
  mediaStoryNames?: ReadonlyMap<string, readonly string[]>;
  compilerOwnedNames?: ReadonlySet<string>;
  inputs: readonly string[];
  formatDirs?: readonly string[];
  unresolvedFormat?: string;
  tagAliases?: TagAliases;
  startPassage?: string;
  twee2Compat?: boolean;
  trim?: boolean;
  format?: { name: string; isTwine2: boolean; version?: string };
}

export function compilerFormatError(project: CompilerProject | undefined): Error | undefined {
  if (project?.unresolvedFormat) {
    return new Error(`Cannot determine the story format: compiler format override "${project.unresolvedFormat}" could not be resolved locally.`);
  }
  return project?.formatErrors?.values().next().value;
}

/** Whether a path names a Twee story source. */
export function isTweeFile(path: string): boolean {
  return /\.tw(?:ee)?2?$/i.test(path);
}

export function usesTwee2(path: string, project?: CompilerProject): boolean {
  return project?.twee2Compat === true || /\.tw(?:ee)?2$/i.test(path);
}

export function isCompilerScript(path: string): boolean {
  return /\.js$/i.test(path);
}

export function isCompilerHtml(path: string): boolean {
  return /\.html?$/i.test(path);
}

export function isCompilerHtmlSource(project: CompilerProject | undefined, file: string): boolean {
  const path = project?.sourcePaths?.get(file);
  return path !== undefined && isCompilerHtml(path);
}

export function formattingSourcePath(file: string, selected: string, project?: CompilerProject): string {
  return isTweeFile(selected) ? selected : project?.sourcePaths?.get(file) ?? selected;
}

export async function readCompilerProject(root: string): Promise<CompilerProject | undefined> {
  const file = join(root, COMPILER_CONFIG_FILENAME);
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  if (!isRegularFile(file)) throw new Error(`Expected a regular file: ${file}`);
  const { compileIncremental, loadConfigFile } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const config = loadConfigFile(file);
  const project: CompilerProject = {
    root, inputs: config.sources ?? [], tagAliases: config.tagAliases,
    startPassage: config.startPassage || undefined, twee2Compat: config.twee2Compat, trim: config.trim,
  };
  if (config.sources) {
    const cache = new Map<string, FileCacheEntry>();
    const options = {
      sources: config.sources, exclude: config.exclude, outputMode: 'twee3',
      twee2Compat: config.twee2Compat, trim: config.trim, tagAliases: config.tagAliases,
    } as const;
    const result = await compileIncremental(options, cache);
    const output = config.output && config.output !== '-' ? sourceIdentity(config.output) : undefined;
    const files = result.stats.files.map(path => ({ path, identity: sourceIdentity(path) }))
      .filter(file => file.identity !== output);
    // Let the compiler reallocate generated names after removing its output.
    // Reuse parsed inputs so no source or media payload has to be read again.
    const story = files.length === result.stats.files.length ? result.story
      : (await compileIncremental({ ...options, sources: files.map(file => file.path) }, cache)).story;
    // When the same spelling is reached twice, the compiler's result keeps
    // the loaded file but its incremental cache may discard the parsed entry.
    const media = mediaDestinations(story.passages);
    project.media = media;
    const missingInputs = files.map(file => file.path).filter(path => !cache.has(path)
      && (isCompilerHtml(path) || (media.length > 0 && isTweeFile(path))));
    const recovered = new Map<string, FileCacheEntry>();
    const recovery = missingInputs.length > 0
      ? await compileIncremental({ ...options, sources: missingInputs, exclude: undefined }, recovered) : undefined;
    const sources = new Map<string, 'story' | 'script'>();
    const sourcePaths = new Map<string, string>();
    const sourceIdentities = new Map<string, string>();
    const htmlSources = new Map<string, FileCacheEntry['passages']>();
    const htmlCache = new Map<string, FileCacheEntry>();
    const mediaStoryNames = new Map<string, readonly string[]>();
    const formatErrors = new Map<string, Error>();
    const recordFormatError = (path: string, message: string) => {
      const absolute = resolve(path);
      if (!formatErrors.has(absolute)) {
        formatErrors.set(absolute, new Error(`Cannot determine the story format: ${absolute}: ${message}`));
      }
    };
    for (const { path, identity } of files) {
      const selected = resolve(path);
      sourcePaths.set(identity, selected);
      // Retain every selected spelling, including aliases that share a target.
      sourceIdentities.set(selected, identity);
      if (isTweeFile(path)) sources.set(identity, 'story');
      else if (isCompilerScript(path)) sources.set(identity, 'script');
      const entry = cache.get(path) ?? recovered.get(path);
      if (media.length && isTweeFile(path)) mediaStoryNames.set(identity, entry?.passages.map(passage => passage.name) ?? []);
      if (!isCompilerHtml(path)) continue;
      if (!entry) recordFormatError(path, 'The selected import could not be loaded.');
      const error = entry?.diagnostics.find(diagnostic => diagnostic.level === 'error');
      if (error) recordFormatError(path, error.message);
      if (entry?.passages.length) {
        htmlSources.set(identity, entry.passages);
        htmlCache.set(path, entry);
      }
    }
    project.mediaStoryNames = mediaStoryNames;
    const mediaNames = new Set(media.map(passage => passage.name));
    project.compilerOwnedNames = new Set(story.passages
      .filter(passage => !passage.source && !mediaNames.has(passage.name)).map(passage => passage.name));
    const namedInputs = new Set(config.sources.map(sourceIdentity));
    for (const { level, file, line, message } of [...result.diagnostics, ...(recovery?.diagnostics ?? [])]) {
      if (!file || line !== undefined) continue;
      const identity = sourceIdentity(file);
      if (identity === output) continue;
      // An unavailable named input may be a directory containing StoryData.
      const html = isCompilerHtml(file);
      const twee = isTweeFile(file);
      if (namedInputs.has(identity) && !sourcePaths.has(identity)
        && ((level === 'warning' && (html || twee)) || (!isCompilerScript(file) && !isRegularFile(file)))) {
        recordFormatError(file, message);
      }
      if (level !== 'error') continue;
      if (html) {
        recordFormatError(file, message);
        sourcePaths.set(identity, resolve(file));
      }
      // An unreadable Twee source can also contain effective StoryData.
      if (twee && !sources.has(identity)) {
        sources.set(identity, 'story');
        sourcePaths.set(identity, resolve(file));
        if (media.length) mediaStoryNames.set(identity, []);
      }
    }
    project.sources = sources;
    project.sourcePaths = sourcePaths;
    project.sourceIdentities = sourceIdentities;
    project.htmlSources = htmlSources;
    project.formatErrors = formatErrors;
    project.generatedHtmlCode = await discoverGeneratedHtmlCode(options, htmlCache);
  }

  if (config.formatId) {
    const { format, dirs } = await probeFormat(root, file);
    project.format = format;
    if (!format) project.unresolvedFormat = config.formatId;
    project.formatDirs = format ? [...dirs, dirname(format.filename)] : dirs;
  }
  return project;
}

function mediaDestinations(passages: readonly ReadonlyPassage[]) {
  return passages.filter(passage => !passage.source && passage.tags.some(tag => /^Twine\.(image|audio|video|vtt)$/.test(tag)))
    .map(({ name, tags }) => ({ name, tags: [...tags] }));
}

/** Only changes to the ordered names can affect the allocator. */
export function mediaStoryKey(project: CompilerProject, contents: ReadonlyMap<string, string>): string {
  const { parseTwee } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  return JSON.stringify([...project.mediaStoryNames ?? []].map(([path, names]) => {
    const content = contents.get(path);
    if (content === undefined) return names;
    const filename = project.sourcePaths!.get(path)!;
    return parseTwee(content, { filename, twee2Compat: usesTwee2(filename, project), trim: project.trim })
      .passages.map(passage => passage.name);
  }));
}

/** Ask the compiler to allocate names with the current Twee buffers. */
export async function allocateMediaDestinations(project: CompilerProject, contents: ReadonlyMap<string, string>) {
  const { compileIncremental } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const { story } = await compileIncremental({
    outputMode: 'twee3', twee2Compat: project.twee2Compat, trim: project.trim, tagAliases: project.tagAliases,
    sources: [...(project.sourcePaths ?? [])].map(([identity, filename]) => {
      const content = contents.get(identity);
      return content === undefined ? filename : { filename, content };
    }),
  }, new Map());
  return mediaDestinations(story.passages);
}

/** Ask the compiler which HTML code inputs have generated names. The cache
 * keeps that identity, while StoryBuilder's public passage copies omit it. */
async function discoverGeneratedHtmlCode(options: CompileOptions, html: ReadonlyMap<string, FileCacheEntry>) {
  const { compileIncremental } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const inputs = [...html.values()].flatMap(entry => entry.passages)
    .filter(passage => passage.tags.some(tag => tag === 'script' || tag === 'stylesheet'));
  const names = new Set(inputs.map(passage => passage.name));
  const markers = new Map<string, Passage>();
  const reservations = new Map<Passage, Passage[]>();
  for (const passage of inputs) {
    let name = `\0${markers.size}`;
    while (names.has(name)) name += '\0';
    markers.set(name, passage);
    // An ordinary declaration is replaced in place. The compiler moves a
    // generated passage out of the way and keeps it following its marker.
    reservations.set(passage, [{ name, tags: [], text: '' }, passage, { name: passage.name, tags: [], text: '' }]);
  }
  if (!markers.size) return new Map<Passage, string>();
  const projection = new Map([...html].map(([path, entry]) => [path, {
    ...entry, passages: entry.passages.flatMap(passage => reservations.get(passage) ?? []), diagnostics: [],
  }]));
  const { story } = await compileIncremental({ ...options, sources: [...projection.keys()] }, projection, new Set());
  const generated = new Map<Passage, string>();
  let current: Passage | undefined;
  for (const passage of story.passages) {
    const marker = markers.get(passage.name);
    if (marker) current = marker;
    else if (current && !names.has(passage.name)) generated.set(current, passage.name);
  }
  return generated;
}

/** Run the compiler's CWD-dependent format search at the project's root. */
async function probeFormat(root: string, file: string): Promise<{ format?: CompilerProject['format'] & { filename: string }; dirs: string[] }> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=commonjs', '-e', `
    const { resolve } = require('node:path');
    const { compile, getFormatSearchDirs, loadConfigFile, TweeTsError } = require(process.argv[1]);
    const config = loadConfigFile(process.argv[2]);
    const dirs = getFormatSearchDirs(config.formatPaths, config.useTweegoPath).map(path => resolve(path));
    compile({
      sources: [{ filename: 'format-probe.tw', content: ':: StoryTitle\\nFormat probe\\n\\n:: Start\\n' }],
      formatId: config.formatId, formatPaths: config.formatPaths, formatUrls: config.formatUrls,
      formatIndices: config.formatIndices, useTweegoPath: config.useTweegoPath,
      useDefaultFormatIndices: config.useDefaultFormatIndices, noRemote: true,
    }).then(({ format }) => {
      const { name, version, isTwine2, filename } = format;
      console.log(JSON.stringify({ dirs, format: { name, version, isTwine2, filename: resolve(filename) } }));
    }, error => {
      if (!(error instanceof TweeTsError) || error.code !== 'BUILD_FAILED') throw error;
      console.log(JSON.stringify({ dirs }));
    });
  `, requireCompiler.resolve('@rohal12/twee-ts'), file], { cwd: root });
  return JSON.parse(stdout);
}

function sourceIdentity(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    return resolve(file);
  }
}

/** Resolve roles without changing any text or offsets from the authored header. */
export function resolvePassageTags(tags: string[], aliases?: TagAliases): string[] {
  if (!aliases || tags.length === 0) return tags;
  const { applyTagAliases } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  return applyTagAliases([{ name: '', tags, text: '' }], aliases)[0].tags;
}

export function isEmptyStorySettings(text: string): boolean {
  const { StoryBuilder } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const builder = new StoryBuilder();
  builder.add({ name: 'StorySettings', tags: [], text }, []);
  return builder.build().twine1.settings.size === 0;
}
