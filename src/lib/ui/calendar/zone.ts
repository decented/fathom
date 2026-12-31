import { wallToInstant } from '../../core/calendar';
import type { CalendarForm } from './form';

// The time zone box takes a zone name, or a city that names exactly one zone ("New York").

export const zoneNames = (): string[] => Intl.supportedValuesOf('timeZone');

const known = (tz: string): boolean => {
  try { wallToInstant({ date: '2026-01-01', time: '12:00', tz }); return true; } catch { return false; }
};
const plain = (text: string): string => text.replaceAll('_', ' ').toLowerCase();

/** The zone meant by what was typed; what was typed when it names none, or more than one. A blank stays blank. */
export function resolveZone(text: string): string {
  const typed = text.trim();
  if (typed === '' || known(typed)) return typed;
  const matches = zoneNames().filter((zone) => plain(zone.slice(zone.lastIndexOf('/') + 1)) === plain(typed));
  return matches.length === 1 ? matches[0]! : typed;
}

export const withZones = (form: CalendarForm): CalendarForm => ({ ...form, zone: resolveZone(form.zone), endZone: resolveZone(form.endZone) });
