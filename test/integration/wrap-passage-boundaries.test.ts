import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseTwee } from '@rohal12/twee-ts';
import { openPlaySession, resolveStoryHtml } from '@rohal12/spindle/play';
import { formatDocument } from '../../src/plugins/format.js';
import { buildDist, type DistBuild } from './support/dist-build.js';

let dist: DistBuild;
let directory: string;
beforeAll(() => { dist = buildDist(); });
afterAll(() => dist?.dispose());
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'spindle-wrap-boundaries-'));
  writeFileSync(join(directory, 'package.json'), '{}');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

for (const entrypoint of ['api', 'cli']) {
  for (const width of [9, 80]) {
    it.each(['\n', '\r\n', '\r'].flatMap(eol =>
      [false, true].flatMap(existing => [':: Hacked', '::'].map(header => ({ eol, existing, header }))),
    ))(
      `preserves compiler passage identities with ${entrypoint}, width ${width}, EOL $eol, existing target $existing, continuation $header (#377)`, async ({ eol, existing, header }) => {
      const prose = (width === 9 ? 'aaaa bbbb' : 'word '.repeat(16).trim()) + ' ' + header;
      const source = [':: StoryVariables', ':: Start', prose, ...(existing ? [':: Hacked', 'Original'] : []), ''].join(eol);
      let output: string;
      if (entrypoint === 'api') output = await formatDocument(source, { maxLineLength: width });
      else {
        const file = join(directory, 'story.tw');
        writeFileSync(file, source);
        const result = spawnSync(process.execPath, [dist.executable, 'format', file, '--max-line-length', String(width)], {
          cwd: directory, encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(0);
        output = readFileSync(file, 'utf8');
      }
      const before = parseTwee(source).passages;
      const parsed = parseTwee(output);
      expect(parsed.diagnostics).toEqual([]);
      const after = parsed.passages;
      expect(after.map(p => p.name)).toEqual(before.map(p => p.name));
      expect(after.map(p => p.text.trim())).toEqual(before.map(p => p.text.trim()));
      expect(output).toContain(prose);
      expect(await formatDocument(output, { maxLineLength: width })).toBe(output);
    });
  }
}

it('still wraps ordinary prose and leaves escaped header text as prose (#377)', async () => {
  const source = ':: Start\naaaa bbbb cccc dddd\naaaa bbbb \\:: Hacked\n';
  const output = await formatDocument(source, { maxLineLength: 9 });
  expect(output).toContain('aaaa bbbb\ncccc dddd');
  expect(parseTwee(output).passages.map(p => p.name)).toEqual(['Start']);
});

it('preserves the public runtime output when wrapping could invent a passage (#377)', async () => {
  const file = join(directory, 'story.tw');
  const source = ':: StoryTitle\nWrapping\n:: StoryData\n'
    + '{"ifid":"7E95B777-0E72-4603-AA57-049388D05756","format":"Spindle"}\n'
    + ':: StoryVariables\n:: Start\naaaa bbbb :: Hacked\n:: Hacked\nOriginal\n';
  const observations = [];
  for (const text of [source, await formatDocument(source, { maxLineLength: 9 })]) {
    writeFileSync(file, text);
    const { html } = await resolveStoryHtml({ path: directory });
    const session = await openPlaySession({ html, trusted: true });
    try {
      const observation = await session.observe();
      expect(observation.errors).toEqual([]);
      observations.push(observation.text);
    } finally { await session.close(); }
  }
  expect(observations).toEqual(['aaaa bbbb :: Hacked', 'aaaa bbbb :: Hacked']);
});
