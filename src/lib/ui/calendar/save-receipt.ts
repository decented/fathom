import type { ProfileSession } from '../../app/runtime';

/** Local to the open session. History carries only the token and cannot assert a save by itself. */
interface CalendarSave {
  token: string;
  recurrenceId?: string;
  owner: string;
  event: string;
  facts: string[];
  children: string[];
  guardians: string[];
}

const latest = new WeakMap<ProfileSession, CalendarSave>();

export function rememberSave(session: ProfileSession, receipt: CalendarSave): void {
  latest.set(session, receipt);
}

export function calendarSave(session: ProfileSession, owner: string, event: string, token?: string): CalendarSave | null {
  const receipt = latest.get(session);
  return receipt && receipt.owner === owner && receipt.event === event && receipt.token === token ? receipt : null;
}
