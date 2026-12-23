import { existsSync, lstatSync, readdir } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { glob } from 'glob';
import type { Path } from 'glob';

import { findConfigFile } from './config-loader.js';
import { compareSourcePaths } from './source-order.js';
import { isRegularFile, readRegularFile } from './regular-files.js';
import { readFormatContextSource } from './format-context-source.js';
import { COMPILER_CONFIG_FILENAME, isTweeFile, TWEE_SOURCE_GLOB, usesTwee2, type CompilerProject, type CompilerSources } from './compiler-project.js';

export { isTweeFile };

export function isTweeLanguage(languageId: string | undefined): boolean {
  return languageId === 'twee' || languageId === 'twee3';
}

/**
 * JavaScript/TypeScript files scanned for `Story.defineMacro({...})` calls.
 */
const MACRO_SOURCE_PATTERN = /\.[cm]?[jt]s$/i;

/** Glob matching {@link MACRO_SOURCE_PATTERN}. */
export const MACRO_SOURCE_GLOB = '**/*.{[jJtT][sS],[cCmM][jJtT][sS]}';

/**
 * Directories excluded from automatic project source discovery:
 * dependencies and build output (bundles would duplicate the project's own
 * definitions). Hidden entries (`.git`, `.storybook`, `.eslintrc.js`, ...)
 * are excluded as well.
 */
const EXCLUDED_DIRS = ['node_modules', 'dist', 'build'];

/** Whether a path segment names a hidden or excluded entry. */
function isExcludedSegment(segment: string): boolean {
  return EXCLUDED_DIRS.includes(segment)
    || (segment.startsWith('.') && segment !== '.' && segment !== '..');
}

/** Whether a URI or path names a JS/TS macro source file. */
export function isMacroSource(uriOrPath: string): boolean {
  if (/^file:/i.test(uriOrPath) && /[%?#]/.test(uriOrPath)) {
    try {
      return MACRO_SOURCE_PATTERN.test(fileURLToPath(uriOrPath));
    } catch {
      return false;
    }
  }
  return MACRO_SOURCE_PATTERN.test(uriOrPath);
}

/**
 * Whether a project file is hidden or lies inside a hidden or excluded
 * directory (relative to `root`, or anywhere in the path if no root is
 * given). The single source of truth for both the initial scan
 * ({@link findProjectFiles}) and file watcher events.
 */
export function isExcludedProjectFile(path: string, root?: string): boolean {
  return (root ? relative(root, path) : path)
    .split(/[\\/]/)
    .some(isExcludedSegment);
}

/** Whether the path can be reached from the scan root without following symbolic links. */
export function canDiscoverProjectPath(path: string, root: string, allowMissing = false): boolean {
  let current = resolve(root);
  try {
    for (const segment of relative(root, path).split(sep)) {
      current = resolve(current, segment);
      if (lstatSync(current).isSymbolicLink()) return false;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return allowMissing;
    if (['ENOTDIR', 'EACCES', 'EPERM'].includes(code ?? '')) return false;
    throw error;
  }
  return true;
}

/**
 * Find the JS/TS macro source files under `root` (absolute paths),
 * skipping those matched by {@link isExcludedProjectFile}.
 */
export function findMacroSourceFiles(root: string): Promise<string[]> {
  return findProjectFiles(root, MACRO_SOURCE_GLOB);
}

/** Discover all story and macro sources under the same project root. */
export async function findProjectSources(root: string, compilerPaths?: CompilerSources): Promise<string[]> {
  if (compilerPaths) return [...compilerPaths.keys()];
  const [stories, macros] = await Promise.all([
    findProjectFiles(root, TWEE_SOURCE_GLOB),
    findMacroSourceFiles(root),
  ]);
  return [...stories, ...macros];
}

/**
 * Find the files matching `pattern` under `root` (absolute paths), skipping
 * symbolic links, hidden entries, dependencies and build output like
 * {@link findMacroSourceFiles}.
 */
export async function findProjectFiles(root: string, pattern: string): Promise<string[]> {
  const excluded = (p: Path): boolean => isExcludedProjectFile(p.fullpath(), root)
    || !canDiscoverProjectPath(p.fullpath(), root);
  const files = await glob(pattern, {
    cwd: root,
    absolute: true,
    nodir: true,
    follow: false,
    // Hidden entries are excluded by the predicate, not by glob's default
    dot: true,
    ignore: { ignored: excluded, childrenIgnored: excluded },
    // Glob can read a literal prefix before consulting childrenIgnored.
    fs: {
      readdir(path, options, callback) {
        if (canDiscoverProjectPath(path, root)) readdir(path, options, callback);
        else callback(null, []);
      },
    },
  });
  // Recheck after enumeration: files or their ancestors may have disappeared
  // or become links while glob was running.
  return files.filter(file => canDiscoverProjectPath(file, root) && isRegularFile(file)).sort(compareSourcePaths);
}

/** Whether `path` is `dir` or lies inside it (whole segments, not a string prefix). */
export function isWithin(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The deepest directory containing all of the given (absolute) files. */
export function commonDirectory(files: string[]): string {
  return files.map(f => dirname(f)).reduce((a, b) => {
    while (!isWithin(b, a) && dirname(a) !== a) a = dirname(a);
    return a;
  });
}

/** Entries (besides a spindle config file) that mark a project's root. */
const PROJECT_ROOT_MARKERS = ['package.json', '.git', COMPILER_CONFIG_FILENAME];

/**
 * The root of the project containing `dir`: the nearest directory, from
 * `dir` upwards, holding a spindle config file, a package.json or .git.
 * Falls back to the supplied directory if there is no marker.
 */
export function findProjectRoot(dir: string, fallback = dir): string {
  for (let search = dir; ; search = dirname(search)) {
    if (findConfigFile(search)
      || PROJECT_ROOT_MARKERS.some(marker => existsSync(join(search, marker)))) {
      return search;
    }
    if (dirname(search) === search) return fallback;
  }
}

/**
 * Add the selected project's sources without replacing explicitly supplied
 * contents or loading sources from independently marked nested projects.
 */
export async function addProjectSources(
  contents: Map<string, string>,
  root: string,
  compilerProject?: CompilerProject,
): Promise<void> {
  const compilerPaths = compilerProject?.sources;
  for (const filePath of await findProjectSources(root, compilerPaths)) {
    if (!compilerPaths?.has(filePath) && findProjectRoot(dirname(filePath), root) !== root) continue;
    const uri = pathToFileURL(filePath).toString();
    if (contents.has(uri)) continue;
    if ((compilerPaths?.get(filePath) ?? (isTweeFile(filePath) ? 'story' : 'script')) === 'story') {
      const text = readFormatContextSource(filePath, usesTwee2(compilerProject?.sourcePaths?.get(filePath) ?? filePath, compilerProject));
      if (text !== undefined) contents.set(uri, text);
      continue;
    }
    try {
      contents.set(uri, readRegularFile(filePath));
    } catch {
      // Skip unreadable files
    }
  }
}
