import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
        if (process.platform === 'linux') preserveExtendedAttributes(fd, staged, path);
        fchmodSync(staged, Number(before.mode & 0o777n));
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

function preserveExtendedAttributes(source: number, target: number, path: string): void {
  // Both helpers use the opened inodes, even if either pathname has moved.
  const options: SpawnSyncOptionsWithStringEncoding = {
    stdio: ['ignore', 'ignore', 'pipe', source, target],
    encoding: 'utf8',
  };
  const copy = spawnSync('cp', ['--attributes-only', '--preserve=xattr', '--', '/proc/self/fd/3', '/proc/self/fd/4'], options);
  if (copy.status === 0) return;
  // Linux systems may ship a cp without xattr support or run without procfs.
  const fallback = spawnSync('python3', ['-I', '-c', `
import errno
import os
try:
    names = os.listxattr(3)
except OSError as error:
    if error.errno != errno.ENOTSUP:
        raise
    names = []
for name in names:
    os.setxattr(4, name, os.getxattr(3, name))
`], options);
  if (fallback.status === 0) return;
  const reasons = [copy, fallback].map(result =>
    result.error?.message ?? (result.stderr.trim() || result.signal || `exit status ${result.status}`));
  throw new Error(`Cannot preserve extended attributes of ${path} (cp: ${reasons[0]}; python3: ${reasons[1]})`);
}

function changedWhileFormatting(): Error {
  return new Error('File changed while formatting. Run the formatter again.');
}
