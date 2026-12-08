import { WorkspaceModel } from './workspace-model.js';
import { findConfigRoot, loadConfigFromDisk } from './config-loader.js';
import { addProjectMacroSources, commonDirectory } from './macro-sources.js';

/** Load a one-shot workspace with the selected file URIs and project macro sources. */
export async function createBatchWorkspace(
  files: string[],
  contents: Map<string, string>,
): Promise<WorkspaceModel> {
  const commonDir = commonDirectory(files);
  const configRoot = findConfigRoot(commonDir);
  const config = loadConfigFromDisk(configRoot);
  // An ancestor config must not bypass a nearer project Spindle installation.
  const workspace = new WorkspaceModel({ workspaceRoot: commonDir });
  try {
    // Configure macros before initialization builds markup and usage indices.
    workspace.macros.loadConfig(config.macros);
    const sources = new Map(contents);
    await addProjectMacroSources(sources, commonDir);
    workspace.initialize(sources);
    return workspace;
  } catch (error) {
    workspace.dispose();
    throw error;
  }
}
