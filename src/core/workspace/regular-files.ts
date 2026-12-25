import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { TextDecoder } from 'node:util';
import { preserveLinuxAttributes } from './linux-file-attributes.js';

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

/** Stage the complete result beside the original, then replace the same source atomically. */
export function writeFormattedFile(path: string, original: string, formatted: string): void {
  const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (before.nlink > 1n) throw new Error(`Cannot format a file with multiple hard links: ${path}`);
    if (readRegularDescriptor(fd, path) !== original) throw changedWhileFormatting();
    const temporary = join(dirname(path), `.spindle-format-${randomUUID()}.tmp`);
    const staged = openSync(temporary, 'wx', 0o600);
    try {
      try {
        const bytes = Buffer.from(formatted, 'utf8');
        let offset = 0;
        while (offset < bytes.length) {
          const written = writeSync(staged, bytes, offset, bytes.length - offset, offset);
          if (written === 0) throw new Error('Could not finish writing formatted text');
          offset += written;
        }
        preserveMetadata(fd, staged, before);
      } finally {
        closeSync(staged);
      }
      const named = statSync(path, { bigint: true });
      if (before.dev !== named.dev || before.ino !== named.ino
        || before.nlink !== named.nlink || before.mtimeNs !== named.mtimeNs || before.ctimeNs !== named.ctimeNs
        || realpathSync.native(path) !== path) throw changedWhileFormatting();
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

function preserveMetadata(source: number, target: number, original: BigIntStats): void {
  const mode = original.mode & 0o7777n;
  const staged = fstatSync(target, { bigint: true });
  if (process.platform !== 'win32' && (original.uid !== staged.uid || original.gid !== staged.gid)) {
    fchownSync(target, Number(original.uid), Number(original.gid));
  }
  if (process.platform === 'linux') preserveLinuxAttributes(source, target);
  fchmodSync(target, Number(mode));
  if (process.platform === 'win32') return;
  // chmod can succeed while silently clearing setgid.
  const final = fstatSync(target, { bigint: true });
  if (final.uid !== original.uid || final.gid !== original.gid || (final.mode & 0o7777n) !== mode) {
    throw new Error('Cannot preserve file ownership and permissions');
  }
}

function changedWhileFormatting(): Error {
  return new Error('File changed while formatting. Run the formatter again.');
}
