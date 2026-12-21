import type { Passage } from '../types.js';
import type { ImportedPassage } from '../workspace/story-sources.js';
import { DocumentMarkup, PassageMarkup, type MarkupContext } from './passage-markup.js';

/** What the index reads from the workspace. */
export interface MarkupSources {
  text(uri: string): string | undefined;
  /** Reuse the indexed array until a rebuild; replace it when headers change. */
  passages(uri: string): readonly Passage[];
  context(): MarkupContext;
}

/**
 * The markup of every document, read once per version of its text and of the
 * project's macros and widgets. Consumers ask `get(uri)` for what they need
 * (tokens, the paired tree, pieces) instead of scanning text themselves.
 */
export class MarkupIndex {
  private readonly cache = new Map<string, { markup: DocumentMarkup; headers: readonly Passage[] }>();
  private imported = new WeakMap<ImportedPassage, PassageMarkup>();
  private context: MarkupContext | undefined;
  private revision = 0;

  /**
   * Changes when workspace analysis invalidates document, macro or widget
   * state. WorkspaceModel finishes pending analysis before exposing this index.
   * Consumers can reuse workspace aggregates until this generation changes.
   */
  get generation(): number { return this.revision; }

  constructor(private readonly sources: MarkupSources) {}

  /** The markup of document `uri`, or undefined if it is not open. */
  get(uri: string): DocumentMarkup | undefined {
    const text = this.sources.text(uri);
    if (text === undefined) return undefined;
    const kept = this.cache.get(uri);
    const passages = this.sources.passages(uri);
    // PassageIndex replaces its array on rebuild. Empty results may be fresh
    // arrays, but have no header identities to invalidate.
    if (kept && kept.markup.text === text && (kept.headers === passages ||
      (kept.headers.length === 0 && passages.length === 0))) return kept.markup;
    this.context ??= this.sources.context();
    const fresh = new DocumentMarkup(uri, text, passages, this.context);
    this.cache.set(uri, { markup: fresh, headers: passages });
    return fresh;
  }

  /** Imported bodies have compiler text and no editable source coordinates. */
  readImported(passage: ImportedPassage): PassageMarkup {
    const kept = this.imported.get(passage);
    if (kept) return kept;
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
    const doc = new DocumentMarkup('', passage.text, [], this.context ??= this.sources.context());
    const { name, tags, runtimeOmitted } = passage;
    const markup = new PassageMarkup(doc, { name, tags, runtimeOmitted, uri: doc.uri, range, headerEnd: range, nameRange: range },
      0, passage.text.length);
    this.imported.set(passage, markup);
    return markup;
  }

  /** The macros or widgets changed: every document's markup is read again on demand. */
  invalidate(): void {
    this.revision++;
    this.cache.clear();
    this.imported = new WeakMap();
    this.context = undefined;
  }
}
