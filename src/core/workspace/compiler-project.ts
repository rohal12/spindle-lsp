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
  htmlSources?: ReadonlyMap<string, FileCacheEntry['passages']>;
  generatedHtmlCode?: ReadonlyMap<Passage, string>;
  formatError?: Error;
  media?: readonly { name: string; tags: string[] }[];
  compilerOwnedNames?: ReadonlySet<string>;
  inputs: readonly string[];
  formatDirs?: readonly string[];
  tagAliases?: TagAliases;
  startPassage?: string;
  twee2Compat?: boolean;
  trim?: boolean;
  format?: { name: string; isTwine2: boolean; version?: string };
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
    const html = /\.html?$/i;
    // When the same spelling is reached twice, the compiler's result keeps
    // the loaded file but its incremental cache may discard the parsed entry.
    // Replay just the missing imports using the compiler's selected paths.
    const missingImports = files.map(file => file.path).filter(path => html.test(path) && !cache.has(path));
    const recovered = new Map<string, FileCacheEntry>();
    const recovery = missingImports.length > 0
      ? await compileIncremental({ ...options, sources: missingImports, exclude: undefined }, recovered) : undefined;
    const sources = new Map<string, 'story' | 'script'>();
    const sourcePaths = new Map<string, string>();
    const htmlSources = new Map<string, FileCacheEntry['passages']>();
    const htmlCache = new Map<string, FileCacheEntry>();
    const recordFormatError = (path: string, message: string) => {
      project.formatError ??= new Error(`Cannot determine the story format: ${resolve(path)}: ${message}`);
    };
    for (const { path, identity } of files) {
      sourcePaths.set(identity, resolve(path));
      if (isTweeFile(path)) sources.set(identity, 'story');
      else if (isCompilerScript(path)) sources.set(identity, 'script');
      if (!html.test(path)) continue;
      const entry = cache.get(path) ?? recovered.get(path);
      if (!entry) recordFormatError(path, 'The selected import could not be loaded.');
      const error = entry?.diagnostics.find(diagnostic => diagnostic.level === 'error');
      if (error) recordFormatError(path, error.message);
      if (entry?.passages.length) {
        htmlSources.set(identity, entry.passages);
        htmlCache.set(path, entry);
      }
    }
    // The compiler allocates names for media, including collisions with
    // authored passages. Retain the destinations without retaining payloads.
    project.media = mediaDestinations(story.passages);
    project.compilerOwnedNames = new Set(story.passages.filter(passage => !passage.source).map(passage => passage.name));
    for (const { level, file, line, message } of [...result.diagnostics, ...(recovery?.diagnostics ?? [])]) {
      if (level !== 'error' || !file || line !== undefined) continue;
      const identity = sourceIdentity(file);
      if (identity === output) continue;
      if (html.test(file)) {
        recordFormatError(file, message);
        sourcePaths.set(identity, resolve(file));
      }
      // An unreadable Twee source can also contain effective StoryData.
      if (isTweeFile(file) && !sources.has(identity)) {
        sources.set(identity, 'story');
        sourcePaths.set(identity, resolve(file));
      }
    }
    project.sources = sources;
    project.sourcePaths = sourcePaths;
    project.htmlSources = htmlSources;
    project.generatedHtmlCode = await discoverGeneratedHtmlCode(options, htmlCache);
  }

  if (config.formatId) {
    const { format, dirs } = await probeFormat(root, file);
    project.format = format ?? { name: config.formatId, isTwine2: false };
    project.formatDirs = format ? [...dirs, dirname(format.filename)] : dirs;
  }
  return project;
}

function mediaDestinations(passages: readonly ReadonlyPassage[]) {
  return passages.filter(passage => !passage.source && passage.tags.some(tag => /^Twine\.(image|audio|video|vtt)$/.test(tag)))
    .map(({ name, tags }) => ({ name, tags: [...tags] }));
}

/** Replay the current sources and proposed edits with the compiler's name allocator. */
export async function movedMediaDestination(
  project: CompilerProject, before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>,
): Promise<string | undefined> {
  const { compileIncremental } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const cache = new Map<string, FileCacheEntry>();
  const compile = (overrides: ReadonlyMap<string, string>) => compileIncremental({
    outputMode: 'twee3', twee2Compat: project.twee2Compat, trim: project.trim, tagAliases: project.tagAliases,
    sources: [...(project.sourcePaths ?? [])].map(([identity, filename]) => {
      const content = overrides.get(identity) ?? before.get(identity);
      return content === undefined ? filename : { filename, content };
    }),
  }, cache, new Set());
  const current = mediaDestinations((await compile(before)).story.passages);
  const renamed = mediaDestinations((await compile(after)).story.passages);
  return current.find((passage, index) => passage.name !== renamed[index]?.name)?.name;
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
