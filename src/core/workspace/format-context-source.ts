import { parsePassageHeader } from '../parsing/passage-parser.js';
import { splitLines } from '../text.js';
import { readRegularFile } from './regular-files.js';

/** Read a story for the format gate, ignoring malformed UTF-8 only if it has no StoryData. */
export function readFormatContextSource(path: string, twee2Compat = false): string | undefined {
  let mayContainStoryData = true;
  try {
    return readRegularFile(path, text => {
      // Replacement decoding is only used to look for a StoryData header.
      // The rejected source is never indexed or passed to the formatter.
      mayContainStoryData = twee2Compat || splitLines(text)
        .some((line, index) => parsePassageHeader(line, index)?.name === 'StoryData');
    });
  } catch (error) {
    if (mayContainStoryData) {
      throw new Error(`Cannot determine the story format: ${path}: ${(error as Error).message}`, { cause: error });
    }
  }
}
