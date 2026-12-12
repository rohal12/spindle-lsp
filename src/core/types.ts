import type { ParameterDef } from '@rohal12/spindle/tooling';

export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface MacroInfo {
  name: string;
  block: boolean;
  subMacros: string[];
  storeVar?: boolean;
  interpolate?: boolean;
  merged?: boolean;
  source: 'builtin' | 'user';
  description?: string;
  parameters?: string[];
  /** The typed parameters Spindle declares for the macro (tooling API); they tell which arguments are code. */
  parameterDefs?: readonly ParameterDef[];
  /** Descriptive name and help for each argument position of `parameters`. */
  parameterDocs?: ParameterDoc[];
  children?: ChildConstraint[];
  parents?: string[];
  skipArgs?: boolean;
}

export interface ParameterDoc {
  name: string;
  documentation?: string;
}

export interface ChildConstraint {
  name: string;
  min?: number;
  max?: number;
}

export interface Passage {
  name: string;
  range: Range;
  headerEnd: Range;
  /** Range of the passage name within its header line. */
  nameRange: Range;
  uri: string;
  tags?: string[];
  meta?: Record<string, unknown>;
  /** A content-dependent compiler omission (currently empty legacy StorySettings). */
  runtimeOmitted?: boolean;
}

export interface Diagnostic {
  range: Range;
  message: string;
  severity: 'error' | 'warning' | 'info' | 'hint';
  code: string;
  source: string;
}

/**
 * Runtime type of a declared variable's default value: the `VarType` the
 * tooling API's `parseDeclarations` gives a static StoryVariables/StoryTransients
 * default (`null` defaults have no type here: they may hold anything later).
 */
export type VariableValueType = 'array' | 'object' | 'string' | 'number' | 'boolean';

export interface DeclaredVariable {
  name: string;
  sigil: '$' | '_' | '@' | '%';
  fields?: string[];
  /** Type of the default value, set only when the default is a single literal. */
  type?: VariableValueType;
  declarationUri?: string;
  declarationRange?: Range;
}

export interface WidgetDef {
  /** Complete runtime definition, including parameter roles unknown to older public type declarations. */
  tooling: import('@rohal12/spindle/tooling').WidgetDefinition;
  name: string;
  /** Positional invocation parameters, including their sigil; declarations remain in tooling. */
  params: string[];
  uri: string;
  /** Range of the whole `{widget ...}` opening tag. */
  range: Range;
  /** Range of the widget name inside the definition tag. */
  nameRange: Range;
  /** Block (container) widget: its body contains `{@children}`, so it takes a `{/name}` closing tag. */
  block: boolean;
}
