import { builtinMacros, type DiscoveredMacro, type ToolingMacro } from '@rohal12/spindle/tooling';
import { Parameters } from '../parsing/parameter-validator.js';
import { normalizeMacroEntries } from './config-loader.js';
import type { MacroInfo, ChildConstraint, ParameterDoc } from '../types.js';

/**
 * Supplement entry as found in macro-supplements.json or user config.
 * Uses `container` (boolean) which maps to `block` on MacroInfo.
 */
interface SupplementEntry {
  name?: string;
  description?: string;
  parameters?: string[];
  parameterDocs?: ParameterDoc[];
  container?: boolean;
  children?: ChildConstraint[];
  parents?: string[];
  skipArgs?: boolean;
}

interface CompiledSchema {
  parameters: Parameters | null;
  error?: string;
  passages?: number[] | null;
}

/** Apply only the explicitly supplied presentation/schema overrides. */
function applySupplement(info: MacroInfo, entry: SupplementEntry): void {
  for (const field of ['description', 'parameters', 'parameterDocs', 'children', 'parents', 'skipArgs'] as const) {
    if (entry[field] !== undefined) Object.assign(info, { [field]: entry[field] });
  }
  if (entry.container !== undefined) info.block = entry.container;
}

/** What the registry takes of a discovered macro (the name's span is not needed). */
export type DiscoveredMacroEntry = Omit<DiscoveredMacro, 'nameStart' | 'nameEnd'>;

/**
 * Registry of all known macros, merging data from four tiers
 * (later tiers win for the fields they set):
 * 1. Builtins — the `builtinMacros` of @rohal12/spindle/tooling
 * 2. Supplements — macro-supplements.json (descriptions, parameters, children)
 * 3. Discovered — Story.defineMacro() calls found in the workspace
 *    (see setDiscoveredMacros). At runtime these replace a built-in of the
 *    same name, so they win over tiers 1–2.
 * 4. User config — workspace-level overrides (loadConfig); explicit
 *    configuration always wins over discovered metadata.
 *
 * Discovered macros are kept in a separate layer and composed on lookup,
 * so they can be replaced wholesale whenever the workspace changes without
 * disturbing the other tiers.
 *
 * All lookups are case-insensitive.
 */
export class MacroRegistry {
  private macros = new Map<string, MacroInfo>();

  /** Schema arrays stay stable across lookups and discovery refreshes. Removed arrays can be collected. */
  private schemas = new WeakMap<string[], CompiledSchema>();

  /** Companion descriptions do not define runtime implementations. */
  private metadataCompanions = new Set<string>();

  /** Entries as they were before the current user config was applied (undefined = absent). */
  private configSnapshot = new Map<string, MacroInfo | undefined>();

  /** Tier 3: macros discovered from Story.defineMacro() calls, keyed by lowercase name. */
  private discovered = new Map<string, Partial<MacroInfo> & { name: string }>();

  /** Companion names exposed to editor features, independently of implementations. */
  private discoveredCompanions = new Map<string, { name: string; parents: string[] }>();

  /** Combined parent lists for companion names without a discovered implementation. */
  private mergedCompanionParents = new Map<string, string[]>();

  /** Called after the set of macros or their metadata changed. */
  onChange: (() => void) | undefined;

  /** Tier 4: user config entries, kept so they can be re-applied over discovered macros. */
  private configEntries = new Map<string, SupplementEntry>();

  /**
   * Load the built-in macros: name, block, sub-macros, flags and typed
   * parameters, from Spindle's tooling API (the release the LSP is built on).
   * This is the base layer the other tiers overlay.
   */
  loadBuiltins(): void {
    this.schemas = new WeakMap();
    this.mergedCompanionParents.clear();
    for (const m of builtinMacros) {
      this.metadataCompanions.delete(m.name.toLowerCase());
      this.macros.set(m.name.toLowerCase(), {
        name: m.name,
        block: m.block,
        subMacros: [...m.subMacros],
        storeVar: m.storeVar,
        interpolate: m.interpolate,
        merged: m.merged,
        source: m.source === 'builtin' ? 'builtin' : 'user',
        parameterDefs: m.parameters,
      });
    }
  }

