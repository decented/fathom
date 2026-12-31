import type { CalendarRow } from '../../views/calendar';

/** Whether every row is about `person` alone, so a mark saying whose it is would tell them nothing. */
export const onlyMine = (rows: readonly CalendarRow[], person: string): boolean =>
  rows.every((row) => row.kind === 'event' ? row.participants.every((p) => p.pubkey === person) : row.owner === person);
