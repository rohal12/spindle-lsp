import { discoverMacros } from '@rohal12/spindle/tooling';
import { describe, it, expect } from 'vitest';
import { MacroRegistry } from '../../src/core/workspace/macro-registry.js';
import supplements from '../../src/macro-supplements.json' with { type: 'json' };

describe('MacroRegistry builtin resolution', () => {
  it('allows every builtin sub-macro inside the builtin that declares it', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    registry.loadSupplements(supplements as Record<string, any>);

    const declared = registry.getAllMacros().filter(m => m.source === 'builtin' && m.subMacros.length > 0);
    expect(declared.map(m => m.name)).toContain('timed');
    for (const parent of declared) {
      for (const sub of parent.subMacros) {
        expect(registry.getMacro(sub)?.parents, `{${sub}} inside {${parent.name}}`).toContain(parent.name);
      }
    }
  });
});

describe('MacroRegistry', () => {
  it('loads builtins from @rohal12/spindle/tooling', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    // Should have all built-in macros (if, set, for, etc.)
    const ifMacro = registry.getMacro('if');
    expect(ifMacro).toBeDefined();
    expect(ifMacro!.name).toBe('if');
    expect(ifMacro!.block).toBe(true);
    expect(ifMacro!.source).toBe('builtin');
  });

  it('merges supplements onto builtins', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    registry.loadSupplements({
      if: {
        description: 'Conditional block',
        parameters: ['...text'],
        container: true,
        children: [{ name: 'else', max: 1 }, { name: 'elseif' }],
      },
    });

    const ifMacro = registry.getMacro('if');
    expect(ifMacro).toBeDefined();
    expect(ifMacro!.description).toBe('Conditional block');
    expect(ifMacro!.parameters).toEqual(['...text']);
    expect(ifMacro!.children).toEqual([
      { name: 'else', max: 1 },
      { name: 'elseif' },
    ]);
    // block should come from builtin (true), container in supplement confirms
    expect(ifMacro!.block).toBe(true);
  });

  it('maps container to block in supplements', () => {
    const registry = new MacroRegistry();
    // Start with no builtins — add via supplement
    registry.loadSupplements({
      custom: {
        name: 'custom',
        description: 'A custom block macro',
        container: true,
      },
    });

    const custom = registry.getMacro('custom');
    expect(custom).toBeDefined();
    expect(custom!.block).toBe(true);
  });

  it('performs case-insensitive lookup', () => {
    const registry = new MacroRegistry();
    registry.addMacro({ name: 'TestMacro', block: false, source: 'user', subMacros: [] });
    expect(registry.getMacro('testmacro')).toBeDefined();
    expect(registry.getMacro('TESTMACRO')).toBeDefined();
    expect(registry.getMacro('TestMacro')).toBeDefined();
  });

  it('isBlock returns correct value', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    expect(registry.isBlock('if')).toBe(true);
    expect(registry.isBlock('set')).toBe(false);
    expect(registry.isBlock('unknown')).toBe(false);
  });

  it('isSubMacro returns correct value', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    registry.loadSupplements({
      elseif: { name: 'elseif', parents: ['if'] },
      else: { name: 'else', parents: ['if'] },
    });
    expect(registry.isSubMacro('elseif')).toBe(true);
    expect(registry.isSubMacro('else')).toBe(true);
    expect(registry.isSubMacro('if')).toBe(false);
    expect(registry.isSubMacro('set')).toBe(false);
  });

  it('addMacro adds a user-defined macro', () => {
    const registry = new MacroRegistry();
    registry.addMacro({
      name: 'MyWidget',
      block: true,
      source: 'user',
      subMacros: [],
    });
    const macro = registry.getMacro('mywidget');
    expect(macro).toBeDefined();
    expect(macro!.name).toBe('MyWidget');
    expect(macro!.block).toBe(true);
    expect(macro!.source).toBe('user');
  });

  it('getAllMacros returns all registered macros', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    const all = registry.getAllMacros();
    expect(all.length).toBeGreaterThan(0);
    // Should include well-known macros
    const names = all.map(m => m.name.toLowerCase());
    expect(names).toContain('if');
    expect(names).toContain('set');
    expect(names).toContain('for');
  });

  it('loadConfig overlays on top of builtins + supplements', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    registry.loadSupplements({
      set: { description: 'Supplement description', parameters: ['...text'] },
    });
    registry.loadConfig({
      set: { description: 'User config description' },
    });

    const macro = registry.getMacro('set');
    expect(macro).toBeDefined();
    expect(macro!.description).toBe('User config description');
    // parameters from supplement should persist
    expect(macro!.parameters).toEqual(['...text']);
  });

  it('loadConfig replaces the previous config, reverting removed entries', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    registry.loadSupplements({
      set: { description: 'Supplement description', parameters: ['...text'] },
    });
    registry.loadConfig({
      set: { description: 'User config description', parameters: [] },
      newmacro: { parameters: [] },
    });
    expect(registry.getMacro('newmacro')).toBeDefined();
    expect(registry.getMacro('set')!.description).toBe('User config description');

    // Reload with newmacro removed and set no longer overridden
    registry.loadConfig({ other: { container: true } });
    expect(registry.getMacro('newmacro')).toBeUndefined();
    expect(registry.getMacro('set')!.description).toBe('Supplement description');
    expect(registry.getMacro('set')!.parameters).toEqual(['...text']);
    expect(registry.isBlock('other')).toBe(true);

    // Empty config removes everything the config contributed
    registry.loadConfig({});
    expect(registry.getMacro('other')).toBeUndefined();
    expect(registry.getMacro('set')!.source).toBe('builtin');
  });

  it('reloading config keeps discovered macros and drops removed config overrides', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    registry.setDiscoveredMacros(discoverMacros("Story.defineMacro({ name: 'hello', block: true, description: 'Discovered' });"));
    registry.loadConfig({ hello: { container: false, description: 'Configured' } });
    expect(registry.isBlock('hello')).toBe(false);
    expect(registry.getMacro('hello')!.description).toBe('Configured');

    // Removing the override falls back to the discovered definition
    registry.loadConfig({});
    expect(registry.isBlock('hello')).toBe(true);
    expect(registry.getMacro('hello')!.description).toBe('Discovered');
  });

  it('supplement skipArgs is preserved', () => {
    const registry = new MacroRegistry();
    registry.loadBuiltins();
    registry.loadSupplements({
      for: { skipArgs: true },
    });
    const forMacro = registry.getMacro('for');
    expect(forMacro).toBeDefined();
    expect(forMacro!.skipArgs).toBe(true);
  });
});