  /**
   * Overlay supplement data onto the registry.
   * Supplements provide descriptions, parameters, children, parents, skipArgs.
   * The `container` field maps to `block` on MacroInfo.
   */
  loadSupplements(supplements: Record<string, SupplementEntry>): void {
    this.schemas = new WeakMap();
    this.mergedCompanionParents.clear();
    this.mergeEntries(supplements, true);
    this.onChange?.();
  }

  /**
   * Overlay user config onto the registry.
   * Same format as supplements; applied last so it wins.
   *
   * Replaces any previously loaded config: entries from the last call are
   * reverted first, so macros removed from the config disappear (or fall
   * back to their builtin/supplement definition).
   */
  loadConfig(config: Record<string, SupplementEntry>): void {
    this.schemas = new WeakMap();
    config = normalizeMacroEntries(config);
    this.mergedCompanionParents.clear();
    for (const [key, previous] of this.configSnapshot) {
      if (previous) {
        this.macros.set(key, previous);
      } else {
        this.macros.delete(key);
      }
    }
    this.configSnapshot.clear();
    this.configEntries.clear();

    for (const rawKey of Object.keys(config)) {
      const key = rawKey.toLowerCase();
      if (!this.configSnapshot.has(key)) {
        const existing = this.macros.get(key);
        this.configSnapshot.set(key, existing ? { ...existing } : undefined);
      }
      this.configEntries.set(key, { ...this.configEntries.get(key), ...config[rawKey] });
    }
    this.mergeEntries(config);
    this.onChange?.();
  }

  configuredSchemaErrors(): string[] {
    const errors: string[] = [];
    for (const [name, entry] of this.configEntries) {
      if (entry.parameters === undefined) continue;
      const { error } = this.compileSchema(entry.parameters);
      if (error) errors.push(`Invalid macro parameter schema for {${name}}. ${error}`);
    }
    return errors;
  }

  /**
   * Replace the set of macros discovered from Story.defineMacro() calls.
   * Previously discovered definitions that are no longer present are dropped,
   * restoring whatever the other tiers define for that name.
   *
   * Each sub-macro becomes a known macro that may only appear inside its
   * parent. Whether a macro is a block is the tooling API's reading of the
   * definition (`discoverMacros`).
   */
  setDiscoveredMacros(macros: readonly DiscoveredMacroEntry[]): void {
    this.discovered.clear();
    this.discoveredCompanions.clear();
    this.mergedCompanionParents.clear();

    for (const m of macros) {
      this.discovered.set(m.name.toLowerCase(), {
        name: m.name,
        block: m.block,
        subMacros: m.subMacros,
        storeVar: m.storeVar,
        interpolate: m.interpolate,
        merged: m.merged,
        description: m.description,
        source: 'user',
        parameterDefs: m.parameters,
      });
    }

    // Only surviving definitions register companions. Keep these separate:
    // a companion name alone must not replace a standalone implementation.
    for (const m of this.discovered.values()) {
      for (const sub of m.subMacros ?? []) {
        const key = sub.toLowerCase();
        const existing = this.discoveredCompanions.get(key);
        if (existing) {
          existing.name = sub;
          existing.parents.push(m.name);
        } else {
          this.discoveredCompanions.set(key, { name: sub, parents: [m.name] });
        }
      }
    }
    this.onChange?.();
  }

