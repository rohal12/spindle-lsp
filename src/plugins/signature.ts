import type { SignatureHelp, SignatureInformation, ParameterInformation } from 'vscode-languageserver';
import type { Position } from '../core/types.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import type { ParameterDoc } from '../core/types.js';
import { splitArgs } from '@rohal12/spindle/tooling';
import { classifyArgument, lexArguments, type Arg } from '../core/parsing/argument-lexer.js';
import { Parameters, type ParameterSlot } from '../core/parsing/parameter-validator.js';
import { markupAt, type EnclosingMacro } from './markup-cursor.js';

// ---------------------------------------------------------------------------
// Core signature help function (no LSP dependency)
// ---------------------------------------------------------------------------

export interface SignatureHelpResult {
  signatures: Array<{
    label: string;
    documentation?: string;
    parameters: Array<{ label: string; documentation?: string }>;
  }>;
  activeSignature: number;
  activeParameter: number;
}

function slotLabel(slot: ParameterSlot, name: string): string {
  if (slot.repeat) return `...${name}`;
  return slot.optional ? `[${name}]` : name;
}

/** A signature with the schema slots it was built from, used to follow typed arguments. */
interface DescribedSignature {
  signature: SignatureHelpResult['signatures'][number];
  slots: ParameterSlot[];
  alternatives: ParameterSlot[][];
}

/**
 * One signature per distinct positional sequence of the macro's schema
 * variants, using the same schema semantics as the parameter validator.
 * Parameters are named by the macro's `parameterDocs` (by position) and fall
 * back to the slot's type name; the type is always given in the documentation.
 */
function describeSignatures(
  macroName: string,
  sequences: ParameterSlot[][],
  documentation: string | undefined,
  parameterDocs: ParameterDoc[] = [],
): DescribedSignature[] {
  const build = (alternatives: ParameterSlot[][], withTypes: boolean): DescribedSignature => {
    const [slots] = alternatives;
    const parameters = slots.map((slot, index) => {
      const doc = parameterDocs[index];
      const name = doc?.name ?? slot.label;
      const typeNote = `Type: ${slot.label}`;
      return {
        label: slotLabel(slot, withTypes && name !== slot.label ? `${name}: ${slot.label}` : name),
        documentation: doc?.documentation ? `${doc.documentation}\n\n${typeNote}` : typeNote,
      };
    });
    const label = `{${[macroName, ...parameters.map(p => p.label)].join(' ')}}`;
    return { signature: { label, documentation, parameters }, slots, alternatives };
  };
  const typeKey = (slots: ParameterSlot[]) => slots.map(slot => `${slotLabel(slot, slot.label)}`).join(' ');
  // Alternatives that differ only in slot types share their positional names;
  // they are told apart by showing the types, and identical ones are dropped
  const unique = new Map<string, ParameterSlot[][]>();
  for (const slots of sequences) {
    const key = typeKey(slots);
    const group = unique.get(key) ?? [];
    if (!group.length) unique.set(key, group);
    group.push(slots);
  }
  const plain = [...unique.values()].map(group => build(group, false));
  const labelCounts = new Map<string, number>();
  for (const d of plain) labelCounts.set(d.signature.label, (labelCounts.get(d.signature.label) ?? 0) + 1);
  return plain.map(d => (labelCounts.get(d.signature.label)! > 1 ? build(d.alternatives, true) : d));
}

/**
 * The arguments of a call as `splitArgs` (the rule the runtime splits them
 * by) reads them with one more value after the cursor: the last one is the
 * argument being typed. A value still being typed (the cursor touches it)
 * stays the active argument; a new one starts after whitespace or a comma
 * where the runtime would split, and an open expression or string goes on.
 */
function argumentsBeingTyped(argsBefore: string): string[] {
  return splitArgs(`${argsBefore}$next`);
}

/** The slot an argument at `index` would occupy, with a trailing repeat covering the rest. */
function slotAt(slots: ParameterSlot[], index: number): ParameterSlot | undefined {
  if (index < slots.length) return slots[index];
  const last = slots[slots.length - 1];
  return last?.repeat ? last : undefined;
}

