// Why the app could not start (M2 final review F2; spec 01 §4: stop with a message, never loop silently). The device database or a profile's store would
// not open: the person is told what happened and what to try, instead of a screen that says "Loading" for ever.

/** `blocked`: the browser refuses site storage (blocked cookies and site data, some private windows, some embedded browsers). `version`: the data on the device was written by a newer Fathom. `storage`: no room. `waiting`: another tab still holds the database open. */
export type BootProblem = 'blocked' | 'version' | 'storage' | 'waiting' | 'unknown';

/** How long the device database may take to open before the person is told it is waiting for another tab. */
export const BOOT_WAIT_MS = 10_000;

const name = (e: unknown): string => (typeof e === 'object' && e !== null && typeof (e as { name?: unknown }).name === 'string' ? (e as { name: string }).name : '');

/** The problem a failed start was, from the error the browser gave. */
export function bootProblemOf(e: unknown): BootProblem {
  switch (name(e)) {
    case 'VersionError':
      return 'version';
    case 'QuotaExceededError':
      return 'storage';
    case 'SecurityError':
    case 'InvalidStateError':
    case 'NotAllowedError':
    case 'UnknownError':
    case 'NotSupportedError':
      return 'blocked';
    default:
      // A browser with no IndexedDB at all fails with a TypeError on the missing global.
      return e instanceof TypeError ? 'blocked' : 'unknown';
  }
}
