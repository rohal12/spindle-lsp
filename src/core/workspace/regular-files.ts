import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { TextDecoder } from 'node:util';
import { preserveFileAttributes } from './file-attributes.js';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Only the C1 byte range differs from Latin-1. Use the WHATWG mapping even
// on Node builds whose TextDecoder treats the Windows-1252 label as Latin-1.
const windows1252C1 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
export type TextEncoding = 'utf8' | 'compiler' | 'compiler-unicode';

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
export function readRegularFile(path: string, inspectInvalidUtf8?: (bytes: Buffer) => void, encoding?: TextEncoding): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    return readRegularDescriptor(fd, path, inspectInvalidUtf8, encoding);
  } finally {
    closeSync(fd);
  }
}

function readRegularDescriptor(fd: number, path: string, inspectInvalidUtf8?: (bytes: Buffer) => void, encoding: TextEncoding = 'utf8'): string {
  if (!fstatSync(fd).isFile()) throw new Error(`Expected a regular file: ${path}`);
  const bytes = readFileSync(fd);
  let decoder = utf8;
  // Compiler-selected text sources can start with a UTF-16 BOM. Preserve the
  // decoded line endings for source positions and reject UTF-32 signatures.
  if (encoding !== 'utf8' && bytes.length >= 2) {
    const signature = bytes.length >= 4 ? bytes.readUInt32BE(0) : undefined;
    if (signature === 0xfffe0000 || signature === 0x0000feff) throw new Error(`Unsupported UTF-32 in ${path}`);
    const bom = bytes.readUInt16BE(0);
    if (bom === 0xfeff || bom === 0xfffe) {
      decoder = new TextDecoder(bom === 0xfeff ? 'utf-16be' : 'utf-16le', { fatal: true });
    }
  }
  try {
    return decoder.decode(bytes);
  } catch (error) {
    // Twee-ts uses Windows-1252 for malformed UTF-8 without a UTF-16 BOM.
    if (decoder === utf8 && encoding === 'compiler') {
      return bytes.toString('latin1').replace(/[\x80-\x9f]/g, byte => windows1252C1[byte.charCodeAt(0) - 0x80]);
    }
    if (decoder === utf8) inspectInvalidUtf8?.(bytes);
    throw new Error(`Invalid ${decoder.encoding.toUpperCase()} in ${path}`, { cause: error });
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
  if (process.platform === 'linux' || process.platform === 'darwin') preserveFileAttributes(source, target);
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
