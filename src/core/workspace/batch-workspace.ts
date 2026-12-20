import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WorkspaceModel } from './workspace-model.js';
import { findConfigRoot, loadConfigFromDisk, type SpindleProjectConfig } from './config-loader.js';
import { addProjectSources, commonDirectory, findProjectRoot, isMacroSource, isTweeFile, isWithin } from './macro-sources.js';
import { compilerSourcePaths, readCompilerConfig } from './compiler-project.js';

/** Load selected files with their complete project context for one-shot analysis. */
export async function createBatchWorkspace(
  files: string[],
  contents: Map<string, string>,
  projectConfig?: SpindleProjectConfig,
  cwd?: string,
  options?: { selectedPaths?: ReadonlyMap<string, string> },
): Promise<WorkspaceModel> {
  const commonDir = commonDirectory(files);
  const roots = new Set([...new Set(files.map(file => dirname(file)))].map(dir =>
    findProjectRoot(dir, cwd && isWithin(dir, cwd) ? cwd : commonDir),
  ));
  if (roots.size > 1) {
    throw new Error(`Selection spans multiple story projects. Select files from one project at a time: ${[...roots].sort().join(', ')}`);
  }
  const [root] = roots;
  const config = projectConfig ?? loadConfigFromDisk(findConfigRoot(commonDir));
  // An ancestor config must not bypass a nearer project Spindle installation.
  const sourcePaths = options?.selectedPaths
    && new Map([...options.selectedPaths]
      .filter(([, selected]) => isMacroSource(selected) || isTweeFile(selected))
      .map(([path, selected]) => [pathToFileURL(path).href, selected]));
  const compilerConfig = readCompilerConfig(root);
  const compilerPaths = await compilerSourcePaths(compilerConfig);
  const workspace = new WorkspaceModel({ workspaceRoot: commonDir, sourcePaths, tagAliases: compilerConfig?.tagAliases, compilerPaths });
  try {
    // Configure macros before initialization builds markup and usage indices.
    workspace.macros.loadConfig(config.macros);
    const sources = new Map(contents);
    await addProjectSources(sources, root, compilerPaths);
    workspace.initialize(sources);
    return workspace;
  } catch (error) {
    workspace.dispose();
    throw error;
  }
}
