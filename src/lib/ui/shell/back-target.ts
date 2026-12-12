import { calendarBackTarget, calendarEventHref, carryItemQuery } from '../calendar/navigation';
import { isBareRoute } from './nav';

// Hardware Back on Android (docs/android-trial.md, "Hardware Back"). The page decides where Back goes; the phone only follows. The answer is the in-app PARENT of the screen
// showing now, never the web view's history: history holds first-run, lock and capture entries that Back must not return to, and says nothing about what the layout is showing.

/** What the layout is showing, apart from the address. `covered`: not a route's own screen but the update notice, a failed start, a device set-up frame, a loading screen or the handover cover. `session`: a profile is open and its app frame is showing
 * (a profile that is locked, or in the picker, or still finishing first run, is not). */
export interface BackShell {
  covered: boolean;
  calendarFrom?: string | null | undefined;
  session: boolean;
}

const HEX64 = /^[0-9a-f]{64}$/;
// The settings pages that have a page of their own below them (the others have none, so Back from anything under them is Settings).
const NESTED_SETTINGS = new Set(['family', 'this-device']);

const ownerOf = (params: URLSearchParams): string => {
  const owner = params.get('owner');
  return owner !== null && HEX64.test(owner) ? `owner=${owner}` : '';
};
const withQuery = (path: string, ...parts: string[]): string => {
  const query = parts.filter((p) => p !== '').join('&');
  return query === '' ? path : `${path}?${query}`;
};

/**
 * The address Back goes to from `url`, or null when Back is not ours: the lock, the picker, the handover cover, a device set-up frame, any bare route (`/setup/*`, and `/verify` with no profile open) and Today itself.
 * With null Android does what it does without us (leaves the app). A target is a screen the person can use: never a set-up, a capture or a pairing address.
 */
export function backTarget(url: URL, shell: BackShell): string | null {
  if (shell.covered) return null;
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  if (isBareRoute(path)) return path.startsWith('/verify') && shell.session ? '/timeline' : null;
  if (!shell.session || path === '/') return null;
  const q = url.searchParams;
  const [, section, a, b, c] = path.split('/');
  const depth = path.split('/').length - 1;
  switch (section) {
    case 'settings':
      if (depth === 1) return '/';
      return a !== undefined && NESTED_SETTINGS.has(a) && depth >= 3 ? `/settings/${a}` : '/settings';
    case 'calendar':
      if (depth === 1) return '/';
      // The editor of an event goes back to the event (the occurrence it was opened on), not to the list.
      if (a === 'event' && b !== undefined && c !== undefined && depth === 5 && path.endsWith('/edit')) {
        const occurrence = q.get('occurrence');
        return calendarEventHref(b, c, occurrence ?? undefined, calendarBackTarget(q));
      }
      return calendarBackTarget(q, shell.calendarFrom) ?? '/calendar';
    case 'log':
      if (depth === 1) return calendarBackTarget(q) ?? '/';
      if (depth === 3 && b === 'edit' && a !== undefined) return `/log/${a}${carryItemQuery(q)}`;
      return depth === 2 && a !== 'new' ? calendarBackTarget(q) ?? '/log' : '/log';
    case 'plan':
      if (depth === 1) return '/';
      // A project's form goes back to the project (with the owner and calendar page it carried); an item opened from the calendar goes back to that calendar page.
      if (a === 'project' && b !== undefined && b !== 'new' && depth === 4 && path.endsWith('/edit')) return `/plan/project/${b}${carryItemQuery(q)}`;
      return calendarBackTarget(q) ?? '/plan';
    case 'timeline': {
      if (depth > 1) return '/';
      const portfolio = q.get('portfolio');
      const proof = q.get('proof');
      if (portfolio !== null) return q.has('edit') && portfolio !== '' && portfolio !== 'new' ? withQuery('/timeline', `portfolio=${encodeURIComponent(portfolio)}`, ownerOf(q)) : '/timeline';
      if (proof !== null) return proof !== '' ? withQuery('/timeline', `portfolio=${encodeURIComponent(proof)}`, ownerOf(q)) : '/timeline';
      return '/';
    }
    default:
      return '/';
  }
}
