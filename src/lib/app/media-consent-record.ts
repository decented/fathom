import type { FamilyRecord } from '../core/family/record';

// Media consent follows the family record (spec 05 §1, M4 task 8). The media warning is confirmed in the dialog that signs the record version naming the media
// servers (storage-mode.ts), so an accepted mode-2 record with at least one media server is that confirmation, on every device of the family. The "version
// that set the media list" is the first record of the run of consecutive versions that are mode 2 with this same set of servers: a later version that changes
// nothing about the media list (a new member, a relay change) keeps the consent; a changed list, or a pass through mode 1, is a new confirmation. A family
// declines by naming no media servers (then an entry syncs with its media marked "on this device only", spec 05 §5); a profile cannot stop the record's consent.

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));

/** The event id of the record version that set the media list the newest record names, or null when the newest record is not mode 2 with a media server. */
export function mediaConsentVersion(records: readonly Pick<FamilyRecord, 'eventId' | 'storage'>[]): string | null {
  const newest = records.at(-1);
  if (!newest || newest.storage.mode !== 2 || newest.storage.media.length === 0) return null;
  const media = newest.storage.media;
  let setter = newest.eventId;
  for (let i = records.length - 2; i >= 0; i--) {
    const earlier = records[i]!;
    if (earlier.storage.mode !== 2 || !sameSet(earlier.storage.media, media)) break;
    setter = earlier.eventId;
  }
  return setter;
}
