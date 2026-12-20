import { lstatSync, realpathSync } from 'node:fs';
import { createRequire as createCompilerRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { TweeTsConfig } from '@rohal12/twee-ts';
import { isRegularFile } from './regular-files.js';

const requireCompiler = createCompilerRequire(import.meta.url);

export const COMPILER_CONFIG_FILENAME = 'twee-ts.config.json';
export const TWEE_SOURCE_GLOB = '**/*.{[tT][wW],[tT][wW][eE][eE]}';
export const COMPILER_SCRIPT_GLOB = '**/*.[jJ][sS]';
export type TagAliases = NonNullable<TweeTsConfig['tagAliases']>;
export type CompilerSources = ReadonlyMap<string, 'story' | 'script'>;

export interface CompilerProject {
  root: string;
  sources?: CompilerSources;
  inputs: readonly string[];
  formatDirs?: readonly string[];
  tagAliases?: TagAliases;
  startPassage?: string;
  format?: { name: string; isTwine2: boolean; version?: string };
}

/** Whether a path names a Twee story source. */
export function isTweeFile(path: string): boolean {
  return /\.tw(?:ee)?$/i.test(path);
}

export function isCompilerScript(path: string): boolean {
  return /\.js$/i.test(path);
}

export async function readCompilerProject(root: string): Promise<CompilerProject | undefined> {
  const file = join(root, COMPILER_CONFIG_FILENAME);
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  if (!isRegularFile(file)) throw new Error(`Expected a regular file: ${file}`);
  const { compile, getFormatSearchDirs, loadConfigFile, TweeTsError } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const config = loadConfigFile(file);
  let sources: Map<string, 'story' | 'script'> | undefined;
  if (config.sources) {
    const { stats, diagnostics } = await compile({ sources: config.sources, exclude: config.exclude, outputMode: 'twee3' });
    const output = config.output && config.output !== '-' ? sourceIdentity(config.output) : undefined;
    sources = new Map();
    for (const path of stats.files) {
      if (!isTweeFile(path) && !isCompilerScript(path)) continue;
      const identity = sourceIdentity(path);
      if (identity !== output) sources.set(identity, isTweeFile(path) ? 'story' : 'script');
    }
    // An unreadable story can contain effective StoryData. File diagnostics
    // also name sources that failed before the compiler could list them.
    for (const { level, file, line } of diagnostics) {
      if (level !== 'error' || !file || line !== undefined || !isTweeFile(file)) continue;
      const identity = sourceIdentity(file);
      if (identity !== output && !sources.has(identity)) sources.set(identity, 'story');
    }
  }

  let format: CompilerProject['format'];
  let formatDirs: string[] | undefined;
  if (config.formatId) {
    formatDirs = getFormatSearchDirs(config.formatPaths, config.useTweegoPath);
    // Ask the compiler to resolve the ID (including pinned folder names).
    // Use a small in-memory story and let the compiler consult local/cache
    // candidates without downloading formats while editing or checking files.
    try {
      const result = await compile({
        sources: [{ filename: 'format-probe.tw', content: ':: StoryTitle\nFormat probe\n\n:: Start\n' }],
        formatId: config.formatId,
        formatPaths: config.formatPaths,
        formatUrls: config.formatUrls,
        formatIndices: config.formatIndices,
        useTweegoPath: config.useTweegoPath,
        useDefaultFormatIndices: config.useDefaultFormatIndices,
        noRemote: true,
      });
      format = result.format;
      if (result.format) formatDirs.push(dirname(result.format.filename));
    } catch (error) {
      if (!(error instanceof TweeTsError) || error.code !== 'BUILD_FAILED') throw error;
    }
    format ??= { name: config.formatId, isTwine2: false };
  }
  return { root, sources, inputs: config.sources ?? [], formatDirs, tagAliases: config.tagAliases, startPassage: config.startPassage || undefined, format };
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
