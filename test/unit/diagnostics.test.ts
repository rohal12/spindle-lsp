import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeDiagnostics } from '../../src/plugins/diagnostics.js';
import { MacroRegistry } from '../../src/core/workspace/macro-registry.js';

const fixturesDir = join(import.meta.dirname, '..', 'fixtures');

function readFixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf-8');
}

function createWorkspaceFrom(...files: Array<{ name: string; content: string }>): WorkspaceModel {
  const model = new WorkspaceModel();
  const fileContents = new Map<string, string>();
  for (const f of files) {
    fileContents.set(`file:///${f.name}`, f.content);
  }
  model.initialize(fileContents);
  return model;
}

function createWorkspaceFromFixture(fixtureName: string): WorkspaceModel {
  const content = readFixture(fixtureName);
  return createWorkspaceFrom({ name: fixtureName, content });
}

describe('computeDiagnostics', () => {
  it('produces no error diagnostics for valid story', () => {
    const workspace = createWorkspaceFromFixture('valid-story.tw');
    const diags = computeDiagnostics('file:///valid-story.tw', workspace);
    const errors = diags.filter(d => d.severity === 'error');
    expect(errors).toHaveLength(0);
  });

  it('produces SP100 for undefined macro', () => {
    const workspace = createWorkspaceFromFixture('errors.tw');
    const diags = computeDiagnostics('file:///errors.tw', workspace);
    const sp100 = diags.filter(d => d.code === 'SP100');
    expect(sp100.length).toBeGreaterThan(0);
    expect(sp100[0].message).toContain('unknownMacro');
  });

  it('does not report identifiers inside object literal arguments as macros', () => {
    const text = [
      ':: StoryVariables',
      '$x = {}',
      '$y = {}',
      ':: Start',
      '{set $x = {a: 1}, $y = {toString}}',
    ].join('\n');
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    expect(diags.filter(d => d.code === 'SP100')).toHaveLength(0);
  });

  it('reports a widget invocation with an object literal over its whole range', () => {
    const widgetFile = ':: Widgets [widget]\n{widget "echo"}echo{/widget}';
    const storyFile = ':: Start\n{echo {a: 1}}';
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: widgetFile },
      { name: 'story.tw', content: storyFile },
    );
    const diags = computeDiagnostics('file:///story.tw', workspace);
    expect(diags.filter(d => d.code === 'SP100')).toHaveLength(0);
    const sp301 = diags.filter(d => d.code === 'SP301');
    expect(sp301).toHaveLength(1);
    expect(sp301[0].message).toContain('{echo} expects 0 argument(s)');
    expect(sp301[0].range).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 1, character: 13 },
    });
  });

  it('produces SP101 for unmatched container', () => {
    const workspace = createWorkspaceFromFixture('errors.tw');
    const diags = computeDiagnostics('file:///errors.tw', workspace);
    const sp101 = diags.filter(d => d.code === 'SP101');
    expect(sp101.length).toBeGreaterThan(0);
  });

  it('produces SP104 for illegal closing tag', () => {
    const text = `:: TestPassage\n{/set}`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp104 = diags.filter(d => d.code === 'SP104');
    expect(sp104.length).toBeGreaterThan(0);
    expect(sp104[0].message).toContain('set');
  });

  it('produces SP107 for invalid parent constraint', () => {
    const workspace = createWorkspaceFromFixture('errors.tw');
    const diags = computeDiagnostics('file:///errors.tw', workspace);
    const sp107 = diags.filter(d => d.code === 'SP107');
    expect(sp107.length).toBeGreaterThan(0);
    expect(sp107[0].message).toContain('option');
  });

  it('produces SP200 for undeclared variable with error severity', () => {
    const workspace = createWorkspaceFromFixture('variables.tw');
    const diags = computeDiagnostics('file:///variables.tw', workspace);
    const sp200 = diags.filter(d => d.code === 'SP200');
    expect(sp200.length).toBeGreaterThan(0);
    expect(sp200.some(d => d.message.includes('$unknown'))).toBe(true);
    expect(sp200[0].severity).toBe('error');
  });

  it('does not flag declared variables as SP200', () => {
    const workspace = createWorkspaceFromFixture('variables.tw');
    const diags = computeDiagnostics('file:///variables.tw', workspace);
    const sp200 = diags.filter(d => d.code === 'SP200');
    // $health is declared, should not appear
    expect(sp200.some(d => d.message.includes('$health'))).toBe(false);
  });

  it('produces SP202 when no StoryVariables passage exists', () => {
    const text = `:: Start\n{set $x = 1}`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp202 = diags.filter(d => d.code === 'SP202');
    expect(sp202.length).toBeGreaterThan(0);
    expect(sp202[0].severity).toBe('info');
  });

  it('produces SP300 for broken passage link', () => {
    const workspace = createWorkspaceFromFixture('errors.tw');
    const diags = computeDiagnostics('file:///errors.tw', workspace);
    const sp300 = diags.filter(d => d.code === 'SP300');
    expect(sp300.length).toBeGreaterThan(0);
    expect(sp300[0].message).toContain('NonExistent');
  });

  it('does not produce SP300 for valid passage links', () => {
    const workspace = createWorkspaceFromFixture('valid-story.tw');
    const diags = computeDiagnostics('file:///valid-story.tw', workspace);
    const sp300 = diags.filter(d => d.code === 'SP300');
    expect(sp300).toHaveLength(0);
  });

  it('produces SP301 for widget argument count mismatch', () => {
    const widgetFile = `:: Widgets [widget]\n{widget "greet" @name}\nHello {@name}\n{/widget}`;
    const storyFile = `:: Start\n{greet}`;
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: widgetFile },
      { name: 'story.tw', content: storyFile },
    );
    const diags = computeDiagnostics('file:///story.tw', workspace);
    const sp301 = diags.filter(d => d.code === 'SP301');
    expect(sp301.length).toBeGreaterThan(0);
  });

  it('recognizes widgets defined with quoted or bare names, and counts only their @ params', () => {
    const widgetFile = [
      ':: Widgets [widget]',
      "{widget 'hello' @name}Hello{/widget}",
      '{widget bye $who}Bye{/widget}',
      '{widget "temp" _name}Temp{/widget}',
    ].join('\n');
    // The runtime reads the parameters of a widget from the `@` names (parseWidgetDef): `$who` and `_name` are none
    const storyFile = ':: Start\n{hello "Sam"}\n{bye}\n{temp}\n{bye "Sam"}';
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: widgetFile },
      { name: 'story.tw', content: storyFile },
    );
    const diags = computeDiagnostics('file:///story.tw', workspace);
    expect(diags.filter(d => d.code === 'SP100')).toHaveLength(0);
    const sp301 = diags.filter(d => d.code === 'SP301');
    expect(sp301).toHaveLength(1);
    expect(sp301[0].range.start.line).toBe(4);
  });

  it('resolves widget invocations case-insensitively', () => {
    const widgetFile = ':: Widgets [widget]\n{widget "Hello" @name}Hello{/widget}';
    const storyFile = ':: Start\n{hello "Sam"}\n{HELLO}';
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: widgetFile },
      { name: 'story.tw', content: storyFile },
    );
    const diags = computeDiagnostics('file:///story.tw', workspace);
    expect(diags.filter(d => d.code === 'SP100')).toHaveLength(0);
    const sp301 = diags.filter(d => d.code === 'SP301');
    expect(sp301).toHaveLength(1);
    expect(sp301[0].range.start.line).toBe(2);
    const widgetDiags = computeDiagnostics('file:///widgets.tw', workspace);
    expect(widgetDiags.filter(d => d.code === 'SP303')).toHaveLength(0);
  });

  it('does not produce SP301 when widget arg count matches', () => {
    const widgetFile = `:: Widgets [widget]\n{widget "greet" @name}\nHello {@name}\n{/widget}`;
    const storyFile = `:: Start\n{greet "World"}`;
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: widgetFile },
      { name: 'story.tw', content: storyFile },
    );
    const diags = computeDiagnostics('file:///story.tw', workspace);
    const sp301 = diags.filter(d => d.code === 'SP301');
    expect(sp301).toHaveLength(0);
  });

  it('counts widget arguments the way Spindle splits them', () => {
    const widgetFile = ':: Widgets [widget]\n{widget "echo" @x}\n{@x}\n{/widget}\n{widget "pair" @a @b}{@a}{@b}{/widget}';
    const storyFile = [
      ':: Start',
      '{echo (1 + 2)}',
      '{echo [1, 2]}',
      '{echo $a + 1}',
      '{echo "Chapter " + $n}',
      '{pair $a, ($b, $c)}',
      '{pair "x" [1, 2]}',
      '{pair 1, Math.max(2, 3)}',
      '{echo $a, $b}',
      '{pair (1 + 2)}',
    ].join('\n');
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: widgetFile },
      { name: 'story.tw', content: storyFile },
    );
    const sp301 = computeDiagnostics('file:///story.tw', workspace).filter(d => d.code === 'SP301');
    expect(sp301.map(d => [d.range.start.line, d.message])).toEqual([
      [8, 'Widget {echo} expects 1 argument(s), got 2'],
      [9, 'Widget {pair} expects 2 argument(s), got 1'],
    ]);
  });

  it('diagnostics have correct severity from getSeverity', () => {
    const workspace = createWorkspaceFromFixture('errors.tw');
    const diags = computeDiagnostics('file:///errors.tw', workspace);
    for (const d of diags) {
      if (d.code === 'SP100') expect(d.severity).toBe('warning');
      if (d.code === 'SP101') expect(d.severity).toBe('error');
      if (d.code === 'SP104') expect(d.severity).toBe('error');
      if (d.code === 'SP107') expect(d.severity).toBe('error');
    }
  });

  it('diagnostics have source set to "spindle"', () => {
    const workspace = createWorkspaceFromFixture('errors.tw');
    const diags = computeDiagnostics('file:///errors.tw', workspace);
    for (const d of diags) {
      expect(d.source).toBe('spindle');
    }
  });

  it('produces SP114 for too many children', () => {
    const text = `:: TestPassage
{if $x}
{else}
{else}
{/if}`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp114 = diags.filter(d => d.code === 'SP114');
    expect(sp114.length).toBeGreaterThan(0);
    expect(sp114[0].message).toContain('else');
  });

  it('produces SP115 for too few children', () => {
    // switch requires at least 1 case child
    const text = `:: TestPassage
{switch $x}
plain text only
{/switch}`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp115 = diags.filter(d => d.code === 'SP115');
    expect(sp115.length).toBeGreaterThan(0);
    expect(sp115[0].message).toContain('case');
  });

  it('produces SP203 for undeclared transient variable', () => {
    const text = `:: StoryTransients\n%known = 1\n\n:: Start\n{set %unknown = 1}`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp203 = diags.filter(d => d.code === 'SP203');
    expect(sp203.length).toBeGreaterThan(0);
    expect(sp203[0].message).toContain('%unknown');
  });

  it('does not flag declared transient variables as SP203', () => {
    const text = `:: StoryTransients\n%npcList = []\n\n:: Start\n{set %npcList = [1]}`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp203 = diags.filter(d => d.code === 'SP203');
    expect(sp203).toHaveLength(0);
  });

  // Spindle 0.59 accepts a null default (type null: it may hold anything later), so SP204 is gone
  it('accepts a null value in StoryVariables', () => {
    const text = `:: StoryVariables\n$health = 100\n$bad = null\n$nested = { x: null }\n\n:: Start\nHello`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    expect(diags.filter(d => d.code === 'SP204' || d.code === 'SP207')).toEqual([]);
  });

  it('accepts a null value in StoryTransients', () => {
    const text = `:: StoryTransients\n%ok = 0\n%bad = null\n\n:: Start\nHello`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    expect(diags.filter(d => d.code === 'SP204' || d.code === 'SP207')).toEqual([]);
  });

  it('does not produce SP200 for variable declared as null', () => {
    const text = `:: StoryVariables\n$bad = null\n\n:: Start\n{set $bad = 1}`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp200 = diags.filter(d => d.code === 'SP200');
    expect(sp200).toHaveLength(0);
    expect(diags.filter(d => d.code === 'SP204')).toHaveLength(0);
  });

  it('does not produce SP204 for valid default values', () => {
    const text = `:: StoryVariables\n$a = 0\n$b = ""\n$c = false\n\n:: Start\nHello`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp204 = diags.filter(d => d.code === 'SP204');
    expect(sp204).toHaveLength(0);
  });

  it('does not produce SP203 when no StoryTransients passage exists', () => {
    const text = `:: Start\n{set %whatever = 1}`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', workspace);
    const sp203 = diags.filter(d => d.code === 'SP203');
    expect(sp203).toHaveLength(0);
  });

  it('handles multi-file workspace', () => {
    const file1 = `:: StoryVariables\n$x = 1\n\n:: Start\n[[Page2]]\n`;
    const file2 = `:: Page2\nHello\n`;
    const workspace = createWorkspaceFrom(
      { name: 'file1.tw', content: file1 },
      { name: 'file2.tw', content: file2 },
    );
    const diags1 = computeDiagnostics('file:///file1.tw', workspace);
    const sp300 = diags1.filter(d => d.code === 'SP300');
    // Page2 exists in file2, so no broken link
    expect(sp300).toHaveLength(0);
  });

  it('produces SP108 when a configured macro expects no arguments but receives some', () => {
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: ':: TestPassage\n{ban "extra"}\n{ban}' });
    workspace.macros.loadSupplements({ ban: { name: 'ban', parameters: [] } });
    const sp108 = computeDiagnostics('file:///test.tw', workspace).filter(d => d.code === 'SP108');
    expect(sp108.map(d => d.range.start.line)).toEqual([1]);
  });

  it('leaves the arguments of the macros Spindle defines to the tooling API', () => {
    // {else} takes no arguments in the LSP's own schema, but the runtime ignores them
    const text = ':: StoryVariables\n$x = 1\n\n:: TestPassage\n{if $x}ok{else "extra"}{/if}';
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    const argumentCodes = ['SP108', 'SP109', 'SP110', 'SP111'];
    expect(computeDiagnostics('file:///test.tw', workspace).filter(d => argumentCodes.includes(d.code))).toEqual([]);
  });
});

