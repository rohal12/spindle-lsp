import { describe, it, expect } from 'vitest';
import { formatDocument, formatRange } from '../../src/plugins/format.js';
import { parseCompilerTwee, parsePassageHeader } from '../../src/core/parsing/passage-parser.js';

it.each(['\n', '\r\n'])('formats selected passage separators and trailing blank lines (#453)', async eol => {
  const lines = ['::  Start', 'Text ', '   ', ':: Next', 'More ', ' \t '];
  for (const line of [2, 5]) {
    const result = await formatRange(lines.join(eol), {
      start: { line, character: 0 }, end: { line, character: 3 },
    });
    expect(result).toBe(lines.map((text, index) => line === index ? '' : text).join(eol));
  }
  expect(await formatRange(lines.join(eol), {
    start: { line: 2, character: 1 }, end: { line: 2, character: 3 },
  })).toBe(lines.join(eol));
});

it('preserves the UTF-8 BOM when trimming a selected blank first line', async () => {
  const text = '\uFEFF   \r\n:: Start\r\nText\r\n';
  const result = await formatRange(text, {
    start: { line: 0, character: 0 }, end: { line: 0, character: 4 },
  });
  expect(result).toBe('\uFEFF\r\n:: Start\r\nText\r\n');
});

it.each([
  ['Start', 'Text'],
  ['Draft [Twine.private]', 'Text'],
  ['Code [script]', 'const x = 1;'],
])('preserves a standalone U+FEFF in %s (#583)', async (header, content) => {
  const source = `:: ${header}\n${content}\n\uFEFF\n \u0085 \n:: Next\nMore\n`;
  const expected = parseCompilerTwee(source).passages[0].text;
  expect(expected).toBe(`${content}\n\uFEFF`);
  const formatted = await formatDocument(source);
  expect(parseCompilerTwee(formatted).passages[0].text).toBe(expected);
  expect(formatted).toContain('\uFEFF\n\n:: Next');

  const selected = await formatRange(source, {
    start: { line: 2, character: 0 }, end: { line: 4, character: 0 },
  });
  expect(selected).toBe(source.replace(' \u0085 ', ''));
  expect(parseCompilerTwee(selected).passages[0].text).toBe(expected);
});

it('formats either end of a line independently within the selection (#443)', async () => {
  const original = ':: Start\r\n{if true}\r\nLine \r\n{/if}\r\n';
  expect(await formatRange(original, {
    start: { line: 2, character: 4 }, end: { line: 2, character: 5 },
  })).toBe(original.replace('Line ', 'Line'));

  const underIndented = original.replace('Line ', ' Line ');
  expect(await formatRange(underIndented, {
    start: { line: 2, character: 0 }, end: { line: 2, character: 1 },
  })).toBe(original.replace('Line ', '  Line '));
});

