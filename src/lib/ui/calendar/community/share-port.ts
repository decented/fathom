import { calendarAccess } from '../../../app/audience-access';
import type { ProfileSession } from '../../../app/runtime';
import type { SaveRequest, Snapshot } from '../../../core';
import type { SaveManyResult } from '../../../core/pipeline/save';
import type { SaveManyOptions } from '../../../core/session';
import type { CalendarAccess } from '../../../views/calendar';

/** The open profile as the share runner needs it (share-run.ts): its snapshot, its read access, one guarded save, and whether edits are held. */
export interface SharePort {
  viewer: string;
  snapshot(): Snapshot | null;
  access(snap: Snapshot): CalendarAccess;
  save(requests: SaveRequest[], options: SaveManyOptions): Promise<SaveManyResult>;
  /** Edits are held (a restore or an update is under way): nothing is written. */
  held(): boolean;
}

/** A session as a port. `held` is the shell's `editsHeld`. */
export function sessionPort(session: ProfileSession, viewer: string, held: () => boolean): SharePort {
  return {
    viewer,
    snapshot: () => session.snapshot(),
    access: (snap) => calendarAccess(snap, session.fathom(), null),
    save: (requests, options) => session.fathom().saveMany(requests, options),
    held,
  };
}

/**
 * The port a community host asks for each time it needs the family calendar. The session and the person are read at that moment, never when the host is made:
 * a host built before the session opens must still find it, and a new session snapshot must not mean a new host (which would close the form being filled in).
 * The port belongs to `profileId`, the profile the host was built for: when the open profile is another one (a switch that has not yet closed the old host) there is no port,
 * so one guardian's rule is never planned or saved through another's session.
 */
export function lazyPort(profileId: string, current: () => { session: ProfileSession | null; person: string; profileId: string | null }, held: () => boolean): () => SharePort | null {
  return () => {
    const open = current();
    return open.profileId === profileId && open.session && !open.session.closed ? sessionPort(open.session, open.person, held) : null;
  };
}
