import { resolve } from 'node:path';
import { parseArgs as parseNodeArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolveInputTargets, readFileContents } from '../core/workspace/file-inputs.js';

import { createBatchWorkspace } from '../core/workspace/batch-workspace.js';
import { computeDiagnostics } from '../plugins/diagnostics.js';
import type { DiagnosticOptions } from '../plugins/diagnostics.js';
import { loadConfigFile } from '../core/workspace/config-loader.js';
import type { SpindleProjectConfig } from '../core/workspace/config-loader.js';
import { skippedFormatNote } from '../core/workspace/story-format.js';
import type { Diagnostic } from '../core/types.js';
import { formatPretty } from './reporters/pretty.js';
import { formatJson } from './reporters/json.js';
import { formatSarif } from './reporters/sarif.js';
import { escapeTerminalText } from './terminal-text.js';
import { positiveLineLength } from './arguments.js';

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface CheckOptions {
  format: 'pretty' | 'json' | 'sarif';
  severity: 'error' | 'warning' | 'info' | 'hint' | null;
  configPath: string | null;
  maxLineLength: number | null;
  patterns: string[];
}

function parseArgs(args: string[]): CheckOptions {
  const { positionals, tokens } = parseNodeArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      format: { type: 'string' },
      severity: { type: 'string' },
      config: { type: 'string' },
      'max-line-length': { type: 'string' },
    },
  });
  const options: CheckOptions = {
    format: 'pretty',
    severity: null,
    configPath: null,
    maxLineLength: null,
    patterns: positionals,
  };

  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const value = token.value;
    switch (token.name) {
      case 'format':
        if (value !== 'pretty' && value !== 'json' && value !== 'sarif') {
          throw new Error('--format requires pretty, json or sarif');
        }
        options.format = value;
        break;
      case 'severity':
        if (value !== 'error' && value !== 'warning' && value !== 'info' && value !== 'hint') {
          throw new Error('--severity requires error, warning, info or hint');
        }
        options.severity = value;
        break;
      case 'config':
        if (!value) throw new Error('--config requires a path');
        options.configPath = value;
        break;
      case 'max-line-length':
        options.maxLineLength = positiveLineLength(value);
        break;
    }
  }

  return options;
}

// ---------------------------------------------------------------------------
// Severity filtering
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

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function runCheck(args: string[]): Promise<number> {
  const cwd = process.cwd();
  let options: CheckOptions;
  let explicitConfig: SpindleProjectConfig | undefined;
  let uniqueFiles: string[];
  let inputs: Awaited<ReturnType<typeof resolveInputTargets>>;
  let contents: Map<string, string>;
  try {
    options = parseArgs(args);
    if (options.configPath) explicitConfig = loadConfigFile(resolve(cwd, options.configPath));
    inputs = await resolveInputTargets(options.patterns, cwd);
    uniqueFiles = [...inputs.selected.keys()];
    contents = readFileContents(uniqueFiles);
  } catch (error) {
    console.error(escapeTerminalText(`spindle-lsp check: ${error instanceof Error ? error.message : String(error)}`));
    return 2;
  }

  if (uniqueFiles.length === 0) {
    if (options.format === 'pretty') {
      console.log('No files found');
    } else if (options.format === 'json') {
      console.log(JSON.stringify({ files: [] }, null, 2));
    } else {
      console.log(formatSarif([]));
    }
    return 0;
  }

  const fileContents = new Map([...contents].map(([path, text]) => [pathToFileURL(path).toString(), text]));

  // Analyze the complete story, while reporting only the selected files below.
  let workspace;
  try {
    workspace = await createBatchWorkspace(uniqueFiles, fileContents, explicitConfig, cwd, {
      selectedPaths: inputs.selected, project: inputs.project,
    });
  } catch (error) {
    console.error(escapeTerminalText(error instanceof Error ? error.message : String(error)));
    return 1;
  }

  try {
    // Spindle's rules do not apply to a story in another format: report
    // nothing (the reporters still print their empty output) and say why.
    if (!workspace.isSpindleProject()) {
      console.error(escapeTerminalText(skippedFormatNote({ name: workspace.storyFormat, isSpindle: false })));
      report(options.format, []);
      return 0;
    }

    // Compute diagnostics for each file
    const diagOptions: DiagnosticOptions = {
      importedDeclarationOwner: workspace.passages.getDocumentUris().find(uri => fileContents.has(uri))
        ?? fileContents.keys().next().value,
    };
    if (options.maxLineLength !== null) {
      diagOptions.maxLineLength = options.maxLineLength;
    }

    const allResults: Array<{ uri: string; diagnostics: Diagnostic[] }> = [];
    let hasErrors = false;

    for (const path of contents.keys()) {
      const uri = pathToFileURL(path).href;
      let diags = computeDiagnostics(uri, workspace, diagOptions);

      // Filter by severity if specified
      if (options.severity) {
        diags = filterBySeverity(diags, options.severity);
      }

      if (diags.length > 0) {
        allResults.push({ uri: pathToFileURL(inputs.selected.get(path)!).href, diagnostics: diags });
        if (diags.some(d => d.severity === 'error')) {
          hasErrors = true;
        }
      }
    }

    report(options.format, allResults);

    return hasErrors ? 1 : 0;
  } finally {
    workspace.dispose();
  }
}

/** Print the results with the chosen reporter. */
function report(
  format: CheckOptions['format'],
  results: Array<{ uri: string; diagnostics: Diagnostic[] }>,
): void {
  switch (format) {
    case 'pretty':
      console.log(formatPretty(results));
      break;
    case 'json':
      console.log(formatJson(results));
      break;
    case 'sarif':
      console.log(formatSarif(results));
      break;
  }
}
