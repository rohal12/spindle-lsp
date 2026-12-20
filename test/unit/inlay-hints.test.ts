import { describe, it, expect } from 'vitest';
import { WorkspaceModel } from '../../src/core/workspace/workspace-model.js';
import { computeInlayHints } from '../../src/plugins/inlay-hints.js';
import { getHoverInfo } from '../../src/plugins/hover.js';
import { computeSemanticTokensAbsolute } from '../../src/plugins/semantic-tokens.js';

function createWorkspace(...files: Array<{ name: string; content: string }>): WorkspaceModel {
  const ws = new WorkspaceModel();
  const contents = new Map<string, string>();
  for (const f of files) {
    contents.set(`file:///${f.name}`, f.content);
  }
  ws.initialize(contents);
  return ws;
}

describe('computeInlayHints', () => {
  it.each(['Twine.private', 'script', 'stylesheet'])('omits variable and transient declaration features for [%s] (#472)', tag => {
    const uri = 'file:///test.tw';
    const ws = createWorkspace({
      name: 'test.tw',
      content: `:: StoryVariables [${tag}]\n$items = []\n:: StoryTransients [${tag}]\n%items = []\n`,
    });
    try {
      expect(computeInlayHints(uri, {
        start: { line: 0, character: 0 }, end: { line: 4, character: 0 },
      }, ws)).toEqual([]);
      for (const line of [1, 3]) {
        expect(getHoverInfo(uri, { line, character: 2 }, ws)).toBeNull();
        expect(computeSemanticTokensAbsolute(uri, ws).some(token => token.line === line)).toBe(false);
      }
    } finally {
      ws.dispose();
    }
  });

  it('provides parameter name hints for widget invocations', () => {
    const ws = createWorkspace(
      {
        name: 'widgets.tw',
        content: ':: MyWidgets [widget]\n{widget "counter" @count @label}\n{@count} {@label}\n{/widget}',
      },
      {
        name: 'test.tw',
        content: ':: Start\n{counter 5 "hits"}',
      },
    );
    const fullRange = {
      start: { line: 0, character: 0 },
      end: { line: 10, character: 0 },
    };
    const hints = computeInlayHints('file:///test.tw', fullRange, ws);
    const paramHints = hints.filter(h => h.kind === 'parameter');
    expect(paramHints.length).toBeGreaterThanOrEqual(1);
    // Should have @count and @label parameter hints
    const labels = paramHints.map(h => h.label);
    expect(labels).toContain('@count:');
  });

  it.each(['builtin', 'configured', 'discovered'] as const)(
    'provides effective widget hints before a %s macro (#181)', source => {
      const name = source === 'builtin' ? 'button' : 'greet';
      const ws = createWorkspace(
        { name: 'widgets.tw', content: `:: Widgets [widget]\n{widget "${name}" @unused}{@unused}{/widget}\n` },
        { name: 'story.tw', content: `:: Start\n{${name.toUpperCase()} "Run"}${source === 'builtin' ? 'clicked{/button}' : ''}\n` },
        ...(source === 'discovered' ? [{
          name: 'macros.js', content: 'Story.defineMacro({ name: "greet", render() { return null; } });',
        }] : []),
      );
      try {
        if (source === 'configured') ws.macros.loadConfig({ greet: { parameters: [] } });
        const hints = computeInlayHints('file:///story.tw', {
          start: { line: 0, character: 0 }, end: { line: 10, character: 0 },
        }, ws);
        expect(hints.filter(h => h.kind === 'parameter').map(h => h.label)).toEqual(['@unused:']);
      } finally {
        ws.dispose();
      }
    },
  );

  it('provides parameter hints for invocations differing in case', () => {
    const ws = createWorkspace(
      {
        name: 'widgets.tw',
        content: ':: MyWidgets [widget]\n{widget "Counter" @count}{@count}{/widget}',
      },
      {
        name: 'test.tw',
        content: ':: Start\n{counter 5}',
      },
    );
    const fullRange = {
      start: { line: 0, character: 0 },
      end: { line: 10, character: 0 },
    };
    const hints = computeInlayHints('file:///test.tw', fullRange, ws);
    expect(hints).toEqual([
      { position: { line: 1, character: 9 }, label: '@count:', kind: 'parameter' },
    ]);
  });

  it('places each widget argument hint at its own argument', () => {
    const ws = createWorkspace(
      {
        name: 'widgets.tw',
        content: ':: MyWidgets [widget]\n{widget "hello" @first @second}Hi{/widget}',
      },
      {
        name: 'test.tw',
        content: ':: Start\n{hello 1 1}\n{hello "ab" "ab"}\n{hello "abc" "b"}\n{hello\n  $x  $x}',
      },
    );
    const fullRange = {
      start: { line: 0, character: 0 },
      end: { line: 10, character: 0 },
    };
    const hints = computeInlayHints('file:///test.tw', fullRange, ws)
      .map(h => [h.position.line, h.position.character, h.label]);
    expect(hints).toEqual([
      [1, 7, '@first:'], [1, 9, '@second:'],
      [2, 7, '@first:'], [2, 12, '@second:'],
      [3, 7, '@first:'], [3, 13, '@second:'],
      [5, 2, '@first:'], [5, 6, '@second:'],
    ]);
  });

  it('places widget argument hints at Spindle expression boundaries', () => {
    const ws = createWorkspace(
      {
        name: 'widgets.tw',
        content: ':: MyWidgets [widget]\n{widget "hello" @first @second}Hi{/widget}',
      },
      {
        name: 'test.tw',
        content: ':: Start\n{hello (1 + 2) [1, 2]}\n{hello $a + 1, "b c"}\n{hello [1, 2]}',
      },
    );
    const fullRange = {
      start: { line: 0, character: 0 },
      end: { line: 10, character: 0 },
    };
    const hints = computeInlayHints('file:///test.tw', fullRange, ws)
      .map(h => [h.position.line, h.position.character, h.label]);
    expect(hints).toEqual([
      [1, 7, '@first:'], [1, 15, '@second:'],
      [2, 7, '@first:'], [2, 15, '@second:'],
      [3, 7, '@first:'],
    ]);
  });

  it('filters actual argument positions by line and column (#435)', () => {
    const ws = createWorkspace(
      { name: 'widgets.tw', content: ':: Widgets [widget]\n{widget "card" @first @second}{@first}{@second}{/widget}' },
      { name: 'story.tw', content: ':: Start\n{card 1 2}\n{card\n  1 2}' },
    );
    try {
      const hints = (line: number, start: number, end: number) =>
        computeInlayHints('file:///story.tw', {
          start: { line, character: start }, end: { line, character: end },
        }, ws).map(hint => hint.label);
      expect(hints(1, 7, 9)).toEqual(['@second:']);
      expect(hints(1, 0, 8)).toEqual(['@first:']);
      expect(hints(3, 0, 6)).toEqual(['@first:', '@second:']);
    } finally {
      ws.dispose();
    }
  });

  it('provides type hints for StoryVariables', () => {
    const ws = createWorkspace({
      name: 'test.tw',
      content: ':: StoryVariables\n$health = 100\n$name = "Hero"\n$active = true',
    });
    const fullRange = {
      start: { line: 0, character: 0 },
      end: { line: 10, character: 0 },
    };
    const hints = computeInlayHints('file:///test.tw', fullRange, ws);
    const typeHints = hints.filter(h => h.kind === 'type');
    expect(typeHints.length).toBe(3);

    const labels = typeHints.map(h => h.label);
    expect(labels).toContain(': number');
    expect(labels).toContain(': string');
    expect(labels).toContain(': boolean');
  });

  it('returns empty for non-StoryVariables documents', () => {
    const ws = createWorkspace(
      {
        name: 'vars.tw',
        content: ':: StoryVariables\n$health = 100',
      },
      {
        name: 'test.tw',
        content: ':: Start\n{set $health = 50}',
      },
    );
    const fullRange = {
      start: { line: 0, character: 0 },
      end: { line: 10, character: 0 },
    };
    const hints = computeInlayHints('file:///test.tw', fullRange, ws);
    const typeHints = hints.filter(h => h.kind === 'type');
    // test.tw is not the StoryVariables file, so no type hints
    expect(typeHints).toHaveLength(0);
  });

  it('provides type hints for StoryTransients', () => {
    const ws = createWorkspace({
      name: 'test.tw',
      content: ':: StoryTransients\n%npcList = []\n%count = 42\n%label = "test"',
    });
    const fullRange = {
      start: { line: 0, character: 0 },
      end: { line: 10, character: 0 },
    };
    const hints = computeInlayHints('file:///test.tw', fullRange, ws);
    const typeHints = hints.filter(h => h.kind === 'type');
    expect(typeHints.length).toBe(3);
    const labels = typeHints.map(h => h.label);
    expect(labels).toContain(': array');
    expect(labels).toContain(': number');
    expect(labels).toContain(': string');
  });

  it('respects the requested range', () => {
    const ws = createWorkspace({
      name: 'test.tw',
      content: ':: StoryVariables\n$a = 1\n$b = 2\n$c = 3',
    });
    // Only request hints for line 2
    const hints = computeInlayHints('file:///test.tw', {
      start: { line: 2, character: 0 },
      end: { line: 2, character: 100 },
    }, ws);
    const typeHints = hints.filter(h => h.kind === 'type');
    expect(typeHints).toHaveLength(1);
    expect(typeHints[0].label).toBe(': number');
  });
});
