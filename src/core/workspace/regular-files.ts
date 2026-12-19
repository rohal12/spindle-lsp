import { closeSync, constants, fstatSync, ftruncateSync, openSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs';
import { TextDecoder } from 'node:util';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Check discovery candidates without excluding directories during traversal. */
export function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Read only a regular file, even if its path changed after discovery.
 * Nonblocking open avoids waiting for a FIFO writer before we can inspect
 * the descriptor; fstat and read then refer to the same opened file.
 * Explicit file symlinks retain the caller's opt-in behavior.
 */
export function readRegularFile(path: string, inspectInvalidUtf8?: (text: string) => void): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    return readRegularDescriptor(fd, path, inspectInvalidUtf8);
  } finally {
    closeSync(fd);
  }
}

function readRegularDescriptor(fd: number, path: string, inspectInvalidUtf8?: (text: string) => void): string {
  if (!fstatSync(fd).isFile()) throw new Error(`Expected a regular file: ${path}`);
  const bytes = readFileSync(fd);
  try {
    return utf8.decode(bytes);
  } catch (error) {
    inspectInvalidUtf8?.(bytes.toString('utf8'));
    throw new Error(`Invalid UTF-8 in ${path}`, { cause: error });
  }
}

/** A format result is only valid for the text it was computed from. */
export function writeFormattedFile(path: string, original: string, formatted: string): void {
  const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    const current = readRegularDescriptor(fd, path);
    const opened = fstatSync(fd, { bigint: true });
    const named = statSync(path, { bigint: true });
    if (current !== original || before.mtimeNs !== opened.mtimeNs || before.ctimeNs !== opened.ctimeNs
      || opened.dev !== named.dev || opened.ino !== named.ino || realpathSync.native(path) !== path) {
      throw new Error('File changed while formatting. Run the formatter again.');
    }

    const bytes = Buffer.from(formatted, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (written === 0) throw new Error('Could not finish writing formatted text');
      offset += written;
    }
    ftruncateSync(fd, bytes.length);
  } finally {
    closeSync(fd);
  }
}
