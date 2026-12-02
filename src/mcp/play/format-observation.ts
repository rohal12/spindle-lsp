import type { Observation, ObservedAction } from '@rohal12/spindle/play';

import { toJsonSafe } from './json-safe.js';

const COLUMN_GAP = '  ';
const MAX_COLUMN_WIDTH = 32;

/** Charge every section and row before joining the rendered response. */
class ObservationText {
  private readonly parts: string[] = [];
  private remaining = 1_000_000;

  append(...parts: string[]): void {
    for (const part of parts) {
      this.remaining -= part.length;
      if (this.remaining < 0) {
        throw new Error('Play observation exceeds text formatting limits; request fewer actions or smaller values.');
      }
      this.parts.push(part);
    }
  }

  json(value: unknown): void {
    // Conversion bounds allocation and JSON escaping before append charges it.
    this.append(JSON.stringify(toJsonSafe(value)));
  }

  finish(): string { return this.parts.join(''); }
}

function describeAction(action: ObservedAction, text: ObservationText): void {
  if (action.variable !== undefined) {
    text.append('$', action.variable, ' = ');
    if (action.value === undefined) text.append('(unset)');
    else text.json(action.value);
    if (action.options?.length) {
      text.append('  options: ');
      for (let i = 0; i < action.options.length; i++) {
        if (i > 0) text.append(', ');
        text.append(action.options[i]);
      }
    }
  } else {
    text.json(action.label);
    if (action.target !== undefined) text.append(' -> ', action.target);
  }
  if (action.disabled) text.append(' (disabled)');
}

function formatActions(actions: ObservedAction[], text: ObservationText): void {
  if (actions.length === 0) {
    text.append('Actions: none (ending or dead end)');
    return;
  }
  let idWidth = 0;
  let typeWidth = 0;
  for (const action of actions) {
    idWidth = Math.min(MAX_COLUMN_WIDTH, Math.max(idWidth, action.id.length));
    typeWidth = Math.min(MAX_COLUMN_WIDTH, Math.max(typeWidth, action.type.length));
  }
  const numberWidth = `${actions.length}.`.length;
  text.append('Actions:');
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    text.append('\n', `${i + 1}.`.padStart(numberWidth), ' ',
      action.id.padEnd(idWidth), COLUMN_GAP, action.type.padEnd(typeWidth), COLUMN_GAP);
    describeAction(action, text);
  }
}

/** Renders what a reader sees and can do as bounded text for a coding agent. */
export function formatObservation(o: Observation): string {
  const text = new ObservationText();
  text.append('Passage: ', o.passage, `   (turn ${o.turn})\n\n`,
    o.text, '\n\nContext:\n', o.context ?? '(none)');
  if (o.dialogs.length > 0) {
    text.append('\n\nDialogs:');
    for (const dialog of o.dialogs) text.append('\n- ', dialog.passage, ': ', dialog.text);
  }
  text.append('\n\n');
  formatActions(o.actions, text);
  if (o.errors.length > 0) {
    text.append('\n\nErrors:');
    for (const error of o.errors) text.append('\n- ', error);
  }
  return text.finish();
}