/**
 * The signature that still describes what has been typed: every completed
 * argument before the active one must be accepted by its slot (judged by the
 * validator's own type checks), and the active position must exist. When no
 * alternative fits both, prefer one that accepts the typed prefix, then one
 * that has a position for the active argument.
 */
function pickSignature(described: DescribedSignature[], completed: Arg[], active: number): number {
  const accepts = (d: DescribedSignature) => completed.every((arg, i) => slotAt(d.slots, i)?.accepts(arg) ?? false);
  const hasSlot = (d: DescribedSignature) => slotAt(d.slots, active) !== undefined;
  for (const test of [
    (d: DescribedSignature) => accepts(d) && hasSlot(d),
    accepts,
    hasSlot,
  ]) {
    const index = described.findIndex(test);
    if (index !== -1) return index;
  }
  return 0;
}

function configuredSignatureHelp(
  { name, rawArgs, argsBefore }: EnclosingMacro, schema: string[], typing: string[],
  documentation?: string, docs?: ParameterDoc[],
): SignatureHelpResult | undefined {
  try {
    const validator = new Parameters(schema);
    const described = describeSignatures(name, validator.describe(), documentation, docs);
    if (!described.length) return undefined;
    const signatures = described.map(d => d.signature);
    const argument = typing.length - 1;
    const completed = typing.slice(0, argument).map(text => classifyArgument(text));
    if (described.some(d => d.slots.some(slot => slot.repeat))) {
      const args = lexArguments(rawArgs);
      // A sentinel appended to a complete literal can change Spindle's split.
      // Use the spans of the original arguments when the cursor is among them.
      const index = rawArgs.startsWith(argsBefore) ? args.findIndex(arg => arg.end >= argsBefore.length) : -1;
      const match = (index === -1 ? undefined : validator.matchSlots(args, index))
        ?? validator.matchSlots([...completed, classifyArgument('$next')], argument, true);
      if (match) {
        const candidates = described.flatMap(({ alternatives }, activeSignature) => {
          return alternatives.flatMap(slots => {
            const activeParameter = slots.findIndex(slot => slot.source === match.active);
            if (activeParameter < 0) return [];
            const matched = slots.filter(slot => match.matched.has(slot.source)).length;
            return [{ activeSignature, activeParameter, matched }];
          });
        });
        // A leaf can be shared by alternatives of different lengths. Use
        // the other leaves the match visited to disambiguate its position.
        const best = candidates.sort((a, b) => b.matched - a.matched)[0];
        if (best) {
          const { activeSignature, activeParameter } = best;
          return { signatures, activeSignature, activeParameter };
        }
      }
    }
    const activeSignature = pickSignature(described, completed, argument);
    const activeParameter = Math.max(0, Math.min(argument, described[activeSignature].slots.length - 1));
    return { signatures, activeSignature, activeParameter };
  } catch {
    // Invalid schemas and calls beyond the validator's work limit have no help.
    return undefined;
  }
}

/**
 * Compute signature help for the macro at the given position.
 *
 * When the cursor is inside macro arguments, shows parameter information
 * and highlights the active parameter based on argument count before cursor.
 */
