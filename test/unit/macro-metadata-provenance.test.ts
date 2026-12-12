import { discoverMacros, macroCalls, validateStoryMarkup } from '@rohal12/spindle/tooling';
import { describe, expect, it } from 'vitest';
import { MacroRegistry } from '../../src/core/workspace/macro-registry.js';
import supplements from '../../src/macro-supplements.json' with { type: 'json' };

function registry(): MacroRegistry {
  const result = new MacroRegistry();
  result.loadBuiltins();
  result.loadSupplements(supplements);
  return result;
}

function errors(macros: MacroRegistry, content: string): string[] {
  return validateStoryMarkup([{ name: 'Start', content }], macros.toolingMacros())
    .map(diagnostic => diagnostic.code);
}

describe('macro metadata provenance', () => {
  it('keeps supplemented builtin companions restricted to their declared parent', () => {
    const macros = registry();
    macros.loadConfig({ else: { description: 'Project help' } });
    expect(macros.getMacro('else')?.description).toBe('Project help');
    expect(errors(macros, '{else}')).toEqual(['misplaced-branch']);
    expect(errors(macros, '{if true}{else}{/if}')).toEqual([]);
  });

  it('retains discovered companions for completion without defining standalone macros', () => {
    const macros = registry();
    macros.setDiscoveredMacros(discoverMacros("Story.defineMacro({name:'panel',subMacros:['tab']});"));
    expect(macros.getMacro('tab')?.parents).toEqual(['panel']);
    expect(errors(macros, '{tab}')).toEqual(['misplaced-branch']);
    expect(errors(macros, '{panel}{tab}{/panel}')).toEqual([]);
  });

  it('keeps a separately discovered companion implementation standalone', () => {
    const macros = registry();
    macros.setDiscoveredMacros(discoverMacros(`
      Story.defineMacro({name:'panel',subMacros:['tab']});
      Story.defineMacro({name:'tab'});
    `));
    expect(errors(macros, '{tab}')).toEqual([]);
    expect(macroCalls('{tab}', macros.toolingMacros()).map(call => call.kind)).toEqual(['invocation']);
    macros.setDiscoveredMacros(discoverMacros("Story.defineMacro({name:'panel',subMacros:['tab']});"));
    expect(errors(macros, '{tab}')).toEqual(['misplaced-branch']);
  });

  it('preserves a standalone builtin when discovery also registers it as a companion', () => {
    const macros = registry();
    const print = macros.toolingMacros().find(macro => macro.name === 'print');
    macros.setDiscoveredMacros(discoverMacros("Story.defineMacro({name:'panel',subMacros:['print']});"));
    expect(macros.toolingMacros().find(macro => macro.name === 'print')).toEqual(print);
    expect(macros.hasDiscoveredMacro('print')).toBe(false);
  });

  it('projects an explicitly added companion implementation as standalone', () => {
    const macros = registry();
    macros.addMacro({ name: 'else', source: 'user' });
    expect(errors(macros, '{else}')).toEqual([]);
  });

  it('preserves a configured standalone implementation sharing a discovered companion name', () => {
    const macros = registry();
    macros.loadConfig({ tab: { parameters: [] } });
    macros.setDiscoveredMacros(discoverMacros("Story.defineMacro({name:'panel',subMacros:['tab']});"));
    expect(errors(macros, '{tab}')).toEqual([]);
    macros.loadConfig({});
    expect(errors(macros, '{tab}')).toEqual(['misplaced-branch']);
  });
});
