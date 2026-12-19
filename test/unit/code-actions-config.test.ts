import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as regularFiles from '../../src/core/workspace/regular-files.js';
import * as yaml from 'yaml';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeCodeActions } from '../../src/plugins/code-actions.js';
import type { CodeAction } from '../../src/plugins/code-actions.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { parseConfig } from '../../src/core/workspace/config-loader.js';
import type { Position } from '../../src/core/types.js';

// Count real YAML parses without replacing their behavior (ESM exports cannot
// be reconfigured by spyOn).
vi.mock('yaml', async importOriginal => {
  const actual = await importOriginal<typeof import('yaml')>();
  return { ...actual, parseDocument: vi.fn(actual.parseDocument) };
});

/** Apply a code action's edits for `uri` to `text`, as an editor would. */
function applyEdits(text: string, action: CodeAction, uri: string): string {
  const offset = (p: Position) => {
    const lines = text.split('\n');
    let o = 0;
    for (let i = 0; i < p.line; i++) o += lines[i].length + 1;
    return o + p.character;
  };
  const edits = action.edits
    .filter(e => e.uri === uri)
    .map(e => ({ start: offset(e.range.start), end: offset(e.range.end), newText: e.newText }))
    .sort((a, b) => b.start - a.start);
  let result = text;
  for (const e of edits) result = result.slice(0, e.start) + e.newText + result.slice(e.end);
  return result;
}

