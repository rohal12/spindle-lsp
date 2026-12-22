import type { FileCacheEntry, Passage as CompilerPassage } from '@rohal12/twee-ts';
import type { Passage } from '../types.js';
import { isEmptyStorySettings, resolvePassageTags, type TagAliases } from './compiler-project.js';

export interface ImportedPassage {
  sourceUri: string;
  name: string;
  tags: string[];
  text: string;
  runtimeOmitted: boolean;
  generated?: boolean;
}

export type StoryPassage = Passage | ImportedPassage;
interface StandaloneScript { scriptUri: string }
export type StorySource = StoryPassage | StandaloneScript;

export interface StoryInput {
  authored: readonly Passage[];
  scriptUri?: string;
  imported?: { uri: string; passages: FileCacheEntry['passages'] };
}

/** Keep the first compiler slot for ordinary duplicates, even across HTML and Twee. */
export function effectiveStorySources(
  inputs: readonly StoryInput[],
  generatedNames?: ReadonlyMap<CompilerPassage, string>,
  aliases?: TagAliases,
): StorySource[] {
  const ordered = new Map<string | symbol, StorySource>();
  for (const { authored, scriptUri, imported } of inputs) {
    if (scriptUri) ordered.set(Symbol(), { scriptUri });
    for (const passage of authored) ordered.set(passage.name, passage);
    if (!imported) continue;
    for (const passage of imported.passages) {
      const generated = generatedNames?.get(passage);
      ordered.set(generated ? Symbol() : passage.name, {
        sourceUri: imported.uri,
        name: generated ?? passage.name,
        tags: resolvePassageTags(passage.tags, aliases),
        text: passage.text,
        runtimeOmitted: passage.name === 'StorySettings' && isEmptyStorySettings(passage.text),
        generated: generated !== undefined,
      });
    }
  }
  return [...ordered.values()];
}