  /** Add or replace a single macro entry. */
  addMacro(info: Partial<MacroInfo> & { name: string }): void {
    this.schemas = new WeakMap();
    const key = info.name.toLowerCase();
    this.mergedCompanionParents.delete(key);
    this.metadataCompanions.delete(key);
    const existing = this.macros.get(key);
    this.macros.set(key, {
      name: info.name,
      block: info.block ?? existing?.block ?? false,
      subMacros: info.subMacros ?? existing?.subMacros ?? [],
      source: info.source ?? existing?.source ?? 'user',
      storeVar: info.storeVar ?? existing?.storeVar,
      interpolate: info.interpolate ?? existing?.interpolate,
      merged: info.merged ?? existing?.merged,
      description: info.description ?? existing?.description,
      parameters: info.parameters ?? existing?.parameters,
      parameterDefs: info.parameterDefs ?? existing?.parameterDefs,
      parameterDocs: info.parameterDocs ?? existing?.parameterDocs,
      children: info.children ?? existing?.children,
      parents: info.parents ?? existing?.parents,
      skipArgs: info.skipArgs ?? existing?.skipArgs,
    });
    this.onChange?.();
  }

  /** Get a macro by name (case-insensitive). */
  getMacro(name: string): MacroInfo | undefined {
    return this.resolve(name.toLowerCase());
  }

  /** Reuse effective schema compilation, including failures, across consumers and invocations. */
  getParameters(name: string): Parameters | null | undefined {
    const parameters = this.getMacro(name)?.parameters;
    return parameters === undefined ? undefined : this.compileSchema(parameters).parameters;
  }

  private compileSchema(variants: string[]): CompiledSchema {
    let schema = this.schemas.get(variants);
    if (!schema) {
      try {
        schema = { parameters: new Parameters(variants) };
      } catch (error) {
        schema = { parameters: null, error: error instanceof Error ? error.message : String(error) };
      }
      this.schemas.set(variants, schema);
    }
    return schema;
  }

  /** A project's explicit schema takes precedence over runtime signature metadata. */
  hasConfiguredParameters(name: string): boolean {
    return this.configEntries.get(name.toLowerCase())?.parameters !== undefined;
  }

  /** Whether a project definition replaces the original runtime macro. */
  hasDiscoveredMacro(name: string): boolean {
    return this.discovered.has(name.toLowerCase());
  }

  /** Check if a macro is a block (container) macro. */
  isBlock(name: string): boolean {
    return this.getMacro(name)?.block ?? false;
  }

  /** Check if a macro is a sub-macro (has parents). */
  isSubMacro(name: string): boolean {
    const info = this.getMacro(name);
    return (info?.parents != null && info.parents.length > 0);
  }

  /** The macros as the tooling API reads them (`passagePieces`, `validateStoryMarkup`). */
  toolingMacros(): ToolingMacro[] {
    return this.getAllMacros().filter(m => {
      const key = m.name.toLowerCase();
      if (this.discovered.has(key)) return true;
      if (!this.macros.has(key) || this.metadataCompanions.has(key)) return false;
      // A config-only parent constraint describes a companion when discovery
      // supplies its owning implementation. Without that owner it still makes
      // the name known, and the configured constraint is checked by the LSP.
      return !this.discoveredCompanions.has(key) || !this.configEntries.get(key)?.parents?.length;
    }).map((m) => ({
      name: m.name,
      source: m.source,
      block: m.block,
      subMacros: m.subMacros,
      storeVar: m.storeVar,
      interpolate: m.interpolate,
      parameters: m.parameterDefs,
      widget: this.configuredToolingParameters(m.name),
    }));
  }

  /** Whether an invoked configured schema prevents a safe passage rename. */
  hasUnsafeConfiguredPassages(name: string): boolean {
    const positions = this.configuredPassagePositions(name);
    if (positions === undefined) return false;
    if (positions === null) return true;
    const definitions = this.getMacro(name)?.parameterDefs;
    if (!definitions?.length) return false;
    const runtimePositions = definitions.flatMap((parameter, i) =>
      parameter.type === 'passage' || parameter.holds === 'passage' ? [i] : []);
    // Parameter groups do not describe fixed argument positions. Keep their
    // runtime reading, but refuse a rename if config also declares passages.
    if (definitions.some(parameter => parameter.type === 'options' || parameter.type === 'names'
      || parameter.type === 'text' || parameter.type === 'separator')) {
      return positions.length > 0 || runtimePositions.length > 0;
    }
    return positions.length !== runtimePositions.length || positions.some((position, i) => position !== runtimePositions[i]);
  }

