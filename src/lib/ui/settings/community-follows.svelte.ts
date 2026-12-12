import type { Follow } from '../../app/communities';
import type { DeviceDb } from '../../app/device-db';

// The calendars the open profile follows, for the one place outside Settings, Communities that has to say so: "Where your data goes" (spec 14 §10). A profile that is a child's
// follows none. The Communities screen keeps it current; the wording screens only read it, so they never touch the network or the follow list's storage themselves.

/** What the wording screens need of a follow: its type says which sentence names its relays (spec 09 B.9). */
type Listed = Pick<Follow, 'id' | 'title' | 'relays'> & { type?: Follow['type'] };

class CommunityFollows {
  /** The profile these follows belong to, so a screen never shows another profile's. */
  profile = $state('');
  follows = $state.raw<readonly Listed[]>([]);

  set(profile: string, follows: readonly Listed[]): void {
    this.profile = profile;
    this.follows = follows;
  }
  clear(): void {
    this.set('', []);
  }
  /** What a screen of this profile says: nothing for another profile's. */
  of(profile: string | undefined): readonly Listed[] {
    return profile !== undefined && profile === this.profile ? this.follows : [];
  }
}

export const communityFollows = new CommunityFollows();

/** Loads what a profile follows from this device (storage only, no network) into `communityFollows`, unless the profile has changed meanwhile. */
export async function loadCommunityFollows(db: Pick<DeviceDb, 'setting'>, profile: string, current: () => string | undefined): Promise<void> {
  const { readCommunities } = await import('../../app/communities');
  const state = await readCommunities(db, profile);
  if (current() === profile) communityFollows.set(profile, state.follows);
}
