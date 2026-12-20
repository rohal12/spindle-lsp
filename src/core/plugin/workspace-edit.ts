import type { TextEdit, WorkspaceEdit } from 'vscode-languageserver';
import type { PluginContext } from './plugin-api.js';

/** Attach buffer versions while retaining support for clients that only accept changes. */
export function workspaceEdit(
  byUri: ReadonlyMap<string, TextEdit[]>,
  documentVersion: PluginContext['documentVersion'],
  createFile?: string,
): WorkspaceEdit {
  const documents = Array.from(byUri, ([uri, edits]) => ({
    textDocument: { uri, version: documentVersion?.(uri) ?? null },
    edits,
  }));
  if (!createFile && !documents.some(({ textDocument }) => textDocument.version !== null)) {
    return { changes: Object.fromEntries(byUri) };
  }
  return {
    documentChanges: [
      // If the file appeared in the meantime, fail before inserting a new root.
      ...(createFile ? [{ kind: 'create' as const, uri: createFile }] : []),
      ...documents,
    ],
  };
}
