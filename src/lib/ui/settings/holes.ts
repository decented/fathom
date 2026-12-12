import { type DeviceDb, holesDoneKey } from '../../app/device-db';
import type { CutAway } from '../../app/child-devices';

// Settings, Devices: the line about saved items a recovery cut from a retired device of the person's own (spec 15 §4). The number is true for as long as the rows are
// held and nothing the person can do changes it, so the line has a Done, as the reminder to disconnect in My Signet has (ui/setup/reminder.ts). Done is kept in the device
// settings, for this profile, per retired device and per count: the line shows again only if the count of that device grows later. The count stays in the Sync panel.

type Reader = Pick<DeviceDb, 'setting'>;
type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;

/** The count dismissed per retired device (hex key). Anything unreadable counts as nothing dismissed. */
export type HolesDone = Readonly<Record<string, number>>;

export async function readHolesDone(db: Reader, profileId: string): Promise<HolesDone> {
  const raw = await db.setting(holesDoneKey(profileId));
  if (raw === null) return {};
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return {};
    const out: Record<string, number> = {};
    for (const [device, count] of Object.entries(v)) if (/^[0-9a-f]{64}$/.test(device) && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) out[device] = count;
    return out;
  } catch {
    return {};
  }
}

/** The retired devices whose line is still to show: a count that grew past the one dismissed, or one never dismissed. */
export function holesToShow(holes: readonly CutAway[], done: HolesDone): CutAway[] {
  return holes.filter((h) => h.count > (done[h.device] ?? 0));
}

/** Done: what was on screen is dismissed at the count shown (never lowering a count dismissed before). Returns what is now kept. */
export async function markHolesDone(db: Settings, profileId: string, shown: readonly CutAway[]): Promise<HolesDone> {
  const done: Record<string, number> = { ...(await readHolesDone(db, profileId)) };
  for (const h of shown) done[h.device] = Math.max(done[h.device] ?? 0, h.count);
  await db.putSetting(holesDoneKey(profileId), JSON.stringify(done));
  return done;
}
