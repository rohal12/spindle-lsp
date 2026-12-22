import { pathToFileURL } from 'node:url';
import { WorkspaceModel } from './workspace-model.js';
import { findConfigRoot, loadConfigFromDisk, type SpindleProjectConfig } from './config-loader.js';
import { addProjectSources, commonDirectory, isMacroSource, isTweeFile } from './macro-sources.js';
import { resolveBatchProject, type BatchProject } from './file-inputs.js';

/** Load selected files with their complete project context for one-shot analysis. */
export async function createBatchWorkspace(
  files: string[],
  contents: Map<string, string>,
  projectConfig?: SpindleProjectConfig,
  cwd?: string,
  options?: { selectedPaths?: ReadonlyMap<string, string>; project?: BatchProject },
): Promise<WorkspaceModel> {
  const { root, compilerProject, standalone } = options?.project
    ?? await resolveBatchProject(files, cwd, options?.selectedPaths);
  if (compilerProject?.formatError) throw compilerProject.formatError;
  const commonDir = compilerProject ? root : commonDirectory(files);
  const config = projectConfig ?? loadConfigFromDisk(findConfigRoot(commonDir));
  // An ancestor config must not bypass a nearer project Spindle installation.
  const sourcePaths = options?.selectedPaths
    && new Map([...options.selectedPaths]
      .filter(([, selected]) => isMacroSource(selected) || isTweeFile(selected))
      .map(([path, selected]) => [pathToFileURL(path).href, selected]));
  const workspace = new WorkspaceModel({ workspaceRoot: commonDir, sourcePaths, compilerProject });
  try {
    // Configure macros before initialization builds markup and usage indices.
    workspace.macros.loadConfig(config.macros);
    const errors = workspace.macros.configuredSchemaErrors();
    if (errors.length) throw new Error(errors.join('\n'));
    const sources = new Map(contents);
    if (!standalone) await addProjectSources(sources, root, compilerProject);
    workspace.initialize(sources);
    return workspace;
  } catch (error) {
    workspace.dispose();
    throw error;
  }
}
