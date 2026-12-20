/**
 * A story value as plain JSON data. `spindle/play` returns variables as
 * structured clones, which JSON.stringify would render wrongly (a Map as `{}`,
 * a Set as `{}`) or not at all (a cycle throws). Maps become objects of their
 * entries, Sets and typed arrays arrays, ArrayBuffers and DataViews byte arrays,
 * Dates ISO strings, and a cycle the
 * string `"[circular]"`. As in JSON, an undefined property is left out and an
 * undefined array item becomes null.
 *
 * Map keys become strings (an object key its JSON), so keys that stringify
 * alike collide: `1` and `"1"` end up as one property, holding the later
 * entry's value.
 *
 * Conversion is limited to 10,000 expanded values, 64 levels and a shared
 * 1,000,000-character budget (including JSON escaping and overhead). Repeated
 * subgraphs and object Map keys spend the same budget. Exceeding it throws an
 * ordinary tool error before either conversion or subsequent JSON serialization
 * can expand a compact graph without bound. Depth also bounds pretty-printing.
 */
export function toJsonSafe(value: unknown): unknown {
  const ancestors = new Set<object>();
  let remainingValues = 10_000;
  let remainingCharacters = 1_000_000;

  function charge(characters: number): void {
    remainingCharacters -= characters;
    if (remainingCharacters < 0) tooLarge();
  }

  function string(text: string): string {
    // Check before stringify, which can multiply a string's size by six.
    if (text.length > remainingCharacters) tooLarge();
    charge(JSON.stringify(text).length);
    return text;
  }

  function convert(item: unknown, depth: number): unknown {
    if (--remainingValues < 0 || depth > 64) tooLarge();
    // Covers scalar JSON, delimiters and separators, conservatively.
    charge(32);
    if (item === undefined) return null;
    if (typeof item === 'string') return string(item);
    if (typeof item === 'bigint' || typeof item === 'symbol') return string(item.toString());
    if (typeof item === 'number') return Number.isFinite(item) ? item : string(String(item));
    if (typeof item !== 'object' || item === null) return item;
    if (item instanceof Date) {
      return string(Number.isNaN(item.getTime()) ? 'Invalid Date' : item.toISOString());
    }
    if (item instanceof RegExp) return string(String(item));
    if (ancestors.has(item)) return string('[circular]');
    ancestors.add(item);
    try {
      const next = (child: unknown) => convert(child, depth + 1);
      const sequence = item instanceof ArrayBuffer ? new Uint8Array(item)
        : item instanceof DataView ? new Uint8Array(item.buffer, item.byteOffset, item.byteLength)
        : item;
      if (Array.isArray(sequence) || sequence instanceof Set || ArrayBuffer.isView(sequence)) {
        const items: unknown[] = [];
        for (const child of sequence as Iterable<unknown>) items.push(next(child));
        return items;
      }
      const entries: [string, unknown][] = [];
      if (item instanceof Map) {
        for (const [key, child] of item) {
          const name = typeof key === 'object' && key !== null
            ? JSON.stringify(next(key)) : String(key);
          entries.push([string(name), next(child)]);
        }
      } else {
        if (item instanceof Error) return string(`${item.name}: ${item.message}`);
        for (const key in item) {
          if (!Object.hasOwn(item, key)) continue;
          const name = string(key);
          const child = (item as Record<string, unknown>)[key];
          if (child !== undefined) entries.push([name, next(child)]);
        }
      }
      return Object.fromEntries(entries);
    } finally {
      ancestors.delete(item);
    }
  }

  return convert(value, 0);
}

function tooLarge(): never {
  throw new Error('Play result exceeds JSON conversion limits; request fewer variables or smaller values.');
}
