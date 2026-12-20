import { lstatSync, realpathSync } from 'node:fs';
import { createRequire as createCompilerRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { TweeTsConfig } from '@rohal12/twee-ts';
import { isRegularFile } from './regular-files.js';

const requireCompiler = createCompilerRequire(import.meta.url);

export const COMPILER_CONFIG_FILENAME = 'twee-ts.config.json';
export type TagAliases = NonNullable<TweeTsConfig['tagAliases']>;

/** Whether a path names a Twee story source. */
export function isTweeFile(path: string): boolean {
  return path.endsWith('.tw') || path.endsWith('.twee');
}

export function readCompilerConfig(root: string): TweeTsConfig | null {
  const file = join(root, COMPILER_CONFIG_FILENAME);
  if (!lstatSync(file, { throwIfNoEntry: false })) return null;
  if (!isRegularFile(file)) throw new Error(`Expected a regular file: ${file}`);
  const { loadConfigFile } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  return loadConfigFile(file);
}

/** Use the compiler's input list, with an output mode that needs no story format. */
export async function compilerSourcePaths(config: TweeTsConfig | null): Promise<Set<string> | undefined> {
  if (!config?.sources) return undefined;
  const { compile } = requireCompiler('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const { stats } = await compile({ sources: config.sources, exclude: config.exclude, outputMode: 'twee3' });
  const output = config.output && config.output !== '-' ? sourceIdentity(config.output) : undefined;
  return new Set(stats.files.filter(isTweeFile).map(sourceIdentity).filter(file => file !== output));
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
