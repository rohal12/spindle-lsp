/** Validate every occurrence so a later option cannot hide an invalid value. */
export function positiveLineLength(value: string | undefined): number {
  const length = Number(value);
  if (!/^\d+$/.test(value ?? '') || !Number.isSafeInteger(length) || length < 1) {
    throw new Error('--max-line-length requires a positive integer');
  }
  return length;
}
