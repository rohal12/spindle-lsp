import type { ClientCapabilities, ServerCapabilities, Connection, PublishDiagnosticsParams } from 'vscode-languageserver';
import type { WorkspaceModel } from '../workspace/workspace-model.js';
import type { Passage } from '../types.js';

/** Original editor URI when the request was routed to an equivalent buffer. */
export const requestedDocumentUri = Symbol('requestedDocumentUri');

export interface StorySourceChecks {
  sharedDestinations: boolean;
  storyVariablesOwner: boolean;
  variableDeclarations: boolean;
}

/**
 * Interface that every Spindle feature plugin must implement.
 *
 * Each plugin declares its LSP capabilities and registers handlers
 * against the connection during `initialize`.
 */
export interface SpindlePlugin {
  /** Unique identifier used for filtering via disabledPlugins config. */
  id: string;

  /** LSP capabilities this plugin contributes. */
  capabilities: Partial<ServerCapabilities> | ((client: ClientCapabilities) => Partial<ServerCapabilities>);

  /** Called once during server initialization; register handlers here. */
  initialize(context: PluginContext): void;

  /** Optional cleanup when the server shuts down. */
  dispose?(): void;
}

/**
 * Context passed to each plugin during initialization.
 */
export interface PluginContext {
  connection: Connection;
  workspace: WorkspaceModel;
  config: SpindleConfig;
  clientCapabilities?: ClientCapabilities;
  /** Whether commands can ask this client to apply an edit. */
  canApplyEdit?: boolean;
  /** Whether workspace edits may create a file. */
  canCreateFile?: boolean;
  /** Active story project root, which can change after a marker edit. */
  projectRoot?(): string | undefined;
  /** Whether signature parameter labels can use offsets into the signature. */
  signatureLabelOffsetSupport?: boolean;
  /** The live editor buffer for a file, including files outside the story model. */
  openDocument?(uri: string): { uri: string; getText(): string } | undefined;
  /** The language reported by the editor for an open buffer. */
  documentLanguageId?(uri: string): string | undefined;
  /** Whether the path still resolves to the source represented in the index. */
  isCurrentEditTarget?(uri: string): boolean;
  /** Whether source text matches the index, optionally requiring reliable editor coordinates. */
  isCurrentIndexedSource?(uri: string, purpose?: 'edit'): boolean;
  /** Whether the macro configuration used to index references is still current. */
  isCurrentMacroConfig?(allowStartupFallback?: boolean): boolean;
  /** Whether the story inputs still agree with the name index, or null if the request is stale. */
  checkStorySources?(uri: string, options: StorySourceChecks): Promise<StorySourceChecks | null>;
  /** Check active peer projects before returning edits to a shared document. */
  hasFormattingConflict?(uri: string, text: string, agrees: (peer: WorkspaceModel) => Promise<boolean>): Promise<boolean>;
  /** Whether an active peer has started using any of these sources since indexing. */
  hasNewSharedSources?(uris: readonly string[]): Promise<boolean>;
  /** Route diagnostics through the session when a file belongs to multiple projects. */
  publishDiagnostics?(params: PublishDiagnosticsParams): void;
  diagnosticsActive?(): boolean;
  /** Whether another project uses this source and could be affected by the edit. */
  isSharedPassageSource?(uri: string, options?: {
    includePendingProjects?: boolean;
    existingLinkTarget?: string;
    diagnosticFixApplies?: (workspace: WorkspaceModel, uri: string) => boolean;
  }): boolean;
  /** Whether appending this declaration could conflict in another story that uses the source. */
  hasVariableDeclarationConflict?(passage: Passage, name: string): boolean;
  /** Present when versioned edits are supported: the open version, or null for a disk-only file. */
  documentVersion?(uri: string): number | null;
}

/**
 * Server-level configuration (from initializationOptions or settings).
 */
export interface SpindleConfig {
  /** Plugin IDs to skip loading. */
  disabledPlugins?: string[];

  /** Per-diagnostic-code enable/disable map. */
  diagnostics?: Record<string, boolean>;

  /** Workspace root URI or path. */
  workspaceRoot?: string;
}
