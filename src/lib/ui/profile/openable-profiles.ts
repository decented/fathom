import type { ShellState } from '../shell/controller';

/** A reserved, unfinished or replaced profile is listed in its own recovery flow in the picker. */
export function openableProfiles(state: Pick<ShellState, 'profiles' | 'unfinished' | 'rekeys'>) {
  return state.profiles.filter(profile => !Object.hasOwn(profile, 'deviceSetup')
    && !state.unfinished.some(setup => setup.profileId === profile.id)
    && !state.rekeys.some(rekey => rekey.oldId === profile.id));
}