  private configuredPassagePositions(name: string): number[] | null | undefined {
    const parameters = this.configEntries.get(name.toLowerCase())?.parameters;
    if (parameters === undefined) return undefined;
    const schema = this.compileSchema(parameters);
    // Null remembers invalid or ambiguous roles; neither can justify a rename.
    if (schema.passages === undefined) {
      try {
        schema.passages = schema.parameters?.passagePositions() ?? null;
      } catch {
        schema.passages = null;
      }
    }
    return schema.passages;
  }

  private configuredToolingParameters(name: string): ToolingMacro['widget'] {
    const positions = this.configuredPassagePositions(name);
    if (!positions?.length || this.getMacro(name)?.parameterDefs?.length) return undefined;
    // The public widget annotation supplies positional string roles even for
    // macros whose runtime parameters are computed. Spindle reads the args,
    // JavaScript escapes and reference spans. Existing runtime signatures keep
    // their executable roles; conflicting config is checked before rename.
    const params = Array.from({ length: positions.at(-1)! + 1 }, (_, i) => `arg${i}`);
    return { params, holds: Object.fromEntries(positions.map(i => [params[i], 'passage' as const])) };
  }

  /** Get all registered macros. */
  getAllMacros(): MacroInfo[] {
    const keys = new Set([...this.macros.keys(), ...this.discovered.keys(), ...this.discoveredCompanions.keys()]);
    return Array.from(keys, key => this.resolve(key)!);
  }

  /**
   * Compose the effective entry for a lowercase key: builtins/supplements/
   * config (stored in `macros`), overlaid by discovered metadata, with user
   * config re-applied on top so it keeps precedence.
   */
  private resolve(key: string): MacroInfo | undefined {
    const base = this.macros.get(key);
    const found = this.discovered.get(key);
    const companion = this.discoveredCompanions.get(key);
    if (!found) {
      if (!companion) return base;
      let parents = this.mergedCompanionParents.get(key);
      if (!parents) {
        parents = [...(base?.parents ?? []), ...companion.parents];
        this.mergedCompanionParents.set(key, parents);
      }
      return {
        name: companion.name,
        block: false,
        subMacros: [],
        source: 'user',
        ...base,
        parents,
      };
    }

    const info: MacroInfo = {
      name: found.name,
      block: found.block ?? false,
      subMacros: found.subMacros ?? [],
      source: 'user',
      storeVar: found.storeVar,
      interpolate: found.interpolate,
      merged: found.merged,
      description: found.description,
      // A definition replaces the macro it names, parameters included
      parameterDefs: found.parameterDefs,
      parents: companion?.parents,
    };

    const config = this.configEntries.get(key);
    if (config) applySupplement(info, config);

    return info;
  }

  /** Merge a set of supplement/config entries into the registry. */
  private mergeEntries(entries: Record<string, SupplementEntry>, supplement = false): void {
    for (const [rawKey, entry] of Object.entries(entries)) {
      const key = rawKey.toLowerCase();
      const existing = this.macros.get(key);

      if (existing) {
        // Overlay fields — supplement fields win when present
        applySupplement(existing, entry);
      } else {
        // Create a new entry from the supplement
        if (supplement && entry.parents?.length) this.metadataCompanions.add(key);
        else this.metadataCompanions.delete(key);
        this.macros.set(key, {
          name: entry.name ?? rawKey,
          block: entry.container ?? false,
          subMacros: [],
          source: 'user',
          description: entry.description,
          parameters: entry.parameters,
          parameterDocs: entry.parameterDocs,
          children: entry.children,
          parents: entry.parents,
          skipArgs: entry.skipArgs,
        });
      }
    }
  }
}
