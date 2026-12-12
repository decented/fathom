import type { MessageId } from '../t';

// Navigation (spec 15 §1, §7; M2 plan Task 13). Labels are message ids: the log and timeline names depend on the person's style (13 §2).

export interface NavItem {
  href: string;
  label: MessageId;
}

/** Phone bottom bar and desktop side bar (spec 15 §1); Settings has its own entry (header chip, side bar foot). */
export const PRIMARY_NAV: readonly NavItem[] = [
  { href: '/', label: 'nav.today' },
  { href: '/log', label: 'log.name' },
  { href: '/plan', label: 'nav.plan' },
  { href: '/calendar', label: 'nav.calendar' },
  { href: '/timeline', label: 'timeline.name' },
];

export const SETTINGS_NAV: NavItem = { href: '/settings', label: 'nav.settings' };

/** Where "Forgotten your PIN?" goes (15 §4). Task 10/14 fill the route; the profile id says which lock. */
export const forgottenLockHref = (profileId: string): string => `/setup/forgotten?profile=${encodeURIComponent(profileId)}`;

/** The sync panel (15 §6), opened from the indicator. Task 19 fills it. */
export const SYNC_PANEL_HREF = '/settings/sync';

/** Backup (15 §5; plan Task 19 builds the route, Task 20 its content): export now, restore, last export, the reminder. */
export const BACKUP_HREF = '/settings/backup';

/** Routes that render without a signed-in profile and without the shell's chrome: first-run flows (15 §2) and the verifier (15 §7). */
const BARE_PREFIXES = ['/setup', '/verify'];

export function isBareRoute(pathname: string): boolean {
  return BARE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export function isActive(href: string, pathname: string): boolean {
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);
}