export function getSignatureHelp(
  uri: string,
  position: Position,
  workspace: WorkspaceModel,
  languageId?: string,
): SignatureHelpResult | null {
  const cursor = markupAt(workspace, uri, position, languageId);
  // script, stylesheet and data passages are not story markup: no macro is being typed there
  if (!cursor?.passage.isMarkup) return null;

  // The innermost macro of a known name whose arguments the cursor is in (a
  // tag of the passage, or of a label or attribute value; or one not yet closed)
  const enclosing = cursor.enclosingMacro(name => !!workspace.macros.getMacro(name) || !!workspace.widgets.getWidget(name));
  if (!enclosing) return null;
  const { name: macroName, argsBefore } = enclosing;
  const typing = argumentsBeingTyped(argsBefore);
  const argument = typing.length - 1;

  // Check builtin macros
  const macroInfo = workspace.getEffectiveMacro(macroName);
  // Bundled legacy schemas are only a fallback. A project may explicitly
  // override the runtime's signature with its own schema (including []).
  const schema = macroInfo?.parameterDefs?.length && !workspace.macros.hasConfiguredParameters(macroName)
    ? undefined : macroInfo?.parameters;
  if (macroInfo && schema && schema.length > 0) {
    const help = configuredSignatureHelp(
      enclosing, schema, typing, macroInfo.description ?? undefined, macroInfo.parameterDocs,
    );
    if (help) return help;
  }

  // Explicit project schemas keep precedence. Runtime definitions already
  // carry positional names, optionality and documentation; present them
  // directly rather than translating them into the legacy schema grammar.
  if (macroInfo) {
    const definitions = schema === undefined ? macroInfo.parameterDefs : undefined;
    if (!definitions?.length) return null;
    const parameters = definitions.map(parameter => ({
      label: parameter.required || parameter.type === 'separator' ? parameter.name : `[${parameter.name}]`,
      documentation: [parameter.description, `Type: ${parameter.type}`].filter(Boolean).join('\n\n'),
    }));
    // splitArgs counts values, not the runtime's parameter groups (rest
    // expressions, separators, flags and options). Until tooling exposes
    // those spans, only highlight simple positional string/number slots.
    // With no parameter entries, LSP clients show the signature and docs
    // without defaulting an unknown active parameter to the first one.
    const positional = definitions.every(p => p.type === 'string' || p.type === 'number') && argument < parameters.length;
    const documentation = [
      macroInfo.description,
      ...(!positional ? parameters.map(p => `${p.label}\n\n${p.documentation}`) : []),
    ].filter(Boolean).join('\n\n') || undefined;
    return {
      signatures: [{
        label: `{${[macroName, ...parameters.map(p => p.label)].join(' ')}}`,
        documentation,
        parameters: positional ? parameters : [],
      }],
      activeSignature: 0,
      activeParameter: positional ? argument : 0,
    };
  }

  // Check widgets
  if (enclosing.invocation === false) return null;
  const widget = workspace.widgets.getWidget(macroName);
  if (widget && widget.params.length > 0) {
    const paramLabels = widget.params;
    return {
      signatures: [{
        label: `{${macroName} ${paramLabels.join(', ')}}`,
        documentation: widget.uri ? `Widget defined in: ${widget.uri}` : 'Widget defined in imported HTML',
        parameters: paramLabels.map(p => ({ label: p })),
      }],
      activeSignature: 0,
      activeParameter: Math.min(argument, paramLabels.length - 1),
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

/** Parameter labels as offsets into the signature label, so equal labels stay distinct. */
function parameterInformation(sig: SignatureHelpResult['signatures'][number], labelOffsets: boolean): ParameterInformation[] {
  if (!labelOffsets) return sig.parameters;
  let from = sig.label.indexOf(' ') + 1;
  return sig.parameters.map(p => {
    const start = sig.label.indexOf(p.label, from);
    if (start < 0) return { label: p.label, documentation: p.documentation };
    from = start + p.label.length;
    return { label: [start, from], documentation: p.documentation };
  });
}

export const signaturePlugin: SpindlePlugin = {
  id: 'signature',
  capabilities: {
    signatureHelpProvider: {
      triggerCharacters: [' ', '"', "'"],
    },
  },
  initialize(ctx: PluginContext) {
    ctx.connection.onSignatureHelp(({ textDocument: { uri }, position }): SignatureHelp | null => {
      const languageId = ctx.documentLanguageId?.(uri);
      const result = ctx.workspace.withDocumentScope(uri, model => getSignatureHelp(uri, position, model, languageId));
      if (!result) return null;

      const signatures: SignatureInformation[] = result.signatures.map(sig => ({
        label: sig.label,
        documentation: sig.documentation,
        parameters: parameterInformation(sig, ctx.signatureLabelOffsetSupport === true),
      }));

      return {
        signatures,
        activeSignature: result.activeSignature,
        activeParameter: result.activeParameter,
      };
    });
  },
};
