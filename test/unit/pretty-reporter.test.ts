import { expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { formatPretty } from '../../src/cli/reporters/pretty.js';
import type { Diagnostic } from '../../src/core/types.js';

it.each([
  ['\x1b]52;c;YXR0YWNrZXI=\x07', '\\x1b]52;c;YXR0YWNrZXI=\\x07'],
  ['\x1b[2J\r\n\t\b', '\\x1b[2J\\x0d\\x0a\\x09\\x08'],
  ['\x00\x7f\x85\x9b2J\x9d52;c;x\x9c', '\\x00\\x7f\\x85\\x9b2J\\x9d52;c;x\\x9c'],
  ['日本語 café 😀', '日本語 café 😀'],
])('escapes terminal controls in every diagnostic field: %j', (unsafe, visible) => {
  const diagnostic: Diagnostic = { code: `SP300${unsafe}`, severity: 'warning', message: `Missing ${unsafe}`,
    range: { start: { line: 2, character: 3 }, end: { line: 2, character: 4 } } };
  const before = structuredClone(diagnostic);
  for (const uri of [pathToFileURL(`/story${unsafe}.tw`).href, `untitled:story${unsafe}.tw`]) {
    const result = formatPretty([{ uri, diagnostics: [diagnostic] }]);
    expect(result).toContain(`story${visible}.tw:3:4`);
    expect(result).toContain(`Missing ${visible}`);
    expect(result).toContain(`SP300${visible}`);
    expect(result).toContain('\x1b[33mwarning\x1b[0m');
    expect(result).toContain('Found 1 problem (1 warning)');
    // Only intentional SGR color sequences and reporter line separators survive.
    expect(result.replace(/\x1b\[\d+m/g, '').replaceAll('\n', '')).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  }
  expect(diagnostic).toEqual(before);
});
