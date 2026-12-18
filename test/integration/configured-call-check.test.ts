import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { checkProject } from '../../src/mcp/server.js';
import { buildDist, type DistBuild } from './support/dist-build.js';

let build: DistBuild;
const directories: string[] = [];
beforeAll(() => { build = buildDist(); });
afterAll(() => {
  build?.dispose();
  directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

function project(macros: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'spindle-configured-calls-'));
  directories.push(dir);
  writeFileSync(join(dir, 'spindle.config.json'), JSON.stringify({ macros }));
  return dir;
}

for (const count of [1998, 2000]) for (const invalidFirst of [false, true]) {
  it(`retains independent call errors with ${count} repeated arguments (invalid first: ${invalidFirst}, #269)`, async () => {
    const dir = project({ many: { parameters: ['...number'] }, one: { parameters: ['number'] } });
    const large = `{many ${Array(count).fill('1').join(' ')}}`;
    const invalid = '{one "wrong"}';
    const file = join(dir, 'story.tw');
    writeFileSync(file, ':: StoryVariables\n:: Start\n' + (invalidFirst ? invalid + '\n' + large : large + '\n' + invalid));
    const cli = spawnSync(process.execPath, [build.executable, 'check', file, '--format', 'json'], { cwd: dir, encoding: 'utf8' });
    expect(cli.stderr).toBe('');
    expect(cli.status).toBe(1);
    const cliErrors = JSON.parse(cli.stdout).files.flatMap((entry: { diagnostics: unknown[] }) => entry.diagnostics);
    const mcpErrors = (await checkProject('story.tw', undefined, dir)).results;
    for (const errors of [cliErrors, mcpErrors]) {
      expect(errors).toContainEqual(expect.objectContaining({ code: 'SP109', message: '{one}: Argument is not a number', severity: 'error' }));
      expect(errors.filter((d: { code: string }) => d.code === 'SP109')).toHaveLength(count === 2000 ? 2 : 1);
      if (count === 2000) expect(errors).toContainEqual(expect.objectContaining({ code: 'SP109', message: expect.stringContaining('{many}: Unable to validate arguments:') }));
    }
  });
}

it('reports an oversized call by itself instead of silently succeeding (#269)', async () => {
  const dir = project({ many: { parameters: ['...number'] } });
  const file = join(dir, 'story.tw');
  writeFileSync(file, `:: StoryVariables\n:: Start\n{many ${Array(2000).fill('1').join(' ')}}`);
  const cli = spawnSync(process.execPath, [build.executable, 'check', file, '--format', 'json'], { cwd: dir, encoding: 'utf8' });
  expect(cli.status).toBe(1);
  expect((await checkProject('story.tw', undefined, dir)).results).toContainEqual(expect.objectContaining({ code: 'SP109', severity: 'error' }));
});

it('accepts parent-owned clauses with configured same-named macros in CLI and MCP (#270)', async () => {
  const dir = project({ option: { parameters: ['number'] }, else: { parameters: ['number'] } });
  const file = join(dir, 'story.tw');
  const text = ':: StoryVariables\n$choice = "yes"\n:: Macros [script]\n'
    + 'Story.defineMacro({name:"option",render(){return "replacement";}});\n'
    + 'Story.defineMacro({name:"else",render(){return "replacement";}});\n:: Start\n'
    + '{listbox $choice}{option "yes"}{/listbox}\n{if false}no{else}yes{/if}';
  writeFileSync(file, text);
  const cli = spawnSync(process.execPath, [build.executable, 'check', file, '--format', 'json'], { cwd: dir, encoding: 'utf8' });
  expect(cli.status).toBe(0);
  expect(JSON.parse(cli.stdout)).toEqual({ files: [] });
  expect(await checkProject('story.tw', undefined, dir)).toEqual({ results: [] });
});

it('uses the nearest config for a deeply nested selection in CLI and MCP (#407)', async () => {
  const dir = project({ custom: { parameters: ['text'] } });
  const nearest = join(dir, 'chapters');
  const nested = join(nearest, ...Array(12).fill('section'));
  mkdirSync(nested, { recursive: true });
  const config = join(nearest, 'spindle.config.json');
  writeFileSync(config, JSON.stringify({ macros: { custom: { parameters: ['number'] } } }));
  writeFileSync(join(nearest, 'macros.js'), 'Story.defineMacro({name:"custom",render(){return null;}});');
  const file = join(nested, 'story.tw');
  writeFileSync(file, ':: StoryVariables\n:: Start\n{custom "wrong"}');

  const error = { code: 'SP109', message: '{custom}: Argument is not a number', severity: 'error' };
  const args = [build.executable, 'check', file, '--format', 'json'];
  const options = { cwd: dir, encoding: 'utf8' } as const;
  const explicit = spawnSync(process.execPath, [...args, '--config', config], options);
  const automatic = spawnSync(process.execPath, args, options);
  expect(explicit.status).toBe(1);
  expect(JSON.parse(explicit.stdout).files).toMatchObject([{ diagnostics: [error] }]);
  expect(automatic.status).toBe(explicit.status);
  expect(JSON.parse(automatic.stdout)).toEqual(JSON.parse(explicit.stdout));
  expect((await checkProject(file, undefined, dir)).results).toMatchObject([error]);
});

it.each([
  ['nested custom invocation', '{outer}<span>{OpTiOn}</span>{/outer}', 0],
  ['custom invocation in a nested macro', '{outer}{nobr}{option}{/nobr}{/outer}', 0],
  ['listbox values', '{listbox $choice}{option "yes"}{/listbox}', 0],
  ['cycle values', '{cycle $choice}{option "yes"}{/cycle}', 0],
  ['custom invocation outside its parent', '{option}', 1],
] as const)('checks %s through the built CLI and MCP (#363, #364)', async (_name, body, status) => {
  const dir = project({ option: { parents: ['outer'] } });
  const file = join(dir, 'story.tw');
  writeFileSync(file, ':: StoryVariables\r\n$choice = "yes"\r\n:: Macros [script]\r\n'
    + 'Story.defineMacro({name:"outer",block:true,render(props,ctx){return ctx.renderNodes(props.children);}});\r\n'
    + 'Story.defineMacro({name:"option",render(){return "Works";}});\r\n:: Start\r\n' + body);
  const cli = spawnSync(process.execPath, [build.executable, 'check', file, '--format', 'json'], { cwd: dir, encoding: 'utf8' });
  expect(cli.stderr).toBe('');
  expect(cli.status).toBe(status);
  const cliErrors = JSON.parse(cli.stdout).files.flatMap((entry: { diagnostics: unknown[] }) => entry.diagnostics);
  const mcpErrors = (await checkProject('story.tw', undefined, dir)).results;
  for (const errors of [cliErrors, mcpErrors]) {
    if (status === 0) expect(errors).toEqual([]);
    else expect(errors).toMatchObject([{ code: 'SP107', severity: 'error', message: 'Invalid: {option} can only be inside {outer}' }]);
  }
});
