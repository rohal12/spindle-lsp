import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { buildSync } from 'esbuild';
import { resolve } from 'node:path';
import { Parameters } from '../../src/core/parsing/parameter-validator.js';
import { lexArguments } from '../../src/core/parsing/argument-lexer.js';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

let runner: string;
beforeAll(() => {
  // Keep any heap exhaustion in a disposable process, never in the test runner.
  runner = buildSync({
    stdin: {
      contents: `
        import { Parameters } from './src/core/parsing/parameter-validator.js';
        import { lexArguments } from './src/core/parsing/argument-lexer.js';
        const { schema, count } = JSON.parse(process.argv[2]);
        const args = lexArguments(Array(count).fill('"Missing"').join(' '));
        try {
          const result = new Parameters([schema]).validate(args, { passages: new Set(['Start']) });
          console.log(JSON.stringify({ completed: true, errors: result.errors }));
        } catch (error) {
          if (!/Validation .*limit exceeded/.test(error.message)) throw error;
          console.log(JSON.stringify({ limited: true }));
        }
      `,
      resolveDir: resolve(import.meta.dirname, '../..'),
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  }).outputFiles[0].text;
});

describe('configured parameter validation resource bounds (#383)', () => {
  it.each(['string', 'passage'])('bounds chained %s repetitions in a small heap', type => {
    const child = spawnSync(process.execPath, [
      '--max-old-space-size=128', '-',
      JSON.stringify({ schema: Array(20).fill(`...${type}`).join(' &+ '), count: 800 }),
    ], { input: runner, encoding: 'utf8', timeout: 10_000, maxBuffer: 32_768 });
    expect(child.error).toBeUndefined();
    expect(child.signal, child.stderr).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    const output = JSON.parse(child.stdout);
    expect(output.limited || (output.completed && output.errors.length === 0)).toBe(true);
  });

  it('accounts for copied warning payloads before retaining them', () => {
    const child = spawnSync(process.execPath, [
      '--max-old-space-size=128', '-',
      JSON.stringify({ schema: '...passage', count: 1500 }),
    ], { input: runner, encoding: 'utf8', timeout: 10_000, maxBuffer: 32_768 });
    expect(child.error).toBeUndefined();
    expect(child.signal, child.stderr).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ limited: true });
  });

  it('preserves backtracking and preferred warnings across overlapping repeated groups', () => {
    const result = new Parameters(['...(passage | (string &+ string)) &+ ...string &+ number']).validate(
      lexArguments('"MissingA" "MissingB" "MissingC" 1'), { passages: new Set(['Start']) },
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings.map(warning => warning.argIndex)).toEqual([0, 1, 2]);
  });

  it('reports a bounded validation failure without losing independent call diagnostics', () => {
    const workspace = new WorkspaceModel();
    const uri = 'file:///validation-memory.tw';
    const large = `{expensive ${Array(800).fill('"x"').join(' ')}}`;
    workspace.initialize(new Map([[uri, `:: Start\n{one "before"}\n${large}\n{one "after"}`]]));
    workspace.macros.loadConfig({
      expensive: { parameters: [Array(20).fill('...string').join(' &+ ')] },
      one: { parameters: ['number'] },
    });
    const errors = computeDiagnostics(uri, workspace).filter(diagnostic => diagnostic.code === 'SP109');
    expect(errors.map(diagnostic => diagnostic.range.start.line)).toEqual([1, 2, 3]);
    expect(errors[0].message).toBe('{one}: Argument is not a number');
    expect(errors[1].message).toContain('{expensive}: Unable to validate arguments:');
    expect(errors[2].message).toBe('{one}: Argument is not a number');
    workspace.dispose();
  });
});
