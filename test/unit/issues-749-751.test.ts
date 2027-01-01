import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { createBatchWorkspace } from '../../src/core/workspace/batch-workspace.js';
import { runCheck } from '../../src/cli/check.js';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { computeCodeActions } from '../../src/plugins/code-actions.js';

async function captureCheck(args: string[]): Promise<{ exitCode: number; output: string; errors: string }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => errors.push(a.map(String).join(' '));
  try {
    const exitCode = await runCheck(args);
    return { exitCode, output: logs.join('\n'), errors: errors.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

describe('issues #749 and #751', () => {
  it('does not let compiler-rejected StoryData hide fatal Twee errors (#749)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spindle-749-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{}');
      writeFileSync(join(dir, 'a.tw'), ':: StoryData\n{"format":"Spindle"}\n:: StoryVariables\n:: Start\nHello\n');
      writeFileSync(join(dir, 'b.tw'), ':: Broken ]\n:: StoryData\n{"format":"SugarCube"}\n');
      const a = join(dir, 'a.tw');
      const b = join(dir, 'b.tw');

      const ws = await createBatchWorkspace([a, b], new Map([
        [`file://${a}`, ':: StoryData\n{"format":"Spindle"}\n:: StoryVariables\n:: Start\nHello\n'],
        [`file://${b}`, ':: Broken ]\n:: StoryData\n{"format":"SugarCube"}\n'],
      ]), undefined, dir, {});
      try {
        expect(ws.isSpindleProject()).toBe(true);
        expect(ws.storyFormat).toBe('Spindle');
      } finally {
        ws.dispose();
      }

      const { exitCode, output, errors } = await captureCheck([a, b, '--format', 'json']);
      expect(exitCode).toBe(1);
      expect(errors).not.toContain('Skipped');
      const report = JSON.parse(output);
      expect(report.files.flatMap((file: { diagnostics: Array<{ code: string }> }) => file.diagnostics))
        .toEqual(expect.arrayContaining([expect.objectContaining({ code: 'SP002' })]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still skips Spindle diagnostics for a valid foreign-format project (#749)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spindle-749-foreign-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{}');
      const file = join(dir, 'story.tw');
      writeFileSync(file, ':: StoryData\n{"format":"SugarCube"}\n:: Start\n{if true}Hello{/if}\n');
      const { exitCode, output, errors } = await captureCheck([file, '--format', 'json']);
      expect(exitCode).toBe(0);
      expect(JSON.parse(output).files).toEqual([]);
      expect(errors).toContain('Skipped');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [':: Start\n{if true}\n{if true}\nHello\n', 'SP101', '{/if}'],
    [':: Start\n<div><div>Hello\n', 'SP102', '</div>'],
  ])('offers a single-closer fix only for the opener it repairs (%s) (#751)', (body, code, closer) => {
    const uri = 'file:///story.tw';
    const ws = new WorkspaceModel();
    try {
      ws.initialize(new Map([[uri, body]]));
      const diags = computeDiagnostics(uri, ws).filter(d => d.code === code);
      expect(diags).toHaveLength(2);
      const [outer, inner] = diags;
      expect(outer.range.start.line < inner.range.start.line
        || (outer.range.start.line === inner.range.start.line && outer.range.start.character < inner.range.start.character))
        .toBe(true);

      const actions = computeCodeActions(uri, diags, ws);
      expect(actions).toHaveLength(1);
      expect(actions[0].title).toBe(`Insert ${closer}`);
      expect(actions[0].diagnostics[0].range).toEqual(inner.range);

      const doc = TextDocument.create(uri, 'twee', 0, body);
      const fixed = TextDocument.applyEdits(doc, actions[0].edits);
      ws.documents.update(uri, fixed);
      const remaining = computeDiagnostics(uri, ws).filter(d => d.code === code);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].range).toEqual(outer.range);

      // Once the inner opener is closed, a single closer really does repair the outer one.
      const outerActions = computeCodeActions(uri, remaining, ws);
      expect(outerActions).toHaveLength(1);
      expect(outerActions[0].title).toBe(`Insert ${closer}`);
      expect(outerActions[0].diagnostics[0].range).toEqual(outer.range);
      const doc2 = TextDocument.create(uri, 'twee', 1, fixed);
      ws.documents.update(uri, TextDocument.applyEdits(doc2, outerActions[0].edits));
      expect(computeDiagnostics(uri, ws).filter(d => d.code === code)).toEqual([]);
    } finally {
      ws.dispose();
    }
  });
});
