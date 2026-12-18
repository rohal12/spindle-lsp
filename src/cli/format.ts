import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseNodeArgs } from 'node:util';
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
  const { values, positionals, tokens } = parseNodeArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: { check: { type: 'boolean', default: false }, 'max-line-length': { type: 'string' } },
  });
  for (const token of tokens) {
    if (token.kind !== 'option' || token.name !== 'max-line-length') continue;
    if (!/^\d+$/.test(token.value ?? '') || !Number.isSafeInteger(Number(token.value)) || Number(token.value) < 1) {
      throw new Error('--max-line-length requires a positive integer');
    }
  }
  return {
    check: values.check,
    maxLineLength: values['max-line-length'] === undefined ? null : Number(values['max-line-length']),
    patterns: positionals.length > 0 ? positionals : ['**/*.{tw,twee}'],
  };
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

  const uniqueFiles = await resolveInputs(options.patterns, cwd, true);
  const texts = readFileContents(uniqueFiles);

  if (uniqueFiles.length === 0) {
    console.log('No files found');
    return 0;
  }

  const contents = new Map([...texts].map(([path, text]) => [pathToFileURL(path).href, text]));
  const { format: storyFormat, target, isBlock } = await buildProjectFormatContext(uniqueFiles, contents, cwd);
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