describe('error handling', () => {
  it('handles malformed input gracefully', () => {
    for (const body of ['{{{unclosed', '{{{{{{{{{{foo}}}}}}}}}}', '   \n\n\t  ', '[[', '<', '{/', '{$', '<div class="']) {
      const workspace = createWorkspaceFrom({ name: 'bad.tw', content: `:: Start\n${body}` });
      expect(() => computeDiagnostics('file:///bad.tw', workspace), body).not.toThrow();
    }
  });

  it('handles empty document', () => {
    const workspace = createWorkspaceFrom({ name: 'empty.tw', content: '' });
    const diags = computeDiagnostics('file:///empty.tw', workspace);
    expect(diags).toHaveLength(0);
  });

  it('handles document with no passages', () => {
    const workspace = createWorkspaceFrom({ name: 'nopsg.tw', content: 'just plain text' });
    const diags = computeDiagnostics('file:///nopsg.tw', workspace);
    expect(diags).toHaveLength(0);
  });

  it('handles document not in workspace', () => {
    const workspace = createWorkspaceFrom({ name: 'a.tw', content: ':: Start\nhi' });
    const diags = computeDiagnostics('file:///nonexistent.tw', workspace);
    expect(diags).toHaveLength(0);
  });

  it('handles very long lines without crashing', () => {
    const longLine = 'a'.repeat(10000);
    const text = `:: Start\n${longLine}`;
    const workspace = createWorkspaceFrom({ name: 'long.tw', content: text });
    expect(() => computeDiagnostics('file:///long.tw', workspace)).not.toThrow();
  });

  it('handles document with many macros', () => {
    const lines = [':: Start'];
    for (let i = 0; i < 100; i++) {
      lines.push(`{set $x${i} = ${i}}`);
    }
    const text = lines.join('\n');
    const workspace = createWorkspaceFrom({ name: 'many.tw', content: text });
    expect(() => computeDiagnostics('file:///many.tw', workspace)).not.toThrow();
  });

  it('MacroRegistry.loadBuiltins gracefully handles missing package', () => {
    const registry = new MacroRegistry();
    expect(() => registry.loadBuiltins()).not.toThrow();
    // Should still be functional (empty or with builtins from the package if available)
    expect(registry.getAllMacros()).toBeDefined();
  });
});

