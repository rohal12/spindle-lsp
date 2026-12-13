import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolveInputs, readFileContents, relativeTo } from '../core/workspace/file-inputs.js';

import { buildProjectFormatContext, formatDocument } from '../plugins/format.js';
import { skippedFormatNote } from '../core/workspace/story-format.js';
import { unsupportedVersionMessage } from '../core/workspace/spindle-version.js';
import type { FormatOptions as FormatDocOptions } from '../plugins/format.js';
import { escapeTerminalText } from './terminal-text.js';

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface FormatOptions {
  check: boolean;
  maxLineLength: number | null;
  patterns: string[];
}

function parseArgs(args: string[]): FormatOptions {
  const options: FormatOptions = {
    check: false,
    maxLineLength: null,
    patterns: [],
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--check') {
      options.check = true;
      i++;
    } else if (arg === '--max-line-length' && i + 1 < args.length) {
      const n = parseInt(args[i + 1], 10);
      if (!isNaN(n) && n > 0) options.maxLineLength = n;
      i += 2;
    } else if (arg.startsWith('--max-line-length=')) {
      const n = parseInt(arg.slice('--max-line-length='.length), 10);
      if (!isNaN(n) && n > 0) options.maxLineLength = n;
      i++;
    } else if (!arg.startsWith('--')) {
      options.patterns.push(arg);
      i++;
    } else {
      i++;
    }
  }

  if (options.patterns.length === 0) {
    options.patterns = ['**/*.{tw,twee}'];
  }

  return options;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function runFormat(args: string[]): Promise<number> {
  try {
    return await formatBatch(args);
  } catch (error) {
    console.error(escapeTerminalText(`spindle-lsp format: ${error instanceof Error ? error.message : String(error)}`));
    return 2;
  }
}

async function formatBatch(args: string[]): Promise<number> {
  const options = parseArgs(args);
  const cwd = process.cwd();

  const uniqueFiles = await resolveInputs(options.patterns, cwd);
  const texts = readFileContents(uniqueFiles);

  if (uniqueFiles.length === 0) {
    console.log('No files found');
    return 0;
  }

  const contents = new Map([...texts].map(([path, text]) => [pathToFileURL(path).href, text]));
  const { format: storyFormat, target, isBlock } = await buildProjectFormatContext(uniqueFiles, contents);
  // The project's effective StoryData authorizes formatting, even for a subset.
  if (!storyFormat.isSpindle) {
    console.error(escapeTerminalText(skippedFormatNote(storyFormat)));
    return 0;
  }

  // Spindle reads the markup by the rules of its release: say so when the
  // project's is older than the one this formatter follows
  if (!target.supported) console.error(escapeTerminalText(`Warning: ${unsupportedVersionMessage(target)}`));

  const formatOpts: FormatDocOptions = { isBlock };
  if (options.maxLineLength !== null) {
    formatOpts.maxLineLength = options.maxLineLength;
  }

  const unformatted: string[] = [];
  let failed = false;

  for (const [filePath, text] of texts) {
    try {
      const formatted = await formatDocument(text, { ...formatOpts, filePath });

      if (formatted !== text) {
        if (options.check) {
          unformatted.push(relativeTo(cwd, filePath));
        } else {
          writeFileSync(filePath, formatted, 'utf-8');
        }
      }
    } catch (error) {
      failed = true;
      console.error(escapeTerminalText(`spindle-lsp format: ${filePath}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  if (failed) return 2;

  if (options.check) {
    if (unformatted.length > 0) {
      for (const file of unformatted) {
        console.log(escapeTerminalText(file));
      }
      console.log(`\n${unformatted.length} file${unformatted.length !== 1 ? 's' : ''} would be reformatted`);
      return 1;
    }
    return 0;
  }

  return 0;
}
