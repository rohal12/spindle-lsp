import { builtinMacros, indexStrictCodeEnds, isBlockMacro, pieceOffset, type LinkToken } from '@rohal12/spindle/tooling';
import type { Passage, Range } from '../types.js';
import { bracketLinkMismatch, type LinkRead } from './link-runtime.js';
import { PassageIndex } from '../workspace/passage-index.js';
import { DocumentMarkup, type PassageMarkup } from '../markup/passage-markup.js';
import { documentPassageRefs } from '../markup/passage-refs.js';

// ---------------------------------------------------------------------------
// Passage references (and the checks on them) in a text
//
// The reading of a passage's markup is the tooling API's (see
// core/markup/passage-refs.ts); workspace callers supply their markup so its
// effective macro context is preserved. Standalone callers may pass text.
// ---------------------------------------------------------------------------

const TEXT_URI = 'memory:///text.tw';
const TEXT_CONTEXT = { macros: builtinMacros, isBlock: isBlockMacro };

/**
 * The markup of `text`: a Twee document (its passages), or a bare body (one
 * passage without a header) when it declares none.
 */
function markupOfText(text: string | DocumentMarkup): DocumentMarkup {
  if (typeof text !== 'string') return text;
  if (lastMarkup?.text === text) return lastMarkup;
  const markup = readText(text);
  lastMarkup = markup;
  return markup;
}

/** The last text read: diagnostics asks about the same text several times. */
let lastMarkup: DocumentMarkup | undefined;

function readText(text: string): DocumentMarkup {
  const index = new PassageIndex();
  index.rebuild(TEXT_URI, text);
  let passages = index.getPassagesInDocument(TEXT_URI);
  if (passages.length === 0) {
    const nowhere: Range = { start: { line: -1, character: 0 }, end: { line: -1, character: 0 } };
    const body: Passage = {
      name: '',
      range: { start: { line: 0, character: 0 }, end: nowhere.end },
      headerEnd: nowhere,
      nameRange: nowhere,
      uri: TEXT_URI,
    };
    passages = [body];
  }
  return new DocumentMarkup(TEXT_URI, text, passages, TEXT_CONTEXT);
}

/** A bracket link whose runtime navigation differs from its source. */
export interface LinkRuntimeMismatch {
  /** The whole `[[...]]` link. */
  range: Range;
  /** Display text and target as the source says (the tokenizer's reading). */
  display: string;
  target: string;
  /** What Spindle's link macro reads instead. */
  runtime: LinkRead;
}

/** Token lookup by tooling-owned target offset; a new passage invalidates it. */
const bracketLinks = new WeakMap<PassageMarkup, ReadonlyMap<number, LinkToken>>();

function bracketLinksByTarget(passage: PassageMarkup): ReadonlyMap<number, LinkToken> {
  let index = bracketLinks.get(passage);
  if (!index) {
    index = new Map(passage.tokens.flatMap(token => token.type === 'link' ? [[token.targetStart, token] as const] : []));
    bracketLinks.set(passage, index);
  }
  return index;
}

/**
 * The bracket links Spindle's link macro does not read back as written (see
 * link-runtime.ts), in order: a target with a line break, which the macro's
 * quoted target cannot carry.
 */
export function findLinkRuntimeMismatches(text: string | DocumentMarkup): LinkRuntimeMismatch[] {
  if (!(typeof text === 'string' ? text : text.text).includes('[[')) return [];
  const found: LinkRuntimeMismatch[] = [];
  for (const ref of documentPassageRefs(markupOfText(text))) {
    if (ref.form !== 'bracket') continue;
    const link = bracketLinksByTarget(ref.passage).get(ref.start);
    if (!link) continue;
    const runtime = bracketLinkMismatch(link.display, link.target);
    if (!runtime) continue;
    found.push({ range: ref.passage.range(link.start, link.end), display: link.display, target: link.target, runtime });
  }
  return found;
}

/** Where a block the runtime takes as part of a passage name was written. */
export type LiteralInterpolationPlace = 'link-target' | 'link-macro-passage';

/** A `{$x}`-style block in the target of a link, which is part of the passage name. */
export interface LiteralLinkInterpolation {
  /** The block, braces included. */
  range: Range;
  /** The block's source spelling, e.g. `{$item}`. */
  block: string;
  place: LiteralInterpolationPlace;
}

/**
 * The `{$x}`, `{_x}`, `{@x}` and `{%x}` blocks in the passage name of a
 * bracket link or of a `{link}` macro. The name is read as written (a bracket
 * target as text, a `{link}` passage as a JavaScript string), so a block in it
 * is part of the name a click navigates to. The label of a link is markup and
 * is interpolated.
 */
export function findLiteralLinkInterpolations(text: string | DocumentMarkup): LiteralLinkInterpolation[] {
  const found: LiteralLinkInterpolation[] = [];
  for (const ref of documentPassageRefs(markupOfText(text))) {
    if (ref.macro !== 'link' || ref.form === 'text') continue;
    const piece = ref.passage.pieces[ref.piece];
    if (piece.kind !== 'passage') continue;
    const name = piece.name;
    let endAt: ReturnType<typeof indexStrictCodeEnds> | undefined;
    for (let i = 0; i < name.length; i++) {
      if (name[i] !== '{' || !/^\{[$_@%]\w/.test(name.slice(i, i + 3))) continue;
      const close = (endAt ??= indexStrictCodeEnds(name))(i + 1);
      if (close === -1) continue;
      // Tooling composes JavaScript escapes and enclosing label maps, including
      // the end boundary; the whole-argument offset still includes its quotes.
      const start = pieceOffset(piece, i);
      const end = pieceOffset(piece, close + 1);
      found.push({
        range: ref.passage.range(start, end),
        block: ref.passage.content.slice(start, end),
        place: ref.form === 'bracket' ? 'link-target' : 'link-macro-passage',
      });
      i = close;
    }
  }
  return found;
}