describe('discovered companion aggregation (#393)', () => {
  it.each([128, 256, 512])('does linear aggregation work for %i repeated memberships', count => {
    const registry = new MacroRegistry();
    const macros = discoverMacros('Story.defineMacro({name:"demo",subMacros:['
      + Array(count).fill('"branch"').join(',') + ']});');
    // Count array elements actually visited during aggregation, including
    // prefixes copied by spread, independently of wall-clock performance.
    const original = Array.prototype[Symbol.iterator];
    let visits = 0;
    Array.prototype[Symbol.iterator] = function* () {
      for (const entry of original.call(this)) {
        visits++;
        yield entry;
      }
    };
    try {
      registry.setDiscoveredMacros(macros);
    } finally {
      Array.prototype[Symbol.iterator] = original;
    }
    expect(registry.getMacro('BRANCH')?.parents).toEqual(Array(count).fill('demo'));
    expect(visits).toBeLessThanOrEqual(4 * count);
  });

  it('preserves shared companions, spelling and implementations and drops superseded parents', () => {
    const registry = new MacroRegistry();
    registry.setDiscoveredMacros(discoverMacros(`
      Story.defineMacro({name:'first',subMacros:['old']});
      Story.defineMacro({name:'FIRST',subMacros:['branch','BRANCH']});
      Story.defineMacro({name:'second',subMacros:['Branch']});
      Story.defineMacro({name:'branch',block:true,description:'independent'});
    `));
    expect(registry.getMacro('old')).toBeUndefined();
    expect(registry.getMacro('branch')).toMatchObject({
      name: 'branch', block: true, description: 'independent', parents: ['FIRST', 'FIRST', 'second'],
    });
    registry.setDiscoveredMacros(discoverMacros(`
      Story.defineMacro({name:'second',subMacros:['branch','BRANCH']});
    `));
    expect(registry.getMacro('branch')).toMatchObject({ name: 'BRANCH', block: false, parents: ['second', 'second'] });
    registry.setDiscoveredMacros([]);
    expect(registry.getMacro('branch')).toBeUndefined();
  });

  it('refreshes merged parent metadata after config and discovery changes (#408)', () => {
    const registry = new MacroRegistry();
    const parents = ['configured'];
    registry.loadConfig({ branch: { container: true, parents } });
    registry.setDiscoveredMacros(discoverMacros('Story.defineMacro({name:"first",subMacros:["branch"]});'));
    const original = registry.getMacro('BRANCH');
    expect(original).toMatchObject({ block: true, parents: ['configured', 'first'] });

    parents[0] = 'other';
    registry.loadConfig({ branch: { container: false, parents } });
    expect(registry.getMacro('branch')).toMatchObject({ block: false, parents: ['other', 'first'] });
    registry.setDiscoveredMacros(discoverMacros('Story.defineMacro({name:"second",subMacros:["branch"]});'));
    expect(registry.getMacro('branch')?.parents).toEqual(['other', 'second']);
    expect(original?.parents).toEqual(['configured', 'first']);
    registry.loadConfig({});
    expect(registry.getMacro('branch')?.parents).toEqual(['second']);
    registry.setDiscoveredMacros([]);
    expect(registry.getMacro('branch')).toBeUndefined();
  });
});
