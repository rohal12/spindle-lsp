import { createRequire as createCompilerRequire } from 'node:module';
import type { ReadonlyStory } from '@rohal12/twee-ts';
import { parseCompilerTwee } from '../parsing/passage-parser.js';

/**
 * Read metadata through the public compiler, including its case folding,
 * repeated fields and null semantics. Keep source text separately for edits:
 * the builder canonicalizes the stored StoryData passage.
 */
export function readStoryData(content: string, trim = true): ReadonlyStory['twine2'] {
  const { StoryBuilder } = createCompilerRequire(import.meta.url)('@rohal12/twee-ts') as typeof import('@rohal12/twee-ts');
  const builder = new StoryBuilder();
  const text = trim ? parseCompilerTwee(`:: StoryData\n${content}`).passages[0].text : content;
  builder.add({ name: 'StoryData', tags: [], text }, []);
  return builder.build().twine2;
}
