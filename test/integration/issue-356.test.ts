import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCheck } from '../../src/cli/check.js';
import { createBatchWorkspace } from '../../src/core/workspace/batch-workspace.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

let directory: string;
let files: string[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'spindle-issue-356-'));
  const project = join(directory, 'project');
  mkdirSync(join(project, '..drafts'), { recursive: true });
  for (const [root, macro, sourceMacro] of [
    [directory, 'outside', 'foreign'],
    [project, 'inside', 'local'],
  ]) {
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'spindle.config.json'), JSON.stringify({ macros: { [macro]: {} } }));
    writeFileSync(join(root, 'macros.js'), `Story.defineMacro({ name: "${sourceMacro}", render() { return null; } });`);
  }
  files = [join(project, 'main.tw'), join(project, '..drafts', 'other.tw')];
  writeFileSync(files[0], ':: StoryData\n{"format":"Spindle"}\n:: StoryVariables\n:: Start\n{inside}\n{outside}\n{local}\n{foreign}\n');
  writeFileSync(files[1], ':: Other\nHello\n');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe.each([false, true])('batch roots with reversed arguments: %s (#356)', reversed => {
  const expectedMessages = ['Unknown macro {outside}.', 'Unknown macro {foreign}.'];

  it('loads only the project config and macro sources into the batch workspace', async () => {
    const selected = reversed ? files.toReversed() : files;
    const contents = new Map(selected.map(file => [pathToFileURL(file).toString(), readFileSync(file, 'utf8')]));
    const workspace = await createBatchWorkspace(selected, contents);
    try {
      const diagnostics = [...contents.keys()].flatMap(uri => computeDiagnostics(uri, workspace));
      expect(diagnostics.map(diagnostic => diagnostic.code)).toEqual(['SP100', 'SP100']);
      expect(diagnostics.map(diagnostic => diagnostic.message)).toEqual(expectedMessages);
    } finally {
      workspace.dispose();
    }
  });

  it('checks explicitly selected hidden-directory files with the project config and macro sources', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { output.push(args.map(String).join(' ')); });
    expect(await runCheck(['--format', 'json', ...(reversed ? files.toReversed() : files)])).toBe(0);
    const result: { files: Array<{ diagnostics: Array<{ code: string; message: string }> }> } = JSON.parse(output.join('\n'));
    const diagnostics = result.files.flatMap(file => file.diagnostics);
    expect(diagnostics.map(diagnostic => diagnostic.code)).toEqual(['SP100', 'SP100']);
    expect(diagnostics.map(diagnostic => diagnostic.message)).toEqual(expectedMessages);
  });
});
