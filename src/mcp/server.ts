import { writeFormattedFile } from '../core/workspace/regular-files.js';
import { pathToFileURL } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import { resolveInputTargets, readFileContents, relativeTo } from '../core/workspace/file-inputs.js';
import { formattingSourcePath, type CompilerProject } from '../core/workspace/compiler-project.js';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { createBatchWorkspace } from '../core/workspace/batch-workspace.js';
import { computeDiagnostics, prepareBatchDiagnostics } from '../plugins/diagnostics.js';
import { readFormattingBatch, formatDocument, LEGACY_FORMAT_NOTE } from '../plugins/format.js';
import { skippedFormatNote } from '../core/workspace/story-format.js';
import { unsupportedVersionMessage } from '../core/workspace/spindle-version.js';
import type { Diagnostic } from '../core/types.js';
import { PlaySessions } from './play/sessions.js';
import { registerPlayTools } from './play/tools.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SEVERITY_ORDER = ['hint', 'info', 'warning', 'error'] as const;

function filterBySeverity(
  diagnostics: Diagnostic[],
  minSeverity: 'error' | 'warning' | 'info' | 'hint',
): Diagnostic[] {
  const minIdx = SEVERITY_ORDER.indexOf(minSeverity);
  return diagnostics.filter(d => {
    const idx = SEVERITY_ORDER.indexOf(d.severity);
    return idx >= minIdx;
  });
}

/** Read the batch atomically before analysis; the SDK reports thrown I/O errors as tool errors. */
function readFiles(files: string[], compilerProject?: CompilerProject): Map<string, string> {
  return new Map([...readFileContents(files, compilerProject)].map(([path, text]) => [pathToFileURL(path).toString(), text]));
}

/** A diagnostic as returned by the `spindle_check` tool. */
export interface CheckResult {
  file: string;
  line: number;
  column: number;
  severity: string;
  code: string;
  message: string;
}

/**
 * Run diagnostics on the files matching `pattern` (the `spindle_check` tool).
 * File paths in the results are relative to `cwd` when inside it.
 */
export async function checkFiles(
  pattern: string | undefined,
  severity?: 'error' | 'warning' | 'info' | 'hint',
  cwd: string = process.cwd(),
): Promise<CheckResult[]> {
  return (await checkProject(pattern, severity, cwd)).results;
}

/**
 * {@link checkFiles}, also saying why the files were skipped (`skipped`)
 * when they belong to a story in another format: then there are no results.
 */
export async function checkProject(
  pattern: string | undefined,
  severity?: 'error' | 'warning' | 'info' | 'hint',
  cwd: string = process.cwd(),
): Promise<{ results: CheckResult[]; skipped?: string }> {
  const { selected, project } = await resolveInputTargets(pattern === undefined ? [] : [pattern], cwd);
  const files = [...selected.keys()];
  if (files.length === 0) return { results: [] };

  const fileContents = readFiles(files, project.compilerProject);
  const workspace = await createBatchWorkspace(files, fileContents, undefined, cwd, {
    selectedPaths: selected, project,
  });

  try {
    if (!workspace.isSpindleProject()) {
      return { results: [], skipped: skippedFormatNote({ name: workspace.storyFormat, isSpindle: false }) };
    }
    const results: CheckResult[] = [];
    const diagOptions = prepareBatchDiagnostics(workspace, fileContents);

    for (const filePath of files) {
      const uri = pathToFileURL(filePath).toString();
      let diags = computeDiagnostics(uri, workspace, diagOptions);

      if (severity) {
        diags = filterBySeverity(diags, severity);
      }

      const relativePath = relativeTo(cwd, selected.get(filePath)!);

      for (const d of diags) {
        results.push({
          file: relativePath,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity: d.severity,
          code: d.code,
          message: d.message,
        });
      }
    }

    return { results };
  } finally {
    workspace.dispose();
  }
}

/** Result of the `spindle_format` tool. */
export interface FormatResult {
  formatted: number;
  unchanged: number;
  files: string[];
  /** Why some or all selected files were skipped. */
  skipped?: string;
  /** The project's Spindle is older than the oldest supported release. */
  warning?: string;
  /** The file and error that stopped a batch after earlier writes. */
  failure?: { file: string; message: string };
}

class FormattingFileError extends Error {
  readonly failure: NonNullable<FormatResult['failure']>;

  constructor(filePath: string, selectedPath: string, cwd: string, cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`${filePath}: ${message}`, { cause });
    this.failure = { file: relativeTo(cwd, selectedPath), message };
  }
}

/**
 * Format the files matching `pattern` in place (the `spindle_format` tool),
 * unless they belong to a story in another format.
 */
export async function formatFiles(pattern: string | undefined, cwd: string = process.cwd(), signal?: AbortSignal): Promise<FormatResult> {
  const output: FormatResult = { formatted: 0, unchanged: 0, files: [] };
  try {
    const notes = await visitFormattedFiles(pattern, cwd, (filePath, text, result, selectedPath) => {
      if (result !== text) {
        writeFormattedFile(filePath, text, result);
        output.formatted++;
        output.files.push(relativeTo(cwd, selectedPath));
      } else {
        output.unchanged++;
      }
    }, signal);
    return { ...output, ...notes };
  } catch (error) {
    if (output.formatted === 0 || !(error instanceof FormattingFileError)) throw error;
    return { ...output, failure: error.failure };
  }
}

