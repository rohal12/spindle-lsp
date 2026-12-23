import { realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { hasMagic, unescape } from 'glob';
import { canDiscoverProjectPath, commonDirectory, findProjectFiles, findProjectRoot, isExcludedProjectFile, isMacroSource, isTweeFile, isWithin } from './macro-sources.js';
import { isCompilerHtml, isCompilerHtmlSource, readCompilerProject, TWEE_SOURCE_GLOB, type CompilerProject } from './compiler-project.js';
import { compareSourcePaths } from './source-order.js';
import { readRegularFile } from './regular-files.js';

/**
 * Existing files are literal, even when their names contain glob syntax or
 * lie in excluded directories. Directory and glob discovery use the same
 * project exclusions as the LSP scan, and never traverse symbolic links.
 */
export async function resolveFiles(
  pattern: string, cwd: string, tweeOnly = false, includeHtml?: (file: string) => Promise<boolean>,
): Promise<string[]> {
  const windowsPathsNoEscape = sep === '\\';
  const magic = hasMagic(pattern, { magicalBraces: true, windowsPathsNoEscape });
  const unescaped = magic ? pattern : unescape(pattern, { windowsPathsNoEscape });
  const literalPaths = new Set([pattern, unescaped]);
  for (const path of literalPaths) {
    const literal = resolve(cwd, path);
    try {
      const stat = statSync(literal);
      if (stat.isFile()) return [literal];
      if (!stat.isDirectory()) throw new Error(`Expected a regular file or directory: ${literal}`);
      // Changing the scan root must not hide excluded ancestor segments.
      if (isExcludedProjectFile(literal, cwd) || !canDiscoverProjectPath(literal, cwd)) return [];
      const glob = includeHtml ? `{${TWEE_SOURCE_GLOB},**/*.[hH][tT][mM]{,[lL]}}` : TWEE_SOURCE_GLOB;
      return filterDiscoveredFiles(await findProjectFiles(literal, glob), false, includeHtml);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  if (!magic) throw new Error(`File or directory not found: ${resolve(cwd, unescaped)}`);
  return filterDiscoveredFiles(await findProjectFiles(cwd, pattern), !tweeOnly, includeHtml);
}

async function filterDiscoveredFiles(
  files: string[], includeMacros: boolean, includeHtml: ((file: string) => Promise<boolean>) | undefined,
): Promise<string[]> {
  const keep = await Promise.all(files.map(file => isTweeFile(file) || (includeMacros && isMacroSource(file))
    || (includeHtml && isCompilerHtml(file) && includeHtml(file))));
  return files.filter((_, index) => keep[index]);
}

/** Read in compiler source order before analysis or writes; failures retain their path. */
export function readFileContents(files: readonly string[], compilerProject?: CompilerProject): Map<string, string> {
  // HTML reports use an anchor. The compiler has already decoded the import.
  return new Map([...files].sort(compareSourcePaths).map(file => [
    file, isCompilerHtmlSource(compilerProject, file) ? '' : readRegularFile(file),
  ]));
}

/** Resolve overlapping CLI arguments once, using the same policy as MCP. */
export async function resolveInputs(
  patterns: readonly string[], cwd: string, tweeOnly = false, includeHtml?: (file: string) => Promise<boolean>,
): Promise<string[]> {
  const files = await Promise.all(patterns.map(pattern => resolveFiles(pattern, cwd, tweeOnly, includeHtml)));
  return [...new Set(files.flat())];
}

export interface BatchProject {
  root: string;
  compilerProject?: CompilerProject;
  standalone?: boolean;
}

/** Assign compiler members to their invoking project before consulting path markers. */
export async function resolveBatchProject(
  files: string[], cwd?: string, selectedPaths: Iterable<readonly [string, string]> = [],
  loadCompiler = readCompilerProject,
): Promise<BatchProject> {
  const common = commonDirectory(files);
  const invokingRoot = cwd && findProjectRoot(cwd);
  let invokingProject: CompilerProject | undefined;
  if (invokingRoot) {
    try {
      invokingProject = await loadCompiler(invokingRoot);
    } catch (error) {
      // With no usable membership list, require an independent project marker.
      if (files.some(file => findProjectRoot(dirname(file), invokingRoot) === invokingRoot)) throw error;
    }
  }
  const roots = new Set(files.map(file => {
    if (invokingProject && (invokingProject.sources?.has(file) || isCompilerHtmlSource(invokingProject, file))) return invokingProject.root;
    const dir = dirname(file);
    return findProjectRoot(dir, cwd && isWithin(dir, cwd) ? cwd : common);
  }));
  if (roots.size > 1) {
    throw new Error(`Selection spans multiple story projects. Select files from one project at a time: ${[...roots].sort().join(', ')}`);
  }
  const [root] = roots;
  const compilerProject = root === invokingRoot ? invokingProject : await loadCompiler(root);
  const compilerSources = compilerProject?.sources;
  if (compilerSources) {
    const macroAliases = new Set([...selectedPaths].filter(([, path]) => isMacroSource(path)).map(([file]) => file));
    const htmlSources = new Set(files.filter(file => isCompilerHtmlSource(compilerProject, file)));
    const drafts = files.some(file => !compilerSources.has(file) && !htmlSources.has(file)
      && (isTweeFile(file) || (!macroAliases.has(file) && !isMacroSource(file))));
    if (drafts) {
      if (htmlSources.size || files.some(file => compilerSources.get(file) === 'story')) {
        throw new Error('Selection mixes compiler-selected story sources with drafts. Select them separately.');
      }
      return { root, standalone: true };
    }
  }
  return { root, compilerProject };
}

/** Key batch analysis and writes by the real file while retaining its selected path for reports. */
export async function resolveInputTargets(
  patterns: readonly string[], cwd: string, tweeOnly = false,
): Promise<{ selected: Map<string, string>; project: BatchProject }> {
  if (patterns.length === 0) {
    const root = findProjectRoot(realpathSync.native(cwd));
    const compilerProject = await readCompilerProject(root);
    const stories = compilerProject?.sources
      ? [...compilerProject.sources].filter(([, kind]) => kind === 'story').map(([path]) => path)
      : (await findProjectFiles(root, TWEE_SOURCE_GLOB)).filter(path => findProjectRoot(dirname(path), root) === root);
    const selected = new Map(stories.map(path => [path, compilerProject?.sourcePaths?.get(path) ?? path]));
    if (!tweeOnly && selected.size === 0) {
      for (const [path, source] of compilerProject?.sourcePaths ?? []) {
        if (isCompilerHtmlSource(compilerProject, path)) selected.set(path, source);
      }
    }
    if (selected.size === 0 && compilerProject?.formatError) throw compilerProject.formatError;
    return { selected, project: { root, compilerProject } };
  }

  const realCwd = realpathSync.native(cwd);
  const compilerProjects = new Map<string, ReturnType<typeof readCompilerProject>>();
  const loadCompiler = (root: string) => {
    const pending = compilerProjects.get(root) ?? readCompilerProject(root);
    compilerProjects.set(root, pending);
    return pending;
  };
  const invokingRoot = findProjectRoot(realCwd);
  const includeHtml = async (path: string) => {
    const file = realpathSync.native(path);
    const root = findProjectRoot(dirname(file));
    if (root !== invokingRoot) {
      // A separately marked project can still be checked if the invoking project fails to load.
      const invokingProject = await loadCompiler(invokingRoot).catch(() => undefined);
      if (isCompilerHtmlSource(invokingProject, file)) return true;
    }
    return isCompilerHtmlSource(await loadCompiler(root), file);
  };
  const entries = (await resolveInputs(patterns, cwd, tweeOnly, tweeOnly ? undefined : includeHtml))
    .map(path => [realpathSync.native(path), path] as const);
  const selectedPaths = new Map(entries);
  const project = entries.length > 0
    ? await resolveBatchProject([...selectedPaths.keys()], realCwd, entries, loadCompiler)
    : { root: cwd };
  const compilerSources = project.compilerProject?.sources;
  const targets = new Map<string, string>();
  const sourceType = (path: string) => isTweeFile(path) ? 'story' : isMacroSource(path) ? 'macro' : undefined;
  for (const [target, path] of entries) {
    const kind = compilerSources?.get(target) ?? (isCompilerHtmlSource(project.compilerProject, target) ? 'html' : undefined);
    if (tweeOnly && (kind ? kind !== 'story' : !isTweeFile(path) || !isTweeFile(target))) {
      throw new Error(`Expected a .tw or .twee file: ${path}`);
    }
    const previous = targets.get(target);
    if (kind) {
      if (!previous) targets.set(target, path);
      continue;
    }
    const previousType = previous && sourceType(previous);
    const type = sourceType(path);
    const conflict = [target, previous].find(other => {
      const otherType = other && sourceType(other);
      return type && otherType && type !== otherType;
    });
    if (conflict) {
      throw new Error(`Conflicting story and macro source paths for the same file: ${path}, ${conflict}`);
    }
    if (!previous || (!previousType && type)) targets.set(target, path);
  }
  return { selected: targets, project };
}

/** Path relative to `cwd` for files inside it; preserve absolute paths outside it. */
export function relativeTo(cwd: string, filePath: string): string {
  const rel = relative(cwd, filePath);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? filePath : rel;
}
