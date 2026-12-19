import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { hasMagic, unescape } from 'glob';
import { canDiscoverProjectPath, findProjectFiles, isExcludedProjectFile, isMacroSource, isTweeFile } from './macro-sources.js';
import { compareSourcePaths } from './source-order.js';
import { readRegularFile } from './regular-files.js';

/**
 * Existing files are literal, even when their names contain glob syntax or
 * lie in excluded directories. Directory and glob discovery use the same
 * project exclusions as the LSP scan, and never traverse symbolic links.
 */
export async function resolveFiles(pattern: string, cwd: string, tweeOnly = false): Promise<string[]> {
  let input = pattern;
  let directory = cwd;
  const literal = resolve(cwd, pattern);
  try {
    const stat = statSync(literal);
    if (stat.isFile()) {
      if (tweeOnly && (!isTweeFile(literal) || !isTweeFile(realpathSync.native(literal)))) {
        throw new Error(`Expected a .tw or .twee file: ${literal}`);
      }
      return [literal];
    }
    if (stat.isDirectory()) {
      // Changing the scan root must not hide excluded ancestor segments.
      if (isExcludedProjectFile(literal, cwd) || !canDiscoverProjectPath(literal, cwd)) return [];
      directory = literal;
      input = '**/*.{tw,twee}';
    } else throw new Error(`Expected a regular file or directory: ${literal}`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    if (unescape(pattern, { windowsPathsNoEscape: sep === '\\' }) === pattern
      && !hasMagic(pattern, { magicalBraces: true })) {
      throw new Error(`File or directory not found: ${literal}`);
    }
  }
  const files = await findProjectFiles(directory, input);
  return [...new Set(files.filter(file => isTweeFile(file) || (!tweeOnly && isMacroSource(file))))];
}

/** Read in compiler source order before analysis or writes; failures retain their path. */
export function readFileContents(files: readonly string[]): Map<string, string> {
  return new Map([...files].sort(compareSourcePaths).map(file => [file, readRegularFile(file)]));
}

/** Resolve overlapping CLI arguments once, using the same policy as MCP. */
export async function resolveInputs(patterns: readonly string[], cwd: string, tweeOnly = false): Promise<string[]> {
  const files = await Promise.all(patterns.map(pattern => resolveFiles(pattern, cwd, tweeOnly)));
  return [...new Set(files.flat())];
}

/** Key batch analysis and writes by the real file while retaining its selected path for reports. */
export async function resolveInputTargets(
  patterns: readonly string[], cwd: string, tweeOnly = false,
): Promise<Map<string, string>> {
  const targets = new Map<string, string>();
  for (const path of await resolveInputs(patterns, cwd, tweeOnly)) {
    const target = realpathSync.native(path);
    if (tweeOnly && !isTweeFile(target)) throw new Error(`Expected a .tw or .twee file: ${path}`);
    if (!targets.has(target)) targets.set(target, path);
  }
  return targets;
}

/** Path relative to `cwd` for files inside it; preserve absolute paths outside it. */
export function relativeTo(cwd: string, filePath: string): string {
  const rel = relative(cwd, filePath);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? filePath : rel;
}
