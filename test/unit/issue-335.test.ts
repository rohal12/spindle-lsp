import { afterEach, expect, it } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));

it.each([100, 140_000])('retains all %i loop warnings and an independent structural error (#335)', count => {
  const source = ':: StoryVariables\n:: Start\n{for @i of [1,2]}{set '
    + Array(count).fill('_x = 0').join(',')
    + '}{_x}{/for}{switch 1}{case 1}a{default}b{default}c{/switch}';
  const model = new WorkspaceModel();
  models.push(model);
  model.initialize(new Map([[uri, source]]));
  const doc = TextDocument.create(uri, 'twee', 1, source);
  for (let check = 0; check < 2; check++) {
    const diagnostics = computeDiagnostics(uri, model);
    const warnings = diagnostics.filter(d => d.code === 'SP205');
    expect(warnings).toHaveLength(count);
    expect(doc.getText(warnings[0].range)).toBe('_x');
    expect(doc.getText(warnings.at(-1)!.range)).toBe('_x');
    expect(warnings.at(-1)!.range.start.character - warnings[0].range.start.character).toBe((count - 1) * 7);
    expect(diagnostics.filter(d => d.severity === 'error')).toEqual([
      expect.objectContaining({ code: 'SP114', message: 'Too many {default} in {switch} (max 1, found 2)' }),
    ]);
    expect(diagnostics).toHaveLength(count + 1);
  }
});
