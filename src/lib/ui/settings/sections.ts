import type { ProfileRole } from '../../app/profiles';
import type { MessageId } from '../t';

// The Settings sections (spec 15 §5), by who is looking. Routes are `/settings/<id>`; the index lists the ones a person has.

export type SectionId = 'me' | 'family' | 'devices' | 'storage' | 'backup' | 'this-device' | 'sync' | 'about' | 'reminders' | 'models' | 'communities' | 'calendars';

export interface Section {
  id: SectionId;
  href: string;
  label: MessageId;
  summary: MessageId;
}

const ALL: readonly Section[] = [
  { id: 'me', href: '/settings/me', label: 'settings.me', summary: 'settings.me.summary' },
  { id: 'family', href: '/settings/family', label: 'settings.family', summary: 'settings.family.summary' },
  { id: 'devices', href: '/settings/devices', label: 'settings.devices', summary: 'settings.devices.summary' },
  { id: 'storage', href: '/settings/storage', label: 'settings.storage', summary: 'settings.storage.summary' },
  { id: 'backup', href: '/settings/backup', label: 'settings.backup', summary: 'settings.backup.summary' },
  { id: 'this-device', href: '/settings/this-device', label: 'settings.thisDevice', summary: 'settings.thisDevice.summary' },
  { id: 'sync', href: '/settings/sync', label: 'settings.sync', summary: 'settings.sync.summary' },
  { id: 'reminders', href: '/settings/reminders', label: 'settings.reminders', summary: 'settings.reminders.summary' },
  { id: 'models', href: '/settings/models', label: 'models.title', summary: 'models.intro' },
  { id: 'calendars', href: '/settings/calendars', label: 'settings.calendars', summary: 'settings.calendars.summary' },
  { id: 'communities', href: '/settings/communities', label: 'settings.communities', summary: 'settings.communities.summary' },
  { id: 'about', href: '/settings/about', label: 'settings.about', summary: 'settings.about.summary' },
];

/** A child's short list (spec 15 §5 plus local reminder consent): Me, the app lock (a guardian sets it), Reminders and About. The lock is the child's "This device" page. */
const CHILD: readonly Section[] = [
  ALL[0]!,
  { id: 'this-device', href: '/settings/this-device', label: 'lock.settingsTitle', summary: 'settings.childLock.summary' },
  ALL.find((s) => s.id === 'reminders')!,
  ALL.find((s) => s.id === 'about')!,
];

/**
 * The sections a person sees. Storage is the managing guardian's, or an adult's for a family of one (spec 15 §5); everyone else has the rest. `managing` is
 * whether this person is the managing guardian of the accepted record.
 */
export function sectionsFor(role: ProfileRole, managing: boolean): readonly Section[] {
  if (role === 'child') return CHILD;
  if (role === 'adult') return ALL.map((section) => {
    if (section.id === 'family') return { ...section, label: 'solo.people', summary: 'solo.peopleIntro' };
    if (section.id === 'devices') return { ...section, summary: 'solo.deviceSummary' };
    return section;
  });
  return ALL.filter((s) => s.id !== 'storage' || managing);
}

/** The section a path belongs to, null for the index or anything else. */
export function sectionOf(pathname: string): SectionId | null {
  const m = /^\/settings\/([^/]+)/.exec(pathname.replace(/\/+$/, ''));
  const id = m?.[1];
  return ALL.find((s) => s.id === id)?.id ?? null;
}
