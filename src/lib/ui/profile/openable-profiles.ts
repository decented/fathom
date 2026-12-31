import type { ProfileRow } from '../../app/profiles';
import type { ShellState } from '../shell/controller';

/** A reserved, unfinished or replaced profile is listed in its own recovery flow in the picker. */
export function openableProfiles(state: Pick<ShellState, 'profiles' | 'unfinished' | 'rekeys'>) {
  return state.profiles.filter(profile => !Object.hasOwn(profile, 'deviceSetup')
    && !state.unfinished.some(setup => setup.profileId === profile.id)
    && !state.rekeys.some(rekey => rekey.oldId === profile.id));
}

/** A child's profile the family doesn't have (01 §5), for the screens that can't ask the family: by its mark, unless a guardian's profile last saw that the family has it after all. */
export const notInFamily = (p: Pick<ProfileRow, 'unlisted' | 'inFamily'>): boolean => p.unlisted === true && p.inFamily !== true;

/** Whether the child has a profile of their own on this device that can be opened: not one the family doesn't have. */
export const childHere = (state: Parameters<typeof openableProfiles>[0], child: string): boolean => openableProfiles(state).some((p) => p.role === 'child' && p.person === child && !notInFamily(p));

/**
 * Whether a no to a child's new device still has to be told (15 §3): until the child has a profile here again, and of one that was already begun and is `kept`, until that is removed.
 */
export const noStillTold = (state: Parameters<typeof openableProfiles>[0], { child, kept }: { child: string; kept: boolean }): boolean =>
  !childHere(state, child) && (!kept || openableProfiles(state).some((p) => p.role === 'child' && p.person === child && notInFamily(p)));