describe('formatDocument', () => {
  // -- Existing behavior -------------------------------------------------

  it('indents content inside {if} by 2 spaces', async () => {
    const input = ':: Start\n{if $x}\n{set $y = 1}\n{/if}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[2]).toBe('  {set $y = 1}');
  });

  it('handles nested indentation (2 and 4 spaces)', async () => {
    const input = ':: Start\n{if $x}\n{for @item range $list}\n{set $y = 1}\n{/for}\n{/if}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[2]).toBe('  {for @item range $list}');
    expect(lines[3]).toBe('    {set $y = 1}');
    expect(lines[4]).toBe('  {/for}');
    expect(lines[5]).toBe('{/if}');
  });

  it('removes trailing whitespace from lines', async () => {
    const input = ':: Start   \nHello world   \n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[0]).toBe(':: Start');
    expect(lines[1]).toBe('Hello world');
  });

  it('ensures file ends with a single newline', async () => {
    const input = ':: Start\nHello world';
    const result = await formatDocument(input);
    expect(result.endsWith('\n')).toBe(true);
    expect(result.endsWith('\n\n')).toBe(false);
  });

  it('collapses multiple trailing newlines to one', async () => {
    const input = ':: Start\nHello world\n\n\n\n';
    const result = await formatDocument(input);
    expect(result).toBe(':: Start\nHello world\n');
  });

  it('normalizes passage headers with extra whitespace', async () => {
    const input = '::  Name  [tag]\nContent\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[0]).toBe(':: Name [tag]');
  });

  it('normalizes passage header with metadata braces', async () => {
    const input = '::  MyPassage  {"position": "100,200"}\nContent\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[0]).toBe(':: MyPassage {"position": "100,200"}');
  });

  it('keeps an escaped bracket in a passage name', async () => {
    const input = ':: A\\[B\ntext\n';
    const result = await formatDocument(input);
    const header = result.split('\n')[0];
    expect(header).toBe(':: A\\[B');
    expect(parsePassageHeader(header, 0)?.name).toBe('A[B');
  });

  it('keeps escaped braces in a passage name', async () => {
    const input = ':: A\\{B\\}\ntext\n';
    const result = await formatDocument(input);
    const header = result.split('\n')[0];
    expect(header).toBe(':: A\\{B\\}');
    expect(parsePassageHeader(header, 0)?.name).toBe('A{B}');
  });

  it('normalizes tags and metadata after a name with escaped brackets and braces', async () => {
    const input = '::  A\\[1\\] \\{x\\}  [tag]  {"position": "100,200"}\ntext\n';
    const result = await formatDocument(input);
    const header = result.split('\n')[0];
    expect(header).toBe(':: A\\[1\\] \\{x\\} [tag]  {"position": "100,200"}');
    const parsed = parsePassageHeader(header, 0);
    expect(parsed?.name).toBe('A[1] {x}');
    expect(parsed?.tags).toEqual(['tag']);
    expect(parsed?.meta).toEqual({ position: '100,200' });
  });

  it('formats a passage named with an escaped [script] as story markup', async () => {
    const input = ':: A\\[script\\]\n{if true}\nsome prose\n{/if}\n';
    expect(await formatDocument(input)).toBe(':: A\\[script\\]\n{if true}\n  some prose\n{/if}\n');
    const unclosed = ':: A\\[script]\n{if true}\nsome prose\n{/if}\n';
    expect(await formatDocument(unclosed)).toBe(':: A\\[script]\n{if true}\n  some prose\n{/if}\n');
  });

  it('returns already-formatted document unchanged', async () => {
    const input = ':: Start\n{if $x}\n  {set $y = 1}\n{/if}\n';
    const result = await formatDocument(input);
    expect(result).toBe(input);
  });

  it('resets indent level at passage boundaries', async () => {
    const input = ':: Passage1\n{if $x}\nContent\n\n:: Passage2\nMore content\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[5]).toBe('More content');
  });

  it('handles empty input', async () => {
    const result = await formatDocument('');
    expect(result).toBe('\n');
  });

  it('handles widget blocks', async () => {
    const input = ':: Widgets [widget]\n{widget "greet" @name}\nHello {@name}\n{/widget}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[2]).toBe('  Hello {@name}');
    expect(lines[3]).toBe('{/widget}');
  });

  // -- New container macros ----------------------------------------------

  it('indents content inside {button}', async () => {
    const input = ':: Start\n{button "Click"}\n{set $x = 1}\n{/button}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  {set $x = 1}');
  });

  it('indents content inside {do}', async () => {
    const input = ':: Start\n{do}\n{set $x = 1}\n{/do}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  {set $x = 1}');
  });

  it('indents content inside {link}', async () => {
    const input = ':: Start\n{link "Go" "Next"}\n{set $x = 1}\n{/link}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  {set $x = 1}');
  });

  it('indents content inside {timed}', async () => {
    const input = ':: Start\n{timed 2s}\nFirst\n{/timed}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  First');
  });

  it('indents content inside {repeat}', async () => {
    const input = ':: Start\n{repeat 1s}\nContent\n{/repeat}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  Content');
  });

  it('indents content inside {type}', async () => {
    const input = ':: Start\n{type 30}\nContent\n{/type}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  Content');
  });

  it('indents content inside {dialog}', async () => {
    const input = ':: Start\n{dialog "Title"}\nContent\n{/dialog}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  Content');
  });

  it('indents content inside {nobr}', async () => {
    const input = ':: Start\n{nobr}\nContent\n{/nobr}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  Content');
  });

  it('indents content inside {span}', async () => {
    const input = ':: Start\n{span}\nContent\n{/span}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  Content');
  });

  it('indents content inside {listbox}', async () => {
    const input = ':: Start\n{listbox "$x"}\n{option "a"}\n{/listbox}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  {option "a"}');
  });

  it('indents content inside {cycle}', async () => {
    const input = ':: Start\n{cycle "$x"}\n{option "a"}\n{/cycle}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  {option "a"}');
  });

  it('indents content inside {unless}', async () => {
    const input = ':: Start\n{unless $x}\nContent\n{/unless}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  Content');
  });

  // -- Custom macros via auto-detection ----------------------------------

  it('auto-detects custom container macros from closing tags', async () => {
    const input = ':: Start\n{Section "Vitals"}\n{StatBar "HP" $hp 10}\n{/Section}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[2]).toBe('  {StatBar "HP" $hp 10}');
    expect(lines[3]).toBe('{/Section}');
  });

  // -- Registry-backed isBlock callback ----------------------------------

  it.each([
    ':: JS [script]\nconst example = "{/print}";\n',
    ':: CSS [stylesheet]\na::after { content: "{/print}"; }\n',
    ':: StoryData\n{"description":"{/print}"}\n',
    ':: StoryVariables\n$example = "{/print}"\n',
    ':: Draft [Twine.private]\n{/print}\n',
    ':: Start {"description":"{/print}"}\n',
  ])('ignores literal closers outside markup: %s (#351)', async prefix => {
    const body = '{Section}\n'.repeat(1000) + 'tail\n';
    const result = await formatDocument(prefix.replaceAll('print', 'Section') + ':: Main\n' + body);
    expect(result.slice(result.indexOf(':: Main\n'))).toBe(':: Main\n' + body);
    expect(await formatDocument(result)).toBe(result);
  });

  it('does not let a stray closer override a known inline macro (#351)', async () => {
    const input = ':: Start\n{/print}\n{print "x"}\n{print "x"}\ntail\n';
    expect(await formatDocument(input)).toBe(input);
  });

  it('uses effective block widgets discovered in markup (#351)', async () => {
    const input = ':: Widgets [widget]\n{widget "Section"}{@children}{/widget}\n'
      + ':: Start\n{Section}\ncontent\n{/Section}\n';
    expect(await formatDocument(input)).toContain('{Section}\n  content\n{/Section}');
  });

  it('uses provided isBlock callback', async () => {
    const input = ':: Start\n{CustomBlock}\nContent\n{/CustomBlock}\n';
    const result = await formatDocument(input, {
      isBlock: (name) => name.toLowerCase() === 'customblock',
    });
    expect(result.split('\n')[2]).toBe('  Content');
  });

  // -- Dedenting sub-macros ----------------------------------------------

  it('dedents {else} to parent level', async () => {
    const input = ':: Start\n{if $x}\ncontent\n{else}\nfallback\n{/if}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[1]).toBe('{if $x}');
    expect(lines[2]).toBe('  content');
    expect(lines[3]).toBe('{else}');
    expect(lines[4]).toBe('  fallback');
    expect(lines[5]).toBe('{/if}');
  });

  it('dedents {elseif} to parent level', async () => {
    const input = ':: Start\n{if $x}\na\n{elseif $y}\nb\n{else}\nc\n{/if}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[2]).toBe('  a');
    expect(lines[3]).toBe('{elseif $y}');
    expect(lines[4]).toBe('  b');
    expect(lines[5]).toBe('{else}');
    expect(lines[6]).toBe('  c');
  });

  it('dedents {next} inside {timed} to parent level', async () => {
    const input = ':: Start\n{timed 2s}\nFirst\n{next 2s}\nSecond\n{next}\nThird\n{/timed}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[1]).toBe('{timed 2s}');
    expect(lines[2]).toBe('  First');
    expect(lines[3]).toBe('{next 2s}');
    expect(lines[4]).toBe('  Second');
    expect(lines[5]).toBe('{next}');
    expect(lines[6]).toBe('  Third');
    expect(lines[7]).toBe('{/timed}');
  });

  it('dedents {case} and {default} to parent level inside {switch}', async () => {
    const input = ':: Start\n{switch $x}\n{case "a"}\nbranch a\n{default}\nfallback\n{/switch}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[1]).toBe('{switch $x}');
    expect(lines[2]).toBe('{case "a"}');
    expect(lines[3]).toBe('  branch a');
    expect(lines[4]).toBe('{default}');
    expect(lines[5]).toBe('  fallback');
    expect(lines[6]).toBe('{/switch}');
  });

  // -- Macros with CSS prefix --------------------------------------------

  it('indents content inside macros with CSS prefix', async () => {
    const input = ':: Start\n{.red#alert if $danger}\nWarning!\n{/if}\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('  Warning!');
  });

  it('does not indent after a prefixed variable display whose class ends in a macro name (#58)', async () => {
    const input = ':: Start\n{.my-if $danger}\nWarning!\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('Warning!');
  });

  it('does not indent after selectors Spindle reads as text (#58)', async () => {
    // Spindle allows no whitespace between selectors: this is not an {if}
    const input = ':: Start\n{.red .bold if $danger}\nWarning!\n';
    const result = await formatDocument(input);
    expect(result.split('\n')[2]).toBe('Warning!');
  });

  // -- Script passage formatting ------------------------------------------

  it('formats JavaScript in [script]-tagged passages', async () => {
    const input = ':: Init [script]\nconst   x=1;const y = 2\n';
    const result = await formatDocument(input);
    expect(result).toContain('const x = 1;');
  });

  it('leaves malformed JS in [script] passages as-is', async () => {
    const input = ':: Init [script]\nconst x = {{{\n';
    const result = await formatDocument(input);
    expect(result).toContain('const x = {{{');
  });

  // -- Stylesheet passage formatting -------------------------------------

  it('formats CSS in [stylesheet]-tagged passages', async () => {
    const input = ':: Styles [stylesheet]\n.foo{color:red;display:block}\n';
    const result = await formatDocument(input);
    expect(result).toContain('color: red;');
  });

  it('formats code in passages with multiple tags (issue #35)', async () => {
    for (const tags of ['[script extra]', '[extra script]']) {
      const result = await formatDocument(`:: JS ${tags}\nconst x={a:1};\n`);
      expect(result).toBe(`:: JS ${tags}\nconst x = { a: 1 };\n`);
    }
    for (const tags of ['[stylesheet extra]', '[extra stylesheet]']) {
      const result = await formatDocument(`:: CSS ${tags}\n.foo{color:red}\n`);
      expect(result).toContain('color: red;');
    }
  });

  // -- Inline <script> formatting ----------------------------------------

  it('formats JavaScript inside <script> tags', async () => {
    const input = ':: Start\n<script>\nconst   x=1\n</script>\n';
    const result = await formatDocument(input);
    expect(result).toContain('const x = 1;');
  });

  it('leaves prose after a same-line <script> element alone (issue #34)', async () => {
    const input = ':: Start\n<script>console.log(1)</script>\nHello\nWorld\n';
    expect(await formatDocument(input)).toBe(input);
  });

  it('formats a later <script> block after a same-line script (issue #34)', async () => {
    const input = ':: Start\n<script>console.log(1)</script>\nHello\n<script>\nconst   x=1\n</script>\n';
    const result = await formatDocument(input);
    expect(result).toBe(':: Start\n<script>console.log(1)</script>\nHello\n<script>\n  const x = 1;\n</script>\n');
  });

  it('indents macros after a same-line <script> element (issue #34)', async () => {
    const input = ':: Start\n<script>console.log(1)</script>\n{if $x}\nHello\n{/if}\n';
    const result = await formatDocument(input);
    expect(result).toBe(':: Start\n<script>console.log(1)</script>\n{if $x}\n  Hello\n{/if}\n');
  });

  // -- HTML block formatting ---------------------------------------------

  it('formats multi-line HTML and preserves Spindle tokens', async () => {
    const input = ':: Start\n<div>\n<span>{$name}</span>\n</div>\n';
    const result = await formatDocument(input);
    expect(result).toContain('{$name}');
  });

  it('preserves Spindle links inside HTML', async () => {
    const input = ':: Start\n<div>\n<span>[[Home]]</span>\n</div>\n';
    const result = await formatDocument(input);
    expect(result).toContain('[[Home]]');
  });

  // -- HTML blocks with Spindle macros (regression) ----------------------

  it('preserves {button} inside HTML blocks', async () => {
    const input = [
      ':: Actions [nobr]',
      '<div class="menu">',
      '{for @action of $actions}',
      '<button class="btn" data-action="do" data-id="{@action.id}">{@action.name}</button>',
      '{/for}',
      '</div>',
      '',
    ].join('\n');
    const result = await formatDocument(input);
    // The <button> tag must remain intact — not split across lines or corrupted
    expect(result).toContain('<button');
    expect(result).toContain('</button>');
    // The macro tokens inside attributes must survive
    expect(result).toContain('{@action.id}');
    expect(result).toContain('{@action.name}');
  });

  it('preserves {button} with macro arguments inside {widget}', async () => {
    const input = [
      ':: Widgets [widget]',
      '{widget "OpenPad" @view @label}',
      '<div class="choices-section">',
      '{button "{@label}"}{set $view = @view}{do} Story.goto("blank"); {/do}{/button}',
      '</div>',
      '{/widget}',
      '',
    ].join('\n');
    const result = await formatDocument(input);
    // The single-line {button} must not be split across multiple lines
    const buttonLine = result.split('\n').find(l => l.includes('{button'));
    expect(buttonLine).toBeDefined();
    expect(buttonLine).toContain('{/button}');
  });

  it('is idempotent with <button> inside {for} in HTML blocks', async () => {
    const input = [
      ':: Panel [nobr]',
      '<div class="panel">',
      '{for @item of $items}',
      '<button class="item-btn" data-id="{@item.id}">{@item.name}</button>',
      '{/for}',
      '</div>',
      '',
    ].join('\n');
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });

  it('is idempotent with complex ALMA-style panel', async () => {
    const input = [
      ':: ALMAPanel [nobr]',
      '<div class="alma-panel">',
      '<div class="header">Day {$game.day}</div>',
      '{if $npc_plans.length > 0}',
      '<div class="crew">',
      '{for @plan of $npc_plans}',
      '<div class="row"><span>{@plan.name}</span></div>',
      '{/for}',
      '</div>',
      '{/if}',
      '<div class="actions">',
      '{for @action of $actions}',
      '<button class="action-btn {if @action.cost > $ap.current}disabled{/if}" data-action="game-action" data-action-id="{@action.id}"><span>{@action.name}</span><span>{@action.cost} AP</span></button>',
      '{/for}',
      '</div>',
      '</div>',
      '',
    ].join('\n');
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });

  it('is idempotent with multi-attribute div and {include} macros', async () => {
    const input = [
      ':: StoryInterface',
      '<div id="interface">',
      '<div id="top-bar">',
      '{include "TopBar"}',
      '</div>',
      '<div id="main" class="main-content-area" data-section="primary" data-scrollable="true">',
      '{include "PCStatus"}',
      '</div>',
      '</div>',
      '',
    ].join('\n');
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });

  // -- SVG preservation (issue #5) ----------------------------------------

  it('does not reformat SVG tags to multi-line', async () => {
    const input = [
      ':: Test',
      '<div class="wrapper"><svg class="my-svg" width="100" height="100" viewBox="0 0 100 100">',
      '<circle cx="50" cy="50" r="40"></circle>',
      '</svg></div>',
      '',
    ].join('\n');
    const result = await formatDocument(input);
    // SVG attributes must stay on one line — not broken across lines by Prettier
    expect(result).toContain('viewBox="0 0 100 100"');
    expect(result).not.toContain('<svg\n');
  });

  it('is idempotent with SVG blocks', async () => {
    const input = [
      ':: Test',
      '<svg class="my-svg" width="100" height="100" viewBox="0 0 100 100">',
      '<circle cx="50" cy="50" r="40"></circle>',
      '</svg>',
      '',
    ].join('\n');
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });

  it('preserves SVG inside a wrapper div without reformatting', async () => {
    const input = [
      ':: Icons',
      '<div class="icon-container">',
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor">',
      '<path d="M12 2L2 7l10 5 10-5-10-5z"></path>',
      '</svg>',
      '</div>',
      '',
    ].join('\n');
    const result = await formatDocument(input);
    // The SVG opening tag must not be split across lines
    const svgLine = result.split('\n').find(l => l.includes('<svg'));
    expect(svgLine).toContain('viewBox="0 0 24 24"');
  });

  // -- Literal placeholder restoration (issue #15) ---------------------------

  it('restores tokens and SVG containing replacement patterns literally', async () => {
    for (const seq of ['$&', "$'", '$`', '$$', '$1']) {
      const input = [
        ':: Start',
        '<div>',
        `{print "${seq}"}`,
        `<span class="{print '${seq}'}">x</span>`,
        `<svg><text>${seq}</text></svg>`,
        '</div>',
        '',
      ].join('\n');
      const result = await formatDocument(input);
      expect(result).toContain(`{print "${seq}"}`);
      expect(result).toContain(`class="{print '${seq}'}"`);
      expect(result).toContain(`<svg><text>${seq}</text></svg>`);
      expect(result).not.toMatch(/<!--S(P|VG):\d+-->|__SP\d+__/);
    }
  });

  // -- Expression interpolation in style attributes (issue #8) ----------------

  it('does not split style attributes with expression interpolations', async () => {
    const input = [
      ':: Test [nobr]',
      '<div class="node-cell" style="grid-row: {@node.tier + 1}; grid-column: {@node.column + 1}">',
      '{@node.name}',
      '</div>',
      '',
    ].join('\n');
    const result = await formatDocument(input);
    // The style attribute must stay on one line — not split by Prettier
    const styleLine = result.split('\n').find(l => l.includes('style='));
    expect(styleLine).toBeDefined();
    expect(styleLine).toContain('{@node.tier + 1}');
    expect(styleLine).toContain('{@node.column + 1}');
  });

  it('is idempotent with expression interpolations in style attributes', async () => {
    const input = [
      ':: Test [nobr]',
      '<div class="node-cell" style="grid-row: {@node.tier + 1}; grid-column: {@node.column + 1}">',
      '{@node.name}',
      '</div>',
      '',
    ].join('\n');
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });

  // -- Inline block macros (open+close on same line) ---------------------

  it('does not indent after inline {sys}...{/sys}', async () => {
    const input = ':: Start\n{sys}System message{/sys}\nNext line\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[1]).toBe('{sys}System message{/sys}');
    expect(lines[2]).toBe('Next line');
  });

  it('does not indent after inline {say}...{/say}', async () => {
    const input = ':: Start\n{say}"Hello," she said.{/say}\nNext line\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[2]).toBe('Next line');
  });

  it('handles multiple inline block macros without compounding indent', async () => {
    const input = [
      ':: Start',
      '{sys}First system message{/sys}',
      'Prose line one',
      '{say}"Dialog line"{/say}',
      'Prose line two',
      '{think}Internal thought{/think}',
      'Prose line three',
      '',
    ].join('\n');
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[1]).toBe('{sys}First system message{/sys}');
    expect(lines[2]).toBe('Prose line one');
    expect(lines[3]).toBe('{say}"Dialog line"{/say}');
    expect(lines[4]).toBe('Prose line two');
    expect(lines[5]).toBe('{think}Internal thought{/think}');
    expect(lines[6]).toBe('Prose line three');
  });

  it('handles inline block macro inside a block container', async () => {
    const input = ':: Start\n{if $x}\n{say}"Hello"{/say}\nMore content\n{/if}\n';
    const result = await formatDocument(input);
    const lines = result.split('\n');
    expect(lines[2]).toBe('  {say}"Hello"{/say}');
    expect(lines[3]).toBe('  More content');
  });

  it('is idempotent with inline block macros', async () => {
    const input = [
      ':: Start',
      '{sys}System message{/sys}',
      'Prose',
      '{say}"Dialog"{/say}',
      'More prose',
      '',
    ].join('\n');
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });

  // -- Markdown whitespace semantics (issue #33) ---------------------------

  it('keeps two-space hard line breaks before a following line', async () => {
    const input = ':: Start\nline  \nnext   \nlast  \n\npara\n';
    const result = await formatDocument(input);
    // Normalized to exactly two spaces; dropped where no line follows
    expect(result).toBe(':: Start\nline  \nnext  \nlast\n\npara\n');
  });

  it('keeps hard line breaks inside macro bodies', async () => {
    const input = ':: Start\n{if $x}\nline  \nnext\n{/if}\n';
    const result = await formatDocument(input);
    expect(result).toBe(':: Start\n{if $x}\n  line  \n  next\n{/if}\n');
  });

  it('keeps a hard line break when wrapping long lines', async () => {
    const input = ':: Start\naaa bbb ccc ddd  \nnext\n';
    const result = await formatDocument(input, { maxLineLength: 8 });
    expect(result).toBe(':: Start\naaa bbb\nccc ddd  \nnext\n');
  });

  it('keeps nested list indentation in top-level prose', async () => {
    const input = ':: Start\n- a\n  - b\n    - c\n- d\n\n  continued item\n';
    expect(await formatDocument(input)).toBe(input);
  });

  it('keeps fenced code indentation in top-level prose', async () => {
    const input = ':: Start\n```\nif (x) {\n    y();\n}\n```\n';
    expect(await formatDocument(input)).toBe(input);
  });

  it('keeps relative list indentation inside macro bodies', async () => {
    const input = ':: Start\n{if $x}\n- a\n  - b\n- c\n{/if}\n';
    const result = await formatDocument(input);
    expect(result).toBe(':: Start\n{if $x}\n  - a\n    - b\n  - c\n{/if}\n');
    expect(await formatDocument(result)).toBe(result);
  });

  it('re-bases over-indented list bodies without flattening them', async () => {
    const input = ':: Start\n{if $x}\n      - a\n        - b\n{else}\n- c\n{/if}\n';
    const result = await formatDocument(input);
    expect(result).toBe(':: Start\n{if $x}\n  - a\n    - b\n{else}\n  - c\n{/if}\n');
  });

  it('nests macro bodies under an indented opening line', async () => {
    const input = ':: Start\n- item\n\n  {if $x}\n  inner\n  {/if}\n';
    const result = await formatDocument(input);
    // The {if} line stays inside the list item; its body indents beneath it
    expect(result).toBe(':: Start\n- item\n\n  {if $x}\n    inner\n  {/if}\n');
    expect(await formatDocument(result)).toBe(result);
  });

  it('still normalizes indentation of macro bodies without lists or fences', async () => {
    const input = ':: Start\n    Intro\n{if $x}\n      {set $y = 1}\n   Text\n{/if}\n';
    const result = await formatDocument(input);
    expect(result).toBe(':: Start\nIntro\n{if $x}\n  {set $y = 1}\n  Text\n{/if}\n');
  });

  // -- Idempotency -------------------------------------------------------

  it('is idempotent — double formatting produces same result', async () => {
    const input = ':: Start\n{if $x}\n{Section "V"}\ncontent\n{/Section}\n{/if}\n';
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });

  it('is idempotent with HTML blocks', async () => {
    const input = ':: Start\n<div>\n<span>{$name}</span>\n</div>\n';
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });

  it('is idempotent with script passages', async () => {
    const input = ':: Init [script]\nconst   x=1;const y = 2\n';
    const first = await formatDocument(input);
    const second = await formatDocument(first);
    expect(second).toBe(first);
  });
});