describe('SP100 quick fix targets the project config', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'spindle-codeaction-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function sp100Action(
    macroName = 'nosuch',
    opts: { root?: string; docPath?: string; ws?: WorkspaceModel } = {},
  ): CodeAction | undefined {
    const docPath = opts.docPath ?? join(dir, 'story.tw');
    const docUri = pathToFileURL(docPath).toString();
    const ws = opts.ws ?? new WorkspaceModel();
    ws.initialize(new Map([[docUri, `:: Start\n{${macroName}}\n`]]));
    const diags = computeDiagnostics(docUri, ws).filter(d => d.code === 'SP100');
    expect(diags).toHaveLength(1);
    const actions = computeCodeActions(docUri, diags, ws, { workspaceRoot: 'root' in opts ? opts.root : dir });
    ws.dispose();
    return actions[0];
  }

  /** Write `content` to `name`, run the fix, apply it, and return the new text. */
  function fixConfig(name: string, content: string, macroName = 'nosuch'): string {
    const path = join(dir, name);
    writeFileSync(path, content);
    const action = sp100Action(macroName);
    expect(action).toBeDefined();
    expect(action!.createFile).toBeUndefined();
    expect(action!.title).toBe(`Add '${macroName}' to ${name}`);
    const uri = pathToFileURL(path).toString();
    expect(action!.edits.every(e => e.uri === uri)).toBe(true);
    return applyEdits(content, action!, uri);
  }

  const macrosOf = (text: string, format: 'yaml' | 'json') => parseConfig(text, format).macros;

  it.each([
    ['yaml', 'macros:\r\n  previous: {}\r\n'],
    ['yaml', 'macros: { previous: {} }\r\n'],
    ['json', '\uFEFF{\r\n  "macros": {"previous": {}}\r\n}\r\n'],
  ] as const)('preserves encoding and CRLF when applying a config edit (%s, #454 and #455)', (format, input) => {
    const updated = fixConfig(`spindle.config.${format}`, input);
    expect(macrosOf(updated, format)).toEqual({ previous: {}, nosuch: { description: '' } });
    expect(updated.startsWith('\uFEFF')).toBe(input.startsWith('\uFEFF'));
    expect(updated.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
  });

  it('creates spindle.config.yaml in the workspace root when no config exists', () => {
    const action = sp100Action();
    const uri = pathToFileURL(join(dir, 'spindle.config.yaml')).toString();
    expect(action).toMatchObject({ title: "Add 'nosuch' to spindle.config.yaml", createFile: uri });
    expect(action!.edits).toHaveLength(1);
    expect(action!.edits[0].range).toEqual({ start: { line: 0, character: 0 }, end: { line: 0, character: 0 } });
    const created = applyEdits('', action!, uri);
    expect(macrosOf(created, 'yaml')).toEqual({ nosuch: { description: '' } });
  });

  it('accepts the workspace root as a file URI', () => {
    const action = sp100Action('nosuch', { root: pathToFileURL(dir).toString() });
    expect(action!.createFile).toBe(pathToFileURL(join(dir, 'spindle.config.yaml')).toString());
  });

  it('appends to an existing macros mapping without touching other lines', () => {
    const original = [
      '# Project macros',
      'macros:',
      '  # first macro',
      '  foo:',
      '    description: "Foo"  # keep me',
      '    parameters: ["text"]',
      '',
      '  bar:',
      '    container: true',
      'enums:',
      '  mood: "happy|sad"',
      '',
    ].join('\n');
    const result = fixConfig('spindle.config.yaml', original);
    expect(macrosOf(result, 'yaml')).toEqual({
      foo: { description: 'Foo', parameters: ['text'] },
      bar: { container: true },
      nosuch: { description: '' },
    });
    expect(parseConfig(result, 'yaml').enums).toEqual({ mood: 'happy|sad' });
    // Original lines are preserved verbatim
    expect(result.split('\n').filter(l => !original.split('\n').includes(l)))
      .toEqual(['  nosuch:', '    description: ""']);
  });

  it('matches the existing indentation', () => {
    const result = fixConfig('spindle.config.yml', 'macros:\n    foo:\n        description: x\n');
    expect(result).toBe('macros:\n    foo:\n        description: x\n    nosuch:\n        description: ""\n');
  });

  it.each([
    ['block mapping', 'macros: *shared\n'],
    ['legacy mapping', 'spindle-0:\n  macros: *shared\n'],
  ])('preserves aliased macro definitions in a %s (#247)', (_label, mapping) => {
    const original = 'definitions: &shared\n'
      + '  existing: &metadata\n    description: Keep this macro\n'
      + '  another: *metadata\n'
      + mapping;
    const result = fixConfig('spindle.config.yaml', original);
    expect(macrosOf(result, 'yaml')).toEqual({
      existing: { description: 'Keep this macro' },
      another: { description: 'Keep this macro' },
      nosuch: { description: '' },
    });
    expect(parseYaml(result).definitions).toEqual(parseYaml(original).definitions);
  });

  it('offers no edit for a macro already defined through a YAML alias (#247)', () => {
    writeFileSync(join(dir, 'spindle.config.yaml'),
      'definitions: &shared\n  NoSuch: {}\nmacros: *shared\n');
    expect(sp100Action()).toBeUndefined();
  });

  it.each([
    ['a macros mapping', 'defaults: &settings\n  macros:\n    existing: {}\n'],
    ['an aliased macros mapping', 'definitions: &macros\n  existing: {}\ndefaults: &settings\n  macros: *macros\n'],
    ['an internally shared macros mapping', 'defaults: &settings\n  macros: &macros\n    existing: {}\n  other: *macros\n'],
    ['an internally aliased macros mapping', 'defaults: &settings\n  other: &macros\n    existing: {}\n  macros: *macros\n'],
    ['no macros mapping', 'defaults: &settings\n  enums:\n    mood: happy|sad\n'],
  ])('adds a macro through an aliased legacy wrapper with %s (#251)', (_label, definitions) => {
    const original = definitions + 'spindle-0: *settings\nother: *settings\n';
    const path = join(dir, 'spindle.config.yaml');
    writeFileSync(path, original);
    const ws = new WorkspaceModel();
    ws.macros.loadConfig(parseConfig(original, 'yaml').macros);
    const action = sp100Action('nosuch', { ws });
    expect(action!.title).toBe("Add 'nosuch' to spindle.config.yaml");
    const result = applyEdits(original, action!, pathToFileURL(path).toString());
    const before = parseYaml(original);
    const after = parseYaml(result);
    expect(macrosOf(result, 'yaml')).toEqual({ ...before.defaults.macros, nosuch: { description: '' } });
    expect(after.defaults).toEqual(before.defaults);
    expect(after.other).toEqual(before.other);
    expect(after['spindle-0'].enums).toEqual(before.defaults.enums);
    expect(after['spindle-0'].other).toEqual(before.defaults.other);
    expect(after.definitions).toEqual(before.definitions);
  });

  it('offers no edit for a macro already defined through an aliased legacy wrapper (#251)', () => {
    writeFileSync(join(dir, 'spindle.config.yaml'),
      'defaults: &settings\n  macros:\n    NoSuch: {}\nspindle-0: *settings\n');
    expect(sp100Action()).toBeUndefined();
  });

  it('handles a config without a trailing newline or with trailing comments', () => {
    expect(macrosOf(fixConfig('spindle.config.yaml', 'macros:\n  foo: {}'), 'yaml'))
      .toEqual({ foo: {}, nosuch: { description: '' } });
    expect(macrosOf(fixConfig('spindle.config.yaml', 'macros:\n  foo: {}\n  # end of macros\n\nenums: {}\n'), 'yaml'))
      .toEqual({ foo: {}, nosuch: { description: '' } });
  });

  it.each([
    ['no macros key', 'enums:\n  a: b\n'],
    ['an empty macros key', 'macros:\n'],
    ['a flow-style macros mapping', 'macros: {}\n'],
    ['an empty file', ''],
    ['only comments', '# nothing yet\n'],
  ])('produces valid YAML for %s', (_label, content) => {
    const result = fixConfig('spindle.config.yaml', content);
    expect(macrosOf(result, 'yaml')).toMatchObject({ nosuch: { description: '' } });
  });

  it('adds to a JSON config preserving its indentation', () => {
    const original = '{\n    "macros": {\n        "foo": { "parameters": [] }\n    }\n}\n';
    const result = fixConfig('spindle.config.json', original);
    expect(JSON.parse(result)).toEqual({ macros: { foo: { parameters: [] }, nosuch: { description: '' } } });
    expect(result).toContain('\n        "nosuch": {\n            "description": ""\n        }\n');
    expect(result.endsWith('}\n')).toBe(true);
  });

  it('adds a macros object to a JSON config without one', () => {
    const result = fixConfig('spindle.config.json', '{"enums": {}}');
    expect(JSON.parse(result)).toEqual({ enums: {}, macros: { nosuch: { description: '' } } });
  });

  it('writes into the spindle-0 section of legacy t3lt configs', () => {
    const yaml = fixConfig('t3lt.twee-config.yaml', 'spindle-0:\n  macros:\n    foo:\n      container: true\n');
    expect(macrosOf(yaml, 'yaml')).toEqual({ foo: { container: true }, nosuch: { description: '' } });

    rmSync(join(dir, 't3lt.twee-config.yaml'));
    const json = fixConfig('t3lt.twee-config.json', '{"spindle-0": {"enums": {}}}');
    expect(macrosOf(json, 'json')).toEqual({ nosuch: { description: '' } });
  });

  it('uses the config file the loader would pick', () => {
    writeFileSync(join(dir, 't3lt.twee-config.yaml'), 'macros: {}\n');
    writeFileSync(join(dir, 'spindle.config.json'), '{"macros": {}}\n');
    expect(sp100Action()!.title).toBe("Add 'nosuch' to spindle.config.json");
  });

  it('uses the unsaved editor contents of an open config', () => {
    const path = join(dir, 'spindle.config.yaml');
    const uri = pathToFileURL(path).toString();
    writeFileSync(path, 'macros:\n  ondisk: {}\n');
    const ws = new WorkspaceModel();
    ws.documents.open(uri, 'macros:\n  ondisk: {}\n  unsaved: {}\n');
    const action = sp100Action('nosuch', { ws });
    const result = applyEdits('macros:\n  ondisk: {}\n  unsaved: {}\n', action!, uri);
    expect(Object.keys(macrosOf(result, 'yaml'))).toEqual(['ondisk', 'unsaved', 'nosuch']);
    // the file on disk is never touched by computing the action
    expect(readFileSync(path, 'utf-8')).toBe('macros:\n  ondisk: {}\n');
  });

  it.each(['disk', 'buffer'])('prepares a populated YAML config once per request from %s (#311)', source => {
    const path = join(dir, 'spindle.config.yaml');
    const configUri = pathToFileURL(path).toString();
    const docUri = pathToFileURL(join(dir, 'story.tw')).toString();
    const entries = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`custom${i}`, { description: `Macro ${i}` }]));
    const original = yaml.stringify({ macros: entries });
    writeFileSync(path, source === 'disk' ? original : 'macros:\n  ondisk: {}\n');
    const ws = new WorkspaceModel();
    ws.macros.loadConfig(entries);
    ws.initialize(new Map([[docUri, ':: StoryVariables\n:: Start\n'
      + Array.from({ length: 32 }, (_, i) => `{undefinedmacro${i}}`).join(' ')]]));
    if (source === 'buffer') ws.documents.open(configUri, original);
    const diags = computeDiagnostics(docUri, ws).filter(d => d.code === 'SP100');
    expect(diags).toHaveLength(32);
    const reads = vi.spyOn(regularFiles, 'readRegularFile');
    const parses = vi.mocked(yaml.parseDocument);
    parses.mockClear();
    try {
      const actions = computeCodeActions(docUri, diags, ws, { workspaceRoot: dir });
      const readCount = reads.mock.calls.length;
      const parseCount = parses.mock.calls.length;
      expect(actions).toHaveLength(32);
      for (const [i, action] of actions.entries()) {
        expect(action.diagnostics).toEqual([diags[i]]);
        const fixed = parseYaml(applyEdits(original, action, configUri));
        expect(fixed.macros).toEqual({ ...entries, [`undefinedmacro${i}`]: { description: '' } });
      }
      expect(readCount).toBe(source === 'disk' ? 1 : 0);
      expect(parseCount).toBe(1);
      // Preparation belongs to the request; later buffer edits must be visible.
      ws.documents.open(configUri, 'macros:\n  edited: {}\n');
      const next = computeCodeActions(docUri, diags.slice(0, 1), ws, { workspaceRoot: dir });
      expect(parseYaml(applyEdits('macros:\n  edited: {}\n', next[0], configUri)).macros)
        .toEqual({ edited: {}, undefinedmacro0: { description: '' } });
    } finally {
      reads.mockRestore();
      parses.mockRestore();
      ws.dispose();
    }
  });

  it.each([
    ['yaml', 'macros: {}\n'],
    ['yaml', 'shared: &shared\n  existing: {}\nmacros: *shared\n'],
    ['yaml', 'defaults: &settings\n  macros: &macros\n    existing: {}\n  other: *macros\nspindle-0: *settings\n'],
    ['json', '{"spindle-0":{"macros":{"existing":{}}},"keep":true}'],
  ] as const)('keeps multiple %s config fixes independent against the original snapshot (#311)', (format, original) => {
    const path = join(dir, `spindle.config.${format}`);
    const configUri = pathToFileURL(path).toString();
    const docUri = pathToFileURL(join(dir, 'story.tw')).toString();
    writeFileSync(path, original);
    const ws = new WorkspaceModel();
    try {
      ws.initialize(new Map([[docUri, ':: StoryVariables\n:: Start\n{nosuchalpha} {nosuchbeta}']]));
      const diags = computeDiagnostics(docUri, ws).filter(d => d.code === 'SP100');
      const actions = computeCodeActions(docUri, diags, ws, { workspaceRoot: dir });
      expect(actions).toHaveLength(2);
      const before = parseYaml(original);
      for (const [i, name] of ['nosuchalpha', 'nosuchbeta'].entries()) {
        const fixed = parseYaml(applyEdits(original, actions[i], configUri));
        const target = before['spindle-0'] ?? before;
        expect(fixed).toEqual(before['spindle-0']
          ? { ...before, 'spindle-0': { ...target, macros: { ...target.macros, [name]: { description: '' } } } }
          : { ...before, macros: { ...target.macros, [name]: { description: '' } } });
      }
    } finally {
      ws.dispose();
    }
  });

  it.each(['disk', 'buffer'])('retains spelling fixes when a YAML alias in the %s cannot resolve (#265)', source => {
    const path = join(dir, 'spindle.config.yaml');
    const configUri = pathToFileURL(path).toString();
    const docUri = pathToFileURL(join(dir, 'story.tw')).toString();
    const invalid = 'macros: *unfinished\n';
    writeFileSync(path, source === 'disk' ? invalid : 'macros: {}\n');
    const ws = new WorkspaceModel();
    try {
      ws.initialize(new Map([[docUri, ':: StoryVariables\n:: Start\n{prnit}\n']]));
      if (source === 'buffer') ws.documents.open(configUri, invalid);
      const diags = computeDiagnostics(docUri, ws).filter(d => d.code === 'SP100');
      expect(diags).toHaveLength(1);
      const actions = computeCodeActions(docUri, diags, ws, { workspaceRoot: dir });
      expect(actions.map(action => action.title)).toEqual(["Change to '{print}'"]);
      expect(actions[0].edits).toMatchObject([{ uri: docUri, newText: 'print' }]);
      expect(readFileSync(path, 'utf8')).toBe(source === 'disk' ? invalid : 'macros: {}\n');
    } finally {
      ws.dispose();
    }
  });

  it('finds the nearest config above a deeply nested document when no workspace root is known (#407)', () => {
    writeFileSync(join(dir, 'spindle.config.yaml'), 'macros:\n  foo: {}\n');
    const nested = join(dir, ...Array(12).fill('chapter'));
    mkdirSync(nested, { recursive: true });
    const action = sp100Action('nosuch', { root: undefined, docPath: join(nested, 'one.tw') });
    expect(action!.createFile).toBeUndefined();
    expect(action!.edits[0].uri).toBe(pathToFileURL(join(dir, 'spindle.config.yaml')).toString());
  });

  it('offers no edit for an invalid config or an already configured macro', () => {
    writeFileSync(join(dir, 'spindle.config.yaml'), 'macros: [unclosed\n');
    expect(sp100Action()).toBeUndefined();
    writeFileSync(join(dir, 'spindle.config.yaml'), 'macros:\n  NoSuch: {}\n');
    expect(sp100Action()).toBeUndefined();
  });
});
