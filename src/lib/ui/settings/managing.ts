import type { Member } from '../../views';

/** Whether `person` is the managing guardian of the family record (spec 01 §3), from the people the shell already holds. A person not in the record is not. */
export const isManaging = (people: readonly Member[], person: string | undefined): boolean => people.some((m) => m.pubkey === person && m.managing);
