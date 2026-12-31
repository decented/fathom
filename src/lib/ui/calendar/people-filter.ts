import { FAMILY_VIEW } from '../shell/controller';

// Who the calendar's person filter starts with, and what the closed Filters box says about it (spec 09 §8).

/** Everyone (null) for the family view and for a guardian on their own calendar; otherwise the person being viewed. */
export function startingPeople(scope: string | null | undefined, viewer: string, guardian: boolean): string[] | null {
  if (!scope || scope === FAMILY_VIEW || (guardian && scope === viewer)) return null;
  return [scope];
}

/** The people shown when someone is left out; null when nobody is. */
export function shownOnly<P extends { pubkey: string }>(people: readonly P[], selected: readonly string[] | null): P[] | null {
  if (!selected || people.every((person) => selected.includes(person.pubkey))) return null;
  return people.filter((person) => selected.includes(person.pubkey));
}
