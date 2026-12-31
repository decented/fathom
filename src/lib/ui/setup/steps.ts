import type { FirstRunStateName, UnfinishedSetup } from '../../app/first-run';

// Where first run is, as screens (spec 15 §2, 01 §4 "Resuming, in detail"; plan Task 14). Pure functions over what the shell already knows, so a
// reopened tab lands on the step the saved progress calls for, and every waiting state is worded from the scheduler's own state.

/** Where Continue goes for an unfinished setup. `corrupt` and anything else without a screen of its own go to the picker, which offers Remove. */
export function stepHref(next: UnfinishedSetup['next']): string {
  switch (next) {
    case 'allow-always':
    case 'work':
      return '/setup/working';
    case 'used-before':
      return '/setup/used-before';
    case 'setup':
      return '/setup/style';
    case 'restore':
      return '/setup/restore';
    case 'join':
      return '/setup/invited';
    case 'corrupt':
      return '/';
  }
}

export type SetupRoute = 'welcome' | 'sign-in' | 'used-before' | 'style' | 'who' | 'working' | 'restore' | 'invited' | 'other';

export function setupRoute(pathname: string): SetupRoute {
  const p = pathname.replace(/\/+$/, '');
  switch (p) {
    case '/setup':
      return 'welcome';
    case '/setup/sign-in':
      return 'sign-in';
    case '/setup/used-before':
      return 'used-before';
    case '/setup/style':
      return 'style';
    case '/setup/who':
      return 'who';
    case '/setup/working':
      return 'working';
    case '/setup/restore':
      return 'restore';
    case '/setup/invited':
      return 'invited';
    default:
      return 'other';
  }
}

/** The states in which the profile's name is still a placeholder (the first characters of the person's key), not something to show a person. A join has a name
 *  once the invitation is found: the managing guardian wrote it in the family record, and it is saved with `joinFound`. */
const BEFORE_NAME: readonly (FirstRunStateName | null)[] = ['paired', 'signedIn', 'asked', 'usedBefore', 'joinFinding'];

/** Whether the person has chosen the name yet. Unreadable progress (`null`) is taken to have, since the registry's name is all there is to show. */
export const nameChosen = (state: FirstRunStateName | null): boolean => state === null || !BEFORE_NAME.includes(state);

/** The screens that belong to one particular step of one particular setup; the others (welcome, sign-in, restore from a file) stand on their own. */
const STEP_ROUTES: readonly SetupRoute[] = ['used-before', 'style', 'who', 'working'];

const ALLOWED: Record<UnfinishedSetup['next'], readonly SetupRoute[]> = {
  'allow-always': ['working'],
  work: ['working'],
  'used-before': ['used-before'],
  setup: ['style', 'who'],
  restore: ['restore'],
  // The join screen also stands on its own before sign-in (an invite link opened), so it is not one of the step screens a missing focus sends away from.
  join: ['invited'],
  corrupt: [],
};

/**
 * Where a first-run screen must send the person instead, or null if it may stay. A step screen belongs to the setup in focus: with none it has
 * nothing to show (finished, removed, or never begun), and with one it must be the screen for the saved state. This is what makes a reload
 * mid-flow resume at the right step, whatever address the tab had.
 */
export function guardTarget(pathname: string, focus: UnfinishedSetup | null, hasProfiles: boolean): string | null {
  const route = setupRoute(pathname);
  const isStep = STEP_ROUTES.includes(route);
  if (focus === null) return isStep ? (hasProfiles ? '/' : '/setup') : null;
  if (ALLOWED[focus.next].includes(route)) return null;
  return isStep ? stepHref(focus.next) : null;
}
