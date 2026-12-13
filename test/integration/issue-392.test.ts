import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildDist, type DistBuild } from './support/dist-build.js';

let dist: DistBuild;
beforeAll(() => { dist = buildDist(); });
afterAll(() => dist?.dispose());

it('escapes story links and decoded filenames in the bundled CLI (#392)', () => {
  const directory = mkdtempSync(join(tmpdir(), 'spindle-terminal-'));
  try {
    writeFileSync(join(directory, 'package.json'), '{}');
    const filename = 'story\x1b\x07.tw';
    const payload = '\x1b]52;c;YXR0YWNrZXI=\x07';
    writeFileSync(join(directory, filename), `:: StoryVariables\n:: Start\n[[Missing${payload}]]\n`);
    const run = (args: string[]) => spawnSync(process.execPath, [dist.executable, 'check', filename, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 20_000,
    });
    const pretty = run([]);
    expect(pretty.status, pretty.stderr).toBe(0);
    expect(pretty.stdout).toContain('story\\x1b\\x07.tw:');
    expect(pretty.stdout).toContain('[[Missing\\x1b]52;c;YXR0YWNrZXI=\\x07]]');
    expect(pretty.stdout).toContain('\x1b[33mwarning\x1b[0m');
    expect(pretty.stdout.replace(/\x1b\[\d+m/g, '').replaceAll('\n', '')).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    const json = run(['--format', 'json']);
    expect(json.status, json.stderr).toBe(0);
    const diagnostics = JSON.parse(json.stdout).files[0].diagnostics;
    expect(diagnostics.some((d: { code: string; message: string }) => d.code === 'SP300' && d.message.includes(payload))).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
