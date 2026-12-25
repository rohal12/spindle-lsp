import { createRequire as createNativeRequire } from 'node:module';
import { constants } from 'node:os';
import { getSystemErrorMessage } from 'node:util';

const requireNative = createNativeRequire(import.meta.url);
// Linux limits both a value and the complete list of names to 64 KiB.
const XATTR_LIMIT = 64 * 1024;
let attributes: ReturnType<typeof loadAttributes> | undefined;

function loadAttributes() {
  // Resolve libc's symbols from the process to support both glibc and musl.
  const koffi = requireNative('koffi') as typeof import('koffi');
  const libc = koffi.load(null);
  return {
    list: libc.func('intptr_t flistxattr(int, void *, size_t)'),
    get: libc.func('intptr_t fgetxattr(int, const void *, void *, size_t)'),
    set: libc.func('int fsetxattr(int, const void *, const void *, size_t, int)'),
    remove: libc.func('int fremovexattr(int, const void *)'),
    errno: koffi.errno,
  };
}

/** Copy Linux inode attributes, including the POSIX access ACL, by descriptor. */
export function preserveLinuxAttributes(source: number, target: number): void {
  const api = attributes ??= loadAttributes();
  const listBuffer = Buffer.alloc(XATTR_LIMIT);
  const valueBuffer = Buffer.alloc(XATTR_LIMIT);
  const previousValue = Buffer.alloc(XATTR_LIMIT);
  const unsupported = constants.errno.EOPNOTSUPP;

  function check(result: number, operation: string, ignoredErrno?: number): number {
    if (result >= 0) return result;
    const errno = api.errno();
    if (errno === ignoredErrno) return 0;
    throw new Error(`${operation}: ${getSystemErrorMessage(-errno)}`);
  }

  function names(fd: number): Map<string, Buffer> {
    const length = check(api.list(fd, listBuffer, listBuffer.length), 'Cannot list extended attributes', unsupported);
    const names = new Map<string, Buffer>();
    for (let start = 0; start < length;) {
      const end = listBuffer.indexOf(0, start) + 1;
      const name = Buffer.from(listBuffer.subarray(start, end));
      names.set(name.toString('hex'), name);
      start = end;
    }
    return names;
  }

  const original = names(source);
  const staged = names(target);
  // A replacement can inherit a default ACL or label from its directory.
  for (const [key, name] of staged) {
    if (!original.has(key)) check(api.remove(target, name), 'Cannot remove inherited extended attribute');
  }
  for (const [key, name] of original) {
    const length = check(api.get(source, name, valueBuffer, valueBuffer.length), 'Cannot read extended attribute');
    const value = valueBuffer.subarray(0, length);
    if (staged.has(key)) {
      const oldLength = check(api.get(target, name, previousValue, previousValue.length), 'Cannot read staged extended attribute');
      if (value.equals(previousValue.subarray(0, oldLength))) continue;
    }
    check(api.set(target, name, valueBuffer, length, 0), 'Cannot preserve extended attribute');
  }
}
