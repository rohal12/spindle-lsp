import { dirname } from 'node:path';
import { WorkspaceModel } from './workspace-model.js';
import { findConfigRoot, loadConfigFromDisk, type SpindleProjectConfig } from './config-loader.js';
import { addProjectSources, commonDirectory, findProjectRoot, isWithin } from './macro-sources.js';

/** Load selected files with their complete project context for one-shot analysis. */
export async function createBatchWorkspace(
  files: string[],
  contents: Map<string, string>,
  projectConfig?: SpindleProjectConfig,
  cwd?: string,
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
  const workspace = new WorkspaceModel({ workspaceRoot: commonDir });
  try {
    // Configure macros before initialization builds markup and usage indices.
    workspace.macros.loadConfig(config.macros);
    const sources = new Map(contents);
    await addProjectSources(sources, root);
    workspace.initialize(sources);
    return workspace;
  } catch (error) {
    workspace.dispose();
    throw error;
  }
}