/** Result of the `spindle_format_check` tool. */
export interface FormatCheckResult {
  needsFormatting: string[];
  alreadyFormatted: string[];
  /** Why some or all selected files were skipped. */
  skipped?: string;
  /** The project's Spindle is older than the oldest supported release. */
  warning?: string;
}

/**
 * List which files matching `pattern` the formatter would change (the
 * `spindle_format_check` tool), unless they belong to a story in another
 * format.
 */
export async function checkFormatting(
  pattern: string | undefined,
  cwd: string = process.cwd(),
  signal?: AbortSignal,
): Promise<FormatCheckResult> {
  const needsFormatting: string[] = [];
  const alreadyFormatted: string[] = [];
  const notes = await visitFormattedFiles(pattern, cwd, (_filePath, text, result, selectedPath) => {
    (result !== text ? needsFormatting : alreadyFormatted).push(relativeTo(cwd, selectedPath));
  }, signal);

  return { needsFormatting, alreadyFormatted, ...notes };
}

/** Share one project snapshot between every check/write in a formatting batch. */
async function visitFormattedFiles(
  pattern: string | undefined,
  cwd: string,
  visit: (filePath: string, text: string, formatted: string, selectedPath: string) => void,
  signal?: AbortSignal,
): Promise<{ skipped?: string; warning?: string }> {
  signal?.throwIfAborted();
  const { selected, project } = await resolveInputTargets(pattern === undefined ? [] : [pattern], cwd, true);
  if (selected.size === 0) return {};
  signal?.throwIfAborted();
  const { texts, context: { format, target, isBlock, tagAliases }, skippedLegacy } = await readFormattingBatch(selected, project, cwd);
  if (!format.isSpindle) return { skipped: skippedFormatNote(format) };
  const warning = target.supported ? undefined : unsupportedVersionMessage(target);

  for (const [filePath, selectedPath] of selected) {
    const text = texts.get(filePath);
    if (text === undefined) continue;
    // A data-only formatter can finish within one turn. Let stdio deliver
    // cancellation before starting another file in the batch.
    if (signal) await setImmediate(undefined, { signal });
    try {
      const prettierPath = formattingSourcePath(filePath, selectedPath, project.compilerProject);
      const formatted = await formatDocument(text, { filePath: prettierPath, isBlock, tagAliases });
      signal?.throwIfAborted();
      visit(filePath, text, formatted, selectedPath);
    } catch (error) {
      signal?.throwIfAborted();
      throw new FormattingFileError(filePath, selectedPath, cwd, error);
    }
  }

  return { ...(warning && { warning }), ...(skippedLegacy && { skipped: LEGACY_FORMAT_NOTE }) };
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

export async function startMcpServer(version: string): Promise<void> {
  const server = new McpServer({
    name: 'spindle-lsp',
    version,
  });

  // -------------------------------------------------------------------------
  // spindle_check
  // -------------------------------------------------------------------------

  server.tool(
    'spindle_check',
    'Run diagnostics on .tw/.twee files. Returns structured diagnostic results.',
    {
      path: z.string().optional().describe('Path or glob to check. Defaults to project story sources.'),
      severity: z.enum(['error', 'warning', 'info', 'hint']).optional().describe('Minimum severity to include'),
    },
    async (args) => {
      const { results, skipped } = await checkProject(args.path, args.severity);
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(results, null, 2) },
          ...(skipped ? [{ type: 'text' as const, text: skipped }] : []),
        ],
      };
    },
  );

  // -------------------------------------------------------------------------
  // spindle_format and spindle_format_check
  // -------------------------------------------------------------------------

  const formattingTools = [
    ['spindle_format', 'Format .tw/.twee files in place.', formatFiles],
    ['spindle_format_check', 'Check formatting without modifying files. Returns list of files that need formatting.', checkFormatting],
  ] as const;
  for (const [name, description, run] of formattingTools) {
    server.tool(
      name,
      description,
      { path: z.string().optional().describe('Path or glob. Defaults to project story sources.') },
      async (args, { signal }) => {
        const output = await run(args.path, undefined, signal);
        return {
          ...('failure' in output && output.failure && { isError: true }),
          content: [{ type: 'text' as const, text: JSON.stringify(output, null, 2) }],
        };
      },
    );
  }

  // -------------------------------------------------------------------------
  // spindle_play_*
  // -------------------------------------------------------------------------

  const playSessions = new PlaySessions({ trustedHostCode: process.env.SPINDLE_LSP_TRUSTED_PLAY === '1' });
  registerPlayTools(server, playSessions);

  // -------------------------------------------------------------------------
  // Start transport
  // -------------------------------------------------------------------------

  const transport = new StdioServerTransport();
  closePlaySessionsOnShutdown(playSessions, transport);
  await server.connect(transport);
}

/**
 * Close every play session when the client goes away (stdin or the transport
 * closes) or the process ends, so no story worker outlives the server.
 */
function closePlaySessionsOnShutdown(sessions: PlaySessions, transport: StdioServerTransport): void {
  const closeAll = () => void sessions.closeAll();
  // server.connect() keeps this: the SDK's Protocol.connect chains a pre-set onclose.
  transport.onclose = closeAll;
  process.stdin.once('close', closeAll);
  process.once('exit', closeAll);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    // A listener replaces the default exit, so raise the signal again afterwards.
    process.once(signal, () => {
      void sessions.closeAll().finally(() => process.kill(process.pid, signal));
    });
  }
}
