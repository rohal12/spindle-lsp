import { lstatSync, realpathSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createRequire as createCompilerRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FileCacheEntry, TweeTsConfig } from '@rohal12/twee-ts';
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
  importedStoryData?: { path: string; text: string };
  media?: readonly { name: string; tags: string[] }[];
  inputs: readonly string[];
  formatDirs?: readonly string[];
  tagAliases?: TagAliases;
  startPassage?: string;
  twee2Compat?: boolean;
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
  const { compileIncremental, loadConfigFile, StoryBuilder } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const config = loadConfigFile(file);
  const project: CompilerProject = {
    root, inputs: config.sources ?? [], tagAliases: config.tagAliases,
    startPassage: config.startPassage || undefined, twee2Compat: config.twee2Compat,
  };
  if (config.sources) {
    const cache = new Map<string, FileCacheEntry>();
    const { stats, diagnostics, story } = await compileIncremental({
      sources: config.sources, exclude: config.exclude, outputMode: 'twee3',
      twee2Compat: config.twee2Compat, trim: config.trim, tagAliases: config.tagAliases,
    }, cache);
    const output = config.output && config.output !== '-' ? sourceIdentity(config.output) : undefined;
    const sources = new Map<string, 'story' | 'script'>();
    const sourcePaths = new Map<string, string>();
    const builder = output && stats.files.some(path => sourceIdentity(path) === output)
      ? new StoryBuilder() : undefined;
    const html = /\.html?$/i;
    for (const path of stats.files) {
      const identity = sourceIdentity(path);
      if (identity === output) continue;
      sourcePaths.set(identity, resolve(path));
      if (isTweeFile(path)) sources.set(identity, 'story');
      else if (isCompilerScript(path)) sources.set(identity, 'script');
      for (const passage of cache.get(path)?.passages ?? []) {
        if (html.test(path) && passage.name === 'StoryData') {
          project.importedStoryData = { path: identity, text: passage.text };
        }
        builder?.add(passage, []);
      }
    }
    // The compiler allocates names for media, including collisions with
    // authored passages. Retain the destinations without retaining payloads.
    project.media = (builder?.passages ?? story.passages).flatMap(passage => {
      if (passage.source || !passage.tags.some(tag => /^Twine\.(image|audio|video|vtt)$/.test(tag))) return [];
      return [{ name: passage.name, tags: resolvePassageTags([...passage.tags], config.tagAliases) }];
    });
    for (const { level, file, line, message } of diagnostics) {
      if (level !== 'error' || !file || line !== undefined) continue;
      const identity = sourceIdentity(file);
      if (identity === output) continue;
      if (html.test(file)) throw new Error(`Cannot determine the story format: ${resolve(file)}: ${message}`);
      // An unreadable Twee source can also contain effective StoryData.
      if (isTweeFile(file) && !sources.has(identity)) {
        sources.set(identity, 'story');
        sourcePaths.set(identity, resolve(file));
      }
    }
    project.sources = sources;
    project.sourcePaths = sourcePaths;
  }

  if (config.formatId) {
    const { format, dirs } = await probeFormat(root, file);
    project.format = format ?? { name: config.formatId, isTwine2: false };
    project.formatDirs = format ? [...dirs, dirname(format.filename)] : dirs;
  }
  return project;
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
