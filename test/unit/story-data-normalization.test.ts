import { afterEach, expect, it } from 'vitest';
import { parseTwee, StoryBuilder } from '@rohal12/twee-ts';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { readStoryData } from '../../src/core/workspace/story-data.js';
import { storyFormatOfTexts } from '../../src/core/workspace/story-format.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { computeRename } from '../../src/plugins/rename.js';

const uri = 'file:///story.tw';
const models: WorkspaceModel[] = [];
afterEach(() => models.splice(0).forEach(model => model.dispose()));
function workspace(text: string, trim?: boolean) {
  const model = new WorkspaceModel({ compilerProject: { root: '/', inputs: [], trim } });
  models.push(model);
  model.initialize(new Map([[uri, text]]));
  return model;
}
function metadata(text: string) {
  const builder = new StoryBuilder();
  for (const passage of parseTwee(text).passages) builder.add(passage, []);
  return builder.build().twine2;
}

const whitespace = [' \t', '\u00a0', '\u0085', '\u000b', '\u2028', '\u3000'];

it.each(whitespace)('reads compiler-normalized format and version surrounded by %j (#386)', space => {
  const body = `${space}{"format":"SugarCube","format-version":"0.1.0"}${space}`;
  const text = `:: StoryData\n${body}\n:: Start\nhello\n`;
  expect(metadata(text).format).toBe('SugarCube');
  expect(readStoryData(body)).toEqual(metadata(text));
  const model = workspace(text);
  expect(model.storyFormat).toBe('SugarCube');
  expect(model.isSpindleProject()).toBe(false);
  expect(storyFormatOfTexts([text])).toMatchObject({ name: 'SugarCube', isSpindle: false });
  expect(computeDiagnostics(uri, model)).toEqual([]);

  model.documents.update(uri, text.replace('SugarCube', 'Spindle'));
  expect(model.target).toMatchObject({ version: '0.1.0', supported: false, source: 'story-data' });
  expect(computeDiagnostics(uri, model).map(d => d.code)).toContain('SP001');
});

it.each(whitespace.flatMap(space => ['\n', '\r\n', '\r'].map(eol => ({ space, eol }))))(
  'renames the explicit entry while preserving whitespace $space and EOL $eol (#386)', ({ space, eol }) => {
    const text = `:: StoryData\n${space}{"format":"Spindle", "Start":"Hall", "note":"Hall"}${space}\n:: Hall\n[[Hall]]\n`.replaceAll('\n', eol);
    const model = workspace(text);
    const doc = TextDocument.create(uri, 'twee', 1, text);
    const edits = computeRename(uri, doc.positionAt(text.indexOf(':: Hall') + 4), 'Lobby', model).get(uri)!;
    const renamed = TextDocument.applyEdits(doc, edits);
    expect(renamed).toBe(text.replace('"Start":"Hall"', '"Start":"Lobby"').replace(':: Hall', ':: Lobby').replace('[[Hall]]', '[[Lobby]]'));
    expect(metadata(renamed).start).toBe('Lobby');
  },
);

it('inserts an implicit entry inside the original padded JSON object (#386)', () => {
  const text = ':: StoryData\n\u0085{ "format":"Spindle" }\u0085\n:: Start\nhello\n';
  const model = workspace(text);
  const doc = TextDocument.create(uri, 'twee', 1, text);
  const renamed = TextDocument.applyEdits(doc, computeRename(uri, { line: 2, character: 4 }, 'Hall', model).get(uri)!);
  expect(renamed).toBe(text.replace('{ ', '{"start":"Hall", ').replace(':: Start', ':: Hall'));
  expect(metadata(renamed).start).toBe('Hall');
});

it('retains the compiler rejection of passage-body FEFF and interior non-JSON whitespace (#386)', () => {
  for (const body of ['\ufeff{"format":"SugarCube"}\ufeff', '{\u00a0"format":"SugarCube"}']) {
    const text = `:: StoryData\n${body}\n:: Start\nhello\n`;
    expect(metadata(text).format).toBe('');
    expect(readStoryData(body)).toEqual(metadata(text));
    const model = workspace(text);
    expect(model.storyFormat).toBeUndefined();
    expect(computeDiagnostics(uri, model).map(d => d.code)).toContain('SP003');
    expect(() => computeRename(uri, { line: 2, character: 4 }, 'Hall', model)).toThrow('valid JSON object');
  }
});

it('uses the indexed compiler body when preserving an entry with trim disabled (#769)', () => {
  const text = ':: StoryData\n\u00a0{"format":"Spindle","start":"Hall"}\n:: Start\nHello\n:: Hall\nHall\n';
  const model = workspace(text, false);
  expect(() => computeRename(uri, { line: 4, character: 4 }, 'Lobby', model)).toThrow('valid JSON object');
  model.documents.update(uri, text.replace('\u00a0', ' '));
  const edits = computeRename(uri, { line: 4, character: 4 }, 'Lobby', model).get(uri)!;
  expect(edits).toContainEqual(expect.objectContaining({ newText: '"Lobby"' }));
});

it('only edits entry fields inside the compiler-accepted StoryData body', () => {
  const text = ':: Hall\nHello\n:: StoryData\n {"start":"Hall"}\n::\n{"start":"Hall"}\n';
  const model = workspace(text, false);
  const doc = TextDocument.create(uri, 'twee', 1, text);
  const edits = computeRename(uri, { line: 0, character: 4 }, 'Lobby', model).get(uri)!;
  expect(TextDocument.applyEdits(doc, edits)).toBe(
    ':: Lobby\nHello\n:: StoryData\n {"start":"Lobby"}\n::\n{"start":"Hall"}\n',
  );
});
