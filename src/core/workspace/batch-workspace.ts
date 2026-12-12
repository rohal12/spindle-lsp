import { WorkspaceModel } from './workspace-model.js';
import { findConfigRoot, loadConfigFromDisk, type SpindleProjectConfig } from './config-loader.js';
import { addProjectMacroSources, addProjectSources, commonDirectory } from './macro-sources.js';

/** Load selected files with their complete project context for one-shot analysis. */
export async function createBatchWorkspace(
  files: string[],
  contents: Map<string, string>,
  projectConfig?: SpindleProjectConfig,
): Promise<WorkspaceModel> {
  const commonDir = commonDirectory(files);
  const configRoot = findConfigRoot(commonDir);
  const config = projectConfig ?? loadConfigFromDisk(configRoot);
  // An ancestor config must not bypass a nearer project Spindle installation.
  const workspace = new WorkspaceModel({ workspaceRoot: commonDir });
  try {
    // Configure macros before initialization builds markup and usage indices.
    workspace.macros.loadConfig(config.macros);
    const sources = new Map(contents);
    await addProjectSources(sources, commonDir, '**/*.{tw,twee}');
    await addProjectMacroSources(sources, commonDir);
    workspace.initialize(sources);
    return workspace;
  } catch (error) {
    workspace.dispose();
    throw error;
  }
}
