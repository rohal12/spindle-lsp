import { describe, expect, it } from 'vitest';

import { toJsonSafe } from '../../src/mcp/play/json-safe.js';

describe('toJsonSafe', () => {
  it('keeps plain JSON data as it is', () => {
    const data = { a: 1, b: 'x', c: [true, null], d: { e: 2 } };
    expect(toJsonSafe(data)).toEqual(data);
  });

  it('renders a Map as an object of its entries', () => {
    const key = { id: 1 };
    const map = new Map<unknown, unknown>([['sword', 1], [2, 'two'], [key, 'obj']]);
    expect(toJsonSafe(map)).toEqual({ sword: 1, '2': 'two', '{"id":1}': 'obj' });
  });

  it('merges Map keys that stringify alike, keeping the later value', () => {
    const map = new Map<unknown, unknown>([
      [1, 'number'],
      ['1', 'string'],
    ]);
    expect(toJsonSafe(map)).toEqual({ '1': 'string' });
  });

  it('renders a Set and a typed array as arrays', () => {
    expect(toJsonSafe(new Set(['a', new Set([1])]))).toEqual(['a', [1]]);
    expect(toJsonSafe(new Uint8Array([1, 2]))).toEqual([1, 2]);
  });

  it('renders a Date as an ISO string', () => {
    expect(toJsonSafe(new Date(0))).toBe('1970-01-01T00:00:00.000Z');
    expect(toJsonSafe(new Date(Number.NaN))).toBe('Invalid Date');
  });

  it('renders numbers JSON cannot hold, bigints and regexps as strings', () => {
    expect(toJsonSafe([Number.NaN, Infinity, 10n, /a+/g])).toEqual(['NaN', 'Infinity', '10', '/a+/g']);
  });

  it('marks a cycle but repeats a shared value', () => {
    const shared = { n: 1 };
    const node: Record<string, unknown> = { shared, again: shared };
    node.self = node;
    expect(toJsonSafe(node)).toEqual({ shared: { n: 1 }, again: { n: 1 }, self: '[circular]' });
  });

  it('leaves out undefined properties and nulls undefined array items, as JSON does', () => {
    expect(toJsonSafe({ a: undefined, b: [undefined] })).toEqual({ b: [null] });
  });

  it('round-trips through JSON.stringify unchanged', () => {
    const value = toJsonSafe({ m: new Map([['k', new Set([new Date(0)])]]) });
    expect(JSON.parse(JSON.stringify(value))).toEqual(value);
  });

  it.each([
    ['object', (node: unknown) => ({ a: node, b: node })],
    ['array', (node: unknown) => [node, node]],
    ['Map', (node: unknown) => new Map([['a', node], ['b', node]])],
    ['Set', (node: unknown) => new Set([{ child: node }, { child: node }])],
  ] as const)('bounds expanded %s graphs, including when used as Map keys', (_name, wrap) => {
    let graph: unknown = { v: 1 };
    for (let i = 0; i < 14; i++) graph = wrap(graph);
    expect(() => toJsonSafe(graph)).toThrow('JSON conversion limits');
    expect(() => toJsonSafe(new Map([[graph, 1]]))).toThrow('JSON conversion limits');
  });

  it('bounds repeated string values and JSON escaping', () => {
    expect(() => toJsonSafe(Array(20).fill('x'.repeat(100_000))))
      .toThrow('JSON conversion limits');
    expect(() => toJsonSafe('\u0000'.repeat(200_000))).toThrow('JSON conversion limits');
    expect(() => toJsonSafe({ ['x'.repeat(1_000_000)]: 1 }))
      .toThrow('JSON conversion limits');
  });

  it('bounds repeated escaping of nested object Map keys', () => {
    let key: unknown = { quote: '"' };
    for (let i = 0; i < 18; i++) key = new Map([[key, 0]]);
    expect(() => toJsonSafe(key)).toThrow('JSON conversion limits');
  });

  it('shares the conversion budget across separate Map keys', () => {
    const map = new Map(Array.from({ length: 100 }, (_, i) => [{ i, text: 'x'.repeat(10_000) }, i]));
    expect(() => toJsonSafe(map)).toThrow('JSON conversion limits');
  });

  it.each([
    ['array', Array(20_000).fill(null)],
    ['typed array', new Uint8Array(20_000)],
    ['Set', new Set(Array.from({ length: 20_000 }, (_, i) => i))],
    ['Map', new Map(Array.from({ length: 20_000 }, (_, i) => [i, null]))],
  ])('bounds wide %s values', (_name, value) => {
    expect(() => toJsonSafe(value)).toThrow('JSON conversion limits');
  });

  it('bounds deep values and starts each conversion with a fresh budget', () => {
    let deep: unknown = 0;
    for (let i = 0; i < 100; i++) deep = { child: deep };
    expect(() => toJsonSafe(deep)).toThrow('JSON conversion limits');
    expect(toJsonSafe({ answer: 42 })).toEqual({ answer: 42 });
  });
});
