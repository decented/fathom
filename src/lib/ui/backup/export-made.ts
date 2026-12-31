import { type DeviceDb, exportAskedKey, lastExportKey } from '../../app/device-db';
import type { SavedFile } from '../device-files';

// What a finished export counts as (spec 05 §9): a backup only once the file is known to be saved. A desktop or Android save reports its end; a browser download never does,
// so there the person looks for the file and says so.

export interface MadeExport { name: string | null; bytes: number; large: boolean; damaged: number }
export type ExportView = { kind: 'saved'; noted: boolean } & MadeExport | {
  /** The download has started; `at` is when the file was made, `failed` after an answer this device could not store. */
  kind: 'check'; at: number; failed: boolean } & MadeExport;

/** After the save: a reported one is noted now (`note` stores the time of the last export), a browser's waits for the person. */
export async function afterSave(saved: SavedFile, made: Omit<MadeExport, 'name'>, at: number, note: (at: number) => Promise<boolean>): Promise<ExportView> {
  if (saved.unconfirmed) return { kind: 'check', at, failed: false, name: saved.name, ...made };
  return { kind: 'saved', noted: await note(at), name: saved.name, ...made };
}

/** The person found the file: the export counts from when it was made, not from the answer. One that could not be stored can be answered again. */
export async function confirmSaved(view: Extract<ExportView, { kind: 'check' }>, note: (at: number) => Promise<boolean>): Promise<ExportView> {
  if (!await note(view.at)) return { ...view, failed: true };
  return { kind: 'saved', noted: true, name: view.name, bytes: view.bytes, large: view.large, damaged: view.damaged };
}

type Asked = Extract<ExportView, { kind: 'check' }>;
type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;
/** Keeps a download nobody has answered for with the profile's export settings, so the question outlives the screen; anything else on show ends the question. A setting that can't be stored loses only that. */
export async function keepAsked(db: Settings, profileId: string, view: ExportView): Promise<void> {
  const { kind, failed: _failed, ...asked } = { failed: false, ...view };
  try { await db.putSetting(exportAskedKey(profileId), kind === 'check' ? JSON.stringify(asked) : null); } catch { /* The screen still asks while it is open. */ }
}
/** The download the person has not answered for yet, or null: none, one that can't be read, or one a later export has overtaken. */
export async function askedBefore(db: Settings, profileId: string): Promise<Asked | null> {
  try {
    const raw = await db.setting(exportAskedKey(profileId));
    // With nothing asked the last export isn't read here: the screen reads it for its own line, and says so when it can't be read.
    if (raw === null) return null;
    const last = await db.setting(lastExportKey(profileId));
    const { at, name, bytes, large, damaged } = JSON.parse(raw) as Partial<Record<keyof Asked, unknown>>;
    const whole = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
    if (!whole(at) || !whole(bytes) || !whole(damaged) || typeof large !== 'boolean' || name !== null && typeof name !== 'string' || last !== null && Number(last) >= at) return null;
    return { kind: 'check', at, failed: false, name, bytes, large, damaged };
  } catch { return null; }
}
