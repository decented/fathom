import { PALETTE } from '../../core';
import type { MessageId } from '../t';

// The palette's colour names (spec 01 §3; the same words the first-run style step uses).
export const COLOUR_NAMES: Readonly<Record<string, MessageId>> = {
  blue: 'setup.colour.blue',
  green: 'setup.colour.green',
  purple: 'setup.colour.purple',
  orange: 'setup.colour.orange',
  pink: 'setup.colour.pink',
  red: 'setup.colour.red',
  teal: 'setup.colour.teal',
  yellow: 'setup.colour.yellow',
};

export function otherPeopleUsing<T extends { pubkey: string; colour: string }>(people: readonly T[], person: string, colour: string): T[] {
  return people.filter(other => other.pubkey !== person && other.colour === colour);
}

/** The colour a new person starts with: the first nobody in the family uses, or the first of all when every one is taken (they can choose another). */
export function firstUnusedColour(people: readonly { colour: string }[]): string {
  return PALETTE.find(colour => !people.some(person => person.colour === colour)) ?? PALETTE[0];
}