describe('SP205: temporary assigned inside {for}', () => {
  function sp205(text: string) {
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    return computeDiagnostics('file:///test.tw', workspace).filter(d => d.code === 'SP205');
  }

  it.each([
    ['write-array-pattern', '{set [_x] = [2]}'],
    ['write-object-pattern', '{set ({a: _x} = {a: 2})}'],
    ['write-nested-pattern', '{set ({a: [_x]} = {a: [2]})}'],
    ['write-rest-pattern', '{set [_other, ..._x] = [1, 2]}'],
    ['write-default-target', '{set [_x = 2] = []}'],
    ['write-object-rest', '{set ({a: _other, ..._x} = {a: 1, b: 2})}'],
    ['comment', '<!-- _x -->'],
    ['string', '{print "_x"}'],
    ['regex', '{print /_x/.test("x")}'],
    ['template-text', '{print `_x`}'],
    ['prose', 'plain _x text'],
  ])('TEMP-LOOP/%s excludes non-reads (#107)', (_name, body) => {
    const text = `:: StoryVariables\n:: Start\n{for @n of [1,2]}{set _x = @n}${body}{/for}`;
    expect(sp205(text)).toEqual([]);
  });

  it.each([
    ['default-read', '{set [_other = _x] = []}'],
    ['nested-default-read', '{set ({a: [_other = _x]} = {a: []})}'],
    ['computed-key-read', '{set ({[_x]: _other} = {})}'],
    ['self-default-read', '{set [_x = _x + 1] = []}'],
    ['member-read', '{set _x.field = 2}'],
    ['compound-read', '{set _x += 1}'],
    ['update-read', '{set _x++}'],
    ['display-read', '{_x}'],
    ['template-read', '{print `${_x}`}'],
    ['quoted-code-read', '{watch "true" run "console.log(\\"ok\\", _x)"}'],
  ])('TEMP-LOOP/%s retains executable reads and source ranges (#107)', (_name, body) => {
    const text = `:: StoryVariables\r\n:: Start\r\n{for @n of [1,2]}{set _x = @n}${body}{/for}`;
    const diags = sp205(text);
    expect(diags).toHaveLength(1);
    expect(diags[0].range).toEqual({ start: { line: 2, character: 22 }, end: { line: 2, character: 24 } });
  });

  it('TEMP-LOOP/malformed-code keeps syntax diagnostics without speculative reads (#107)', () => {
    const text = ':: StoryVariables\n:: Start\n{for @n of [1,2]}{set _x = @n}{set [_x] =}{/for}';
    const model = createWorkspaceFrom({ name: 'test.tw', content: text });
    const diags = computeDiagnostics('file:///test.tw', model);
    expect(diags.filter(d => d.code === 'SP106')).not.toEqual([]);
    expect(diags.filter(d => d.code === 'SP205')).toEqual([]);
  });

  it('flags {computed _x} inside {for} that is read in the loop body', () => {
    const diags = sp205([
      ':: Start',
      '{for @i of [1, 2, 3]}',
      '{computed _b = @i * 2}',
      '{_b}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(1);
    expect(diags[0].severity).toBe('warning');
    expect(diags[0].message).toContain("'_b'");
    expect(diags[0].message).toContain("'@b'");
    expect(diags[0].range).toEqual({
      start: { line: 2, character: 10 },
      end: { line: 2, character: 12 },
    });
  });

  it('flags {set _x} inside {for} nested in a widget and an {if}', () => {
    const diags = sp205([
      ':: Widgets [widget]',
      '{widget "ResourceCost" @costs @current}',
      '{set _keys = Object.keys(@costs)}',
      '{for @key of _keys}',
      '{if @key}',
      '{set _required = @costs[@key]}',
      '{set _have = @current[@key] ?? 0}',
      '<span class="{if _have < _required}insufficient{/if}">{_have}/{_required}</span>',
      '{/if}',
      '{/for}',
      '{/widget}',
    ].join('\n'));
    expect(diags.map(d => d.message.match(/'_(\w+)'/)![1])).toEqual(['required', 'have']);
    expect(diags[0].range.start).toEqual({ line: 5, character: 5 });
  });

  it('flags each temporary of a multi-assignment {set}', () => {
    const diags = sp205([
      ':: Start',
      '{for @item of $list}',
      '{set _a = @item.a, _b = @item.b}',
      '{_a} {_b}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(2);
    expect(diags[0].range.start.character).toBe(5);
    expect(diags[1].range.start.character).toBe(19);
  });

  it('flags a temporary assigned after an object literal in the same {set}', () => {
    const diags = sp205([
      ':: Start',
      '{for @item of $list}',
      '{set $o = {a: {b: 1}}, _t = @item}',
      '{_t}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(1);
    expect(diags[0].range).toEqual({
      start: { line: 2, character: 23 },
      end: { line: 2, character: 25 },
    });
  });

  it('flags a temporary read before its assignment (previous-item pattern)', () => {
    const diags = sp205([
      ':: Start',
      '{for @item of $list}',
      '{if @item.group !== _prev}<h3>{@item.group}</h3>{/if}',
      '{set _prev = @item.group}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(1);
  });

  it('does not flag @locals inside {for}', () => {
    const diags = sp205([
      ':: Start',
      '{for @i of [1, 2, 3]}',
      '{computed @b = @i * 2}',
      '{set @c = @b + 1}',
      '{@b} {@c}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });

  it('does not flag temporaries assigned outside any loop', () => {
    const diags = sp205([
      ':: Start',
      '{computed _total = $list.length}',
      '{set _label = "Items"}',
      '{for @item of $list}{_label}: {@item}{/for}',
      '{_total}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });

  it('does not flag a temporary that is only read after the loop', () => {
    const diags = sp205([
      ':: Start',
      '{for @item of $list}',
      '{if @item.broken}{set _anyBroken = true}{/if}',
      '{/for}',
      '{if _anyBroken}Something is broken.{/if}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });

  it('does not flag accumulators', () => {
    const diags = sp205([
      ':: Start',
      '{set _total = 0, _count = 0, _names = ""}',
      '{for @item of $list}',
      '{set _total = _total + @item.cost}',
      '{set _count += 1}',
      '{set _names = `${_names} ${@item.name}`}',
      'Running: {_total} {_count} {_names}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });

  it('does not flag assignments inside {link} or {button} bodies', () => {
    const diags = sp205([
      ':: Start',
      '{for @item of $list}',
      '{link "Pick"}{set _picked = @item}{/link}',
      '{button "Choose"}{set _chosen = @item}{/button}',
      '{if _picked === @item}picked{/if}{if _chosen === @item}chosen{/if}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });

  it('ignores temporaries inside strings and comparisons', () => {
    const diags = sp205([
      ':: Start',
      '{for @item of $list}',
      '{set $msg = "_x = 1"}',
      '{set $same = _y == @item}',
      '{computed @range = Array.from({length: 3}, (_, i) => i)}',
      '{_x} {_y}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });

  it('flags a temporary assigned in a nested loop and read in that loop', () => {
    const diags = sp205([
      ':: Start',
      '{for @row of $rows}',
      '{for @cell of @row}',
      '{computed _value = @cell * 2}{_value}',
      '{/for}',
      '{/for}',
    ].join('\n'));
    expect(diags).toHaveLength(1);
    expect(diags[0].range.start.line).toBe(3);
  });
});

describe('SP206: member access on an array variable', () => {
  function sp206(text: string) {
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    return computeDiagnostics('file:///test.tw', workspace).filter(d => d.code === 'SP206');
  }

  it('flags a non-array property on a variable declared as []', () => {
    const diags = sp206([
      ':: StoryVariables',
      '$flags = []',
      '',
      ':: Start',
      '{if $flags.discovered_corruption}Corrupted{/if}',
    ].join('\n'));
    expect(diags).toHaveLength(1);
    expect(diags[0].severity).toBe('warning');
    expect(diags[0].message).toContain('$flags.discovered_corruption');
    expect(diags[0].message).toContain('$flags.includes("discovered_corruption")');
    expect(diags[0].range).toEqual({
      start: { line: 4, character: 4 },
      end: { line: 4, character: 32 },
    });
  });

  it('allows assignments to a named property of an array (#334)', () => {
    const diags = sp206([
      ':: StoryVariables',
      '$seen = ["intro"]',
      '',
      ':: Start',
      '{set $seen.cave = true}',
    ].join('\n'));
    expect(diags).toEqual([]);
  });

  it('flags transient arrays declared in StoryTransients', () => {
    const diags = sp206([
      ':: StoryTransients',
      '%queue = [1, 2]',
      '',
      ':: Start',
      '{%queue.first}',
    ].join('\n'));
    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain('StoryTransients');
  });

  it('does not flag array methods and properties', () => {
    const diags = sp206([
      ':: StoryVariables',
      '$flags = []',
      '',
      ':: Start',
      '{if $flags.includes("x")}x{/if}',
      '{$flags.length}',
      '{print $flags.map(f => f.toUpperCase()).join(", ")}',
      '{print $flags.at(-1)}',
      '{print $flags.toSorted()}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });

  it('does not flag objects, strings or non-literal defaults', () => {
    const diags = sp206([
      ':: StoryVariables',
      '$pc = { name: "Hero", tags: [] }',
      '$label = "[x]"',
      '$count = [1, 2].length',
      '',
      ':: Start',
      '{$pc.name} {$pc.anything} {$label.foo} {$count.bar} {$pc.tags.foo}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });
});

describe('SP302: {include} of a [widget] passage', () => {
  const widgets = [
    ':: ActResist [widget nobr]',
    '{widget "ActResist"}You resist.{/widget}',
    '',
    ':: Helpers [widget]',
    '{widget "greet" @name}Hello {@name}{/widget}',
    '{widget "bye"}Bye{/widget}',
    '',
    ':: Normal',
    'Plain text.',
    '',
    ':: Effects [widget]',
    '{do}applyEffects();{/do}',
    '',
    ':: Bare [widget]',
    '{widget bareName}bare{/widget}',
  ].join('\n');

  function sp302(story: string) {
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: widgets },
      { name: 'story.tw', content: story },
    );
    return computeDiagnostics('file:///story.tw', workspace).filter(d => d.code === 'SP302');
  }

  it('flags a quoted include of a widget passage', () => {
    const diags = sp302(':: Start\n{include "Helpers"}');
    expect(diags).toHaveLength(1);
    expect(diags[0].severity).toBe('warning');
    expect(diags[0].message).toContain('"Helpers"');
    expect(diags[0].message).toContain('{greet}, {bye}');
  });

  it.each([100, 1000])('bounds %i repeated widget summaries without losing warnings or ranges (#359)', count => {
    const text = ':: StoryVariables\n:: W [widget]\n'
      + Array.from({ length: count }, (_, i) => `{widget "LongWidgetName${i}"}Hi{/widget}\n`).join('')
      + ':: Start\n' + '{include "W"}\n'.repeat(count);
    const workspace = createWorkspaceFrom({ name: 'story.tw', content: text });
    try {
      const all = computeDiagnostics('file:///story.tw', workspace);
      const warnings = all.filter(d => d.code === 'SP302');
      expect(warnings).toHaveLength(count);
      expect(all.filter(d => d.code === 'SP303')).toHaveLength(count);
      warnings.forEach((warning, i) => {
        expect(warning.range).toEqual({
          start: { line: count + 3 + i, character: 0 },
          end: { line: count + 3 + i, character: 13 },
        });
        expect(warning.message).toContain('{LongWidgetName0}');
        expect(warning.message).toContain(`${count - 5} more widgets`);
      });
      expect(JSON.stringify(all).length).toBeLessThan(count * 1200);
    } finally { workspace.dispose(); }
  });

  it('bounds even a single very long widget name in repeated include warnings (#359)', () => {
    const name = 'x'.repeat(30_000);
    const workspace = createWorkspaceFrom({ name: 'story.tw', content:
      `:: StoryVariables\n:: W [widget]\n{widget "${name}"}Hi{/widget}\n:: Start\n`
      + '{include "W"}\n'.repeat(100),
    });
    try {
      const all = computeDiagnostics('file:///story.tw', workspace);
      const warnings = all.filter(d => d.code === 'SP302');
      expect(warnings).toHaveLength(100);
      expect(warnings.every(d => d.message.length < 1000)).toBe(true);
      expect(JSON.stringify(all).length).toBeLessThan(250_000);
    } finally { workspace.dispose(); }
  });

  it('flags a single-quoted include with the inline flag after or before the name', () => {
    const diags = sp302(":: Start\n{include 'ActResist' inline}\n{include inline 'ActResist'}");
    expect(diags).toHaveLength(2);
    expect(diags[0].message).toContain('{ActResist}');
  });

  it('does not flag a bare word: with no quotes it is an expression, not a passage name', () => {
    // `{include ActResist}` throws a ReferenceError (Spindle reports unquoted-passage-name); there is no text fallback
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: widgets },
      { name: 'story.tw', content: ':: Start\n{include ActResist}\n{include ActResist inline}' },
    );
    const diags = computeDiagnostics('file:///story.tw', workspace);
    expect(diags.filter(d => d.code === 'SP302')).toEqual([]);
    expect(diags.filter(d => d.code === 'SP113')).toHaveLength(2);
  });

  it('flags widget passages whose definitions use a bare name', () => {
    const diags = sp302(':: Start\n{include "Bare"}');
    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain('{bareName}');
  });

  it('does not flag a [widget] passage that defines no widgets', () => {
    // Its content renders like any other passage's when included.
    const diags = sp302(':: Start\n{include "Effects"}');
    expect(diags).toHaveLength(0);
  });

  it('does not flag includes of ordinary, missing or dynamic passages', () => {
    const diags = sp302([
      ':: Start',
      '{include "Normal"}',
      '{include "Missing"}',
      '{include $encounter.prosePassage}',
      '{include _name}',
      '{include `${$prefix}Resist`}',
    ].join('\n'));
    expect(diags).toHaveLength(0);
  });
});

describe('SP303: unused widget', () => {
  it('reports a widget that is never invoked, as a hint on its definition', () => {
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: ':: W [widget]\n{widget "used"}u{/widget}\n{widget "unused"}x{/widget}' },
      { name: 'story.tw', content: ':: Start\n{used}' },
    );
    const diags = computeDiagnostics('file:///widgets.tw', workspace).filter(d => d.code === 'SP303');
    expect(diags).toHaveLength(1);
    expect(diags[0].severity).toBe('hint');
    expect(diags[0].message).toContain('"unused"');
    expect(diags[0].range.start).toEqual({ line: 2, character: 0 });

    const storyDiags = computeDiagnostics('file:///story.tw', workspace).filter(d => d.code === 'SP303');
    expect(storyDiags).toHaveLength(0);
  });

  it('counts case-insensitive, nested, prefixed and block invocations', () => {
    const workspace = createWorkspaceFrom(
      {
        name: 'widgets.tw',
        content: [
          ':: W [widget]',
          '{widget "Greet" @name}Hi {@name}{/widget}',
          '{widget "inner"}in{/widget}',
          '{widget "outer"}{inner}{/widget}',
          '{widget "Box"}<div>{@children}</div>{/widget}',
          '{widget "styled"}s{/widget}',
        ].join('\n'),
      },
      { name: 'story.tw', content: ':: Start\n{greet "x"} {outer} {Box}content{/Box} {.red styled}' },
    );
    const diags = computeDiagnostics('file:///widgets.tw', workspace).filter(d => d.code === 'SP303');
    expect(diags).toHaveLength(0);
  });

  it('does not count {include} of the widget passage as an invocation', () => {
    const workspace = createWorkspaceFrom(
      { name: 'widgets.tw', content: ':: ActKiss [widget]\n{widget "ActKiss"}kiss{/widget}' },
      { name: 'story.tw', content: ':: Start\n{include "ActKiss"}' },
    );
    const codes = [
      ...computeDiagnostics('file:///widgets.tw', workspace),
      ...computeDiagnostics('file:///story.tw', workspace),
    ].map(d => d.code);
    expect(codes).toContain('SP303');
    expect(codes).toContain('SP302');
  });
});

describe('SP200/SP203/SP206 in StoryInit, string interpolations and receivers (#62)', () => {
  const story = [
    ':: StoryVariables',
    '$x = 1',
    '$list = []',
    ':: StoryTransients',
    '%t = 0',
    ':: StoryInit',
    '{set $missingInit = 2} {set %initT = 1}',
    ':: Start',
    '{print `${$missingTemplate}`} {print `${%tplT}`}',
    '{textbox "$missingReceiver"}',
    '{print $missingCode}',
    'It costs $missingProse today.',
    '{print "costs $missingLiteral"} {print `${$list.nope}`}',
  ].join('\n');

  function diagnostics() {
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: story });
    return computeDiagnostics('file:///test.tw', workspace);
  }

  it('reports every undeclared $variable Spindle rejects at startup', () => {
    // Spindle validates the variables the code reads: prose and the text of a string are not code
    const sp200 = diagnostics().filter(d => d.code === 'SP200');
    expect(sp200.map(d => d.message)).toEqual([
      'Undeclared variable: $missingInit',
      'Undeclared variable: $missingTemplate',
      'Undeclared variable: $missingReceiver',
      'Undeclared variable: $missingCode',
    ]);
    expect(sp200.every(d => d.severity === 'error')).toBe(true);
  });

  it('reports undeclared transients in StoryInit and template interpolations', () => {
    const sp203 = diagnostics().filter(d => d.code === 'SP203');
    expect(sp203.map(d => d.message)).toEqual([
      'Undeclared transient: %initT',
      'Undeclared transient: %tplT',
    ]);
  });

  it('reports array member access inside a template interpolation', () => {
    const sp206 = diagnostics().filter(d => d.code === 'SP206');
    expect(sp206).toHaveLength(1);
    expect(sp206[0].message).toContain("'$list.nope'");
  });
});

describe('CSS-prefixed variable displays (#58)', () => {
  const uri = 'file:///test.tw';

  function diagnose(body: string) {
    const text = `:: StoryVariables\n$player = {}\n\n:: Start\n${body}\n`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    return computeDiagnostics(uri, workspace);
  }

  it('does not report {.hero-name $player.name} as an unrecognized macro', () => {
    expect(diagnose('{.hero-name $player.name}')).toEqual([]);
  });

  it.each([
    ['{#id $player}'],
    ['{.a.b#c _temp}'],
    ['{.cls @local}'],
    ['{.my-if $player}'],
    ['{.cls-link $player}'],
  ])('reports no macro diagnostics for %s', (body) => {
    expect(diagnose(body).filter(d => String(d.code).startsWith('SP1'))).toEqual([]);
  });

  it('reports SP200 for an undeclared variable in a prefixed display, like {$var}', () => {
    const plain = diagnose('{$undeclared}').filter(d => d.code === 'SP200');
    const prefixed = diagnose('{.hero-name $undeclared}').filter(d => d.code === 'SP200');
    expect(plain).toHaveLength(1);
    expect(prefixed).toHaveLength(1);
    expect(prefixed[0].message).toBe(plain[0].message);
    expect(prefixed[0].range).toEqual({
      start: { line: 4, character: 12 },
      end: { line: 4, character: 23 },
    });
  });
});

describe('SP201: field access on a primitive StoryVariables default', () => {
  const uri = 'file:///test.tw';

  function diagnose(body: string, vars = '$name = "Bob"\n$list = []\n$p = { hp: 1 }') {
    const text = `:: StoryVariables\n${vars}\n\n:: Start\n${body}\n`;
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: text });
    return computeDiagnostics(uri, workspace);
  }

  it('reports the field Spindle rejects at startup as an error (issue example)', () => {
    // `length` is a member of a string's wrapper, which Spindle allows; `nope` is not
    expect(diagnose('{print $name.length}').filter(d => d.code === 'SP201')).toEqual([]);
    const sp201 = diagnose('{print $name.nope}').filter(d => d.code === 'SP201');
    expect(sp201).toHaveLength(1);
    expect(sp201[0].severity).toBe('error');
    expect(sp201[0].message).toBe('Cannot access field "nope" on $name (type: string)');
    // The whole reference, as the tooling API reports it
    expect(sp201[0].range).toEqual({
      start: { line: 6, character: 7 },
      end: { line: 6, character: 17 },
    });
  });

  it('reports nested fields with the path Spindle names', () => {
    const sp201 = diagnose('{$p.hp.max}').filter(d => d.code === 'SP201');
    expect(sp201.map(d => d.message)).toEqual(['Cannot access field "max" on $p.hp (type: number)']);
  });

  it('reports nothing for valid paths, undeclared roots or untyped defaults', () => {
    const diags = diagnose('{$p.hp} {$p.extra.x} {$list.length} {$ghost.length} {$calc.x}', '$p = { hp: 1 }\n$list = []\n$calc = 2 * 3');
    expect(diags.filter(d => d.code === 'SP201')).toEqual([]);
    expect(diags.filter(d => d.code === 'SP200').map(d => d.message)).toEqual([
      'Undeclared variable: $ghost.length',
    ]);
  });

  it('never reports SP201 and SP206 for the same reference', () => {
    const diags = diagnose('{$list.nope} {$name.nope}');
    expect(diags.filter(d => d.code === 'SP206').map(d => d.message)).toEqual([
      expect.stringContaining("'$list.nope'"),
    ]);
    expect(diags.filter(d => d.code === 'SP201').map(d => d.message)).toEqual([
      expect.stringContaining('on $name (type: string)'),
    ]);
  });

  it('reports nothing without a StoryVariables passage', () => {
    const workspace = createWorkspaceFrom({ name: 'test.tw', content: ':: Start\n{$name.length}\n' });
    expect(computeDiagnostics(uri, workspace).filter(d => d.code === 'SP201')).toEqual([]);
  });
});

describe('computeDiagnostics for other story formats', () => {
  // A SugarCube passage: <</if>> reads as a stray closing tag (SP102) and
  // $gold as an undeclared variable in Spindle.
  const sugarcube = ':: Start\n<<if $gold > 5>>Rich<</if>>\n{nope}\n[[Missing]]\n';
  const storyData = (format: string) =>
    `:: StoryData\n{\n\t"ifid": "D674C58C-DEFA-4F70-B7A2-27742230C0FC",\n\t"format": "${format}"\n}\n`;

  it('reports nothing when StoryData names another format', () => {
    const workspace = createWorkspaceFrom(
      { name: 'StoryData.twee', content: storyData('SugarCube') },
      { name: 'Start.twee', content: sugarcube },
    );
    expect(computeDiagnostics('file:///Start.twee', workspace)).toEqual([]);
    expect(computeDiagnostics('file:///StoryData.twee', workspace)).toEqual([]);
    expect(computeDiagnostics('file:///Start.twee', workspace, { maxLineLength: 5 })).toEqual([]);
  });

  it('reports as before when StoryData names Spindle, in any casing', () => {
    for (const format of ['spindle', 'Spindle', ' SPINDLE ']) {
      const workspace = createWorkspaceFrom(
        { name: 'StoryData.twee', content: storyData(format) },
        { name: 'Start.twee', content: sugarcube },
      );
      const codes = computeDiagnostics('file:///Start.twee', workspace).map(d => d.code);
      expect(codes).toContain('SP100');
      expect(codes).toContain('SP300');
    }
  });

  it('reports as before when StoryData is missing, has no format or is not JSON', () => {
    for (const data of ['', ':: StoryData\n{"ifid": "X"}\n', ':: StoryData\n{"format": "SugarCube",}\n']) {
      const workspace = createWorkspaceFrom(
        { name: 'StoryData.twee', content: data },
        { name: 'Start.twee', content: sugarcube },
      );
      expect(computeDiagnostics('file:///Start.twee', workspace).map(d => d.code)).toContain('SP100');
    }
  });

  it('follows edits to StoryData', () => {
    const workspace = createWorkspaceFrom(
      { name: 'StoryData.twee', content: storyData('SugarCube') },
      { name: 'Start.twee', content: sugarcube },
    );
    workspace.documents.update('file:///StoryData.twee', storyData('spindle'));
    expect(computeDiagnostics('file:///Start.twee', workspace).map(d => d.code)).toContain('SP100');
    workspace.documents.update('file:///StoryData.twee', storyData('Harlowe'));
    expect(computeDiagnostics('file:///Start.twee', workspace)).toEqual([]);
  });
});
