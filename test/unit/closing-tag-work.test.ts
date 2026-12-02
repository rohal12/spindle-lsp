import { expect, it, vi } from 'vitest';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { computeCodeActions } from '../../src/plugins/code-actions.js';

const measured = vi.hoisted(() => ({ input: 0 }));

// Count input to the real public tokenizer without replacing its behavior.
vi.mock('@rohal12/spindle/tooling', async importOriginal => {
  const actual = await importOriginal<typeof import('@rohal12/spindle/tooling')>();
  return {
    ...actual,
    tokenizeMarkupTolerant: (...args: Parameters<typeof actual.tokenizeMarkupTolerant>) => {
      measured.input += args[0].length;
      return actual.tokenizeMarkupTolerant(...args);
    },
  };
});

it.each(['', '\\'])('shares closing-tag validation for repeated unclosed blocks ending in %j', tail => {
  const uri = 'file:///story.tw';
  const source = ':: StoryVariables\n:: Start\n' + '{if true}'.repeat(400) + tail;
  const workspace = new WorkspaceModel();
  try {
    workspace.initialize(new Map([[uri, source]]));
    measured.input = 0;
    const diagnostics = computeDiagnostics(uri, workspace).filter(d => d.code === 'SP101');
    expect(diagnostics).toHaveLength(400);
    expect(computeCodeActions(uri, diagnostics, workspace).length).toBeGreaterThan(0);
    expect(measured.input).toBeGreaterThan(0);
    expect(measured.input).toBeLessThan(source.length * 8);
  } finally { workspace.dispose(); }
});

it('bounds total quick-fix validation across distinct closers and passages without losing diagnostics', () => {
  const uri = 'file:///story.tw';
  const source = ':: StoryVariables\n' + Array.from({ length: 4 }, (_, passage) =>
    `:: P${passage}\n` + Array.from({ length: 400 }, (_, i) => `<x${i}>`).join(''),
  ).join('\n');
  const workspace = new WorkspaceModel();
  try {
    workspace.initialize(new Map([[uri, source]]));
    measured.input = 0;
    const diagnostics = computeDiagnostics(uri, workspace).filter(d => d.code === 'SP102');
    expect(diagnostics).toHaveLength(1600);
    expect(computeCodeActions(uri, diagnostics, workspace).length).toBeGreaterThan(0);
    expect(measured.input).toBeLessThan(1_100_000);
  } finally { workspace.dispose(); }
});
