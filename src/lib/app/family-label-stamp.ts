import type { FamilyLabels } from './device-db';

/** Malformed old cache metadata is repaired from the next accepted record. Equal stamps can repair cached labels or populate newly created profiles. */
export function acceptsFamilyLabels(raw: string | null, next: Pick<FamilyLabels, 'version' | 'eventId'>): boolean {
  let old: unknown;
  try { old = raw === null ? null : JSON.parse(raw); } catch { return true; }
  if (typeof old !== 'object' || old === null || Array.isArray(old)) return true;
  const stamp = old as Record<string, unknown>;
  const version = stamp['version'];
  const eventId = stamp['eventId'];
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || typeof eventId !== 'string' || !/^[0-9a-f]{64}$/.test(eventId)) return true;
  return next.version > version || (next.version === version && next.eventId <= eventId);
}