describe('formatRange', () => {
  it('formats the selected body with passage context', async () => {
    const input = ':: Start\n{if $x}\n{set $y = 1}\n{/if}\n:: Next\nContent\n';
    const result = await formatRange(input, {
      start: { line: 1, character: 0 },
      end: { line: 3, character: 4 },
    });
    const lines = result.split('\n');
    expect(lines[2]).toBe('  {set $y = 1}');
    expect(lines[5]).toBe('Content');
  });

  it('keeps the unselected header and formats the selected body', async () => {
    const input = '::  Start  [tag]\nContent  \n';
    const result = await formatRange(input, {
      start: { line: 1, character: 0 },
      end: { line: 1, character: 9 },
    });
    expect(result).toBe('::  Start  [tag]\nContent\n');
  });

  it('leaves the document intact for an empty selection', async () => {
    const input = '::  Start  [tag]\nContent\n';
    const cursor = { line: 1, character: 0 };
    expect(await formatRange(input, { start: cursor, end: cursor })).toBe(input);
  });

  it('formats a selected header while preserving its mixed line ending', async () => {
    const input = '::  Start\r\nFirst\nSecond\n::  Next\nContent\n';
    const result = await formatRange(input, {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 9 },
    });
    expect(result).toBe(':: Start\r\nFirst\nSecond\n::  Next\nContent\n');
  });
});
