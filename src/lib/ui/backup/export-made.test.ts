import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginDeviceExport } from '../device-files';
import { exportAskedKey, exportSettingKeys, lastExportKey } from '../../app/device-db';
import { afterSave, askedBefore, confirmSaved, keepAsked } from './export-made';

// Spec 05 §9: the time of the last export moves only when the file is known to be saved. A browser never says what became of a download.
afterEach(() => { vi.unstubAllEnvs(); });
const MADE = { bytes: 3, large: false, damaged: 0 }, AT = 1_800_000_000;

/** A browser page whose download link does nothing the page can see, as when the person cancels the download or the disk is full. */
function browserPage() {
  const click = vi.fn();
  const win = { document: { createElement: () => ({ click }) }, URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }, setTimeout: () => 0 } as unknown as Window & typeof globalThis;
  return { win, click };
}

describe('an export saved by a browser download', () => {
  it('is not noted as a backup when the download only started, and is once the person says the file is there', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'web');
    const { win, click } = browserPage(), file = (await beginDeviceExport(win, 'fathom-2027-01-15.fathom'))!;
    await file.sink.write(new Uint8Array([1, 2, 3]));
    const saved = (await file.finish())!, note = vi.fn(async () => true);
    expect(click).toHaveBeenCalledTimes(1);
    const view = await afterSave(saved, MADE, AT, note);
    expect(note).not.toHaveBeenCalled();
    expect(view).toEqual({ kind: 'check', at: AT, failed: false, name: 'fathom-2027-01-15.fathom', ...MADE });
    if (view.kind !== 'check') throw Error('unreachable');
    expect(await confirmSaved(view, note)).toEqual({ kind: 'saved', noted: true, name: 'fathom-2027-01-15.fathom', ...MADE });
    expect(note.mock.calls).toEqual([[AT]]);
  });

  it('keeps the question when the answer could not be stored', async () => {
    const view = { kind: 'check', at: AT, failed: false, name: 'a.fathom', ...MADE } as const;
    expect(await confirmSaved(view, async () => false)).toEqual({ ...view, failed: true });
  });
});

it('a save the platform reports finished is noted at once, stored or not', async () => {
  for (const stored of [true, false]) {
    const note = vi.fn(async () => stored);
    expect(await afterSave({ name: null }, MADE, AT, note)).toEqual({ kind: 'saved', noted: stored, name: null, ...MADE });
    expect(note).toHaveBeenCalledTimes(1);
  }
});

describe('the question after a browser download', () => {
  const settings = () => { const rows = new Map<string, string>(); return { rows, setting: async (key: string) => rows.get(key) ?? null, putSetting: async (key: string, value: string | null) => { if (value === null) rows.delete(key); else rows.set(key, value); } }; };
  const CHECK = { kind: 'check', at: AT, failed: false, name: 'fathom-2027-01-15.fathom', ...MADE } as const;
  it('is asked again when the screen comes back, until it is answered or a later export replaces it', async () => {
    const db = settings();
    await keepAsked(db, 'p1', CHECK);
    expect(await askedBefore(db, 'p1')).toEqual(CHECK); expect(await askedBefore(db, 'p2')).toBeNull();
    // An answer that could not be stored is still a question, without its failure.
    await keepAsked(db, 'p1', { ...CHECK, failed: true }); expect(await askedBefore(db, 'p1')).toEqual(CHECK);
    await keepAsked(db, 'p1', { ...CHECK, at: AT + 5, name: null }); expect(await askedBefore(db, 'p1')).toMatchObject({ at: AT + 5, name: null });
    await keepAsked(db, 'p1', { kind: 'saved', noted: true, name: null, ...MADE }); expect(await askedBefore(db, 'p1')).toBeNull(); expect(db.rows.size).toBe(0);
  });
  it('leaves the last export unread while nothing is asked, so a read that fails is told by the line that shows it', async () => {
    const read = vi.fn(async (): Promise<string | null> => null);
    expect(await askedBefore({ ...settings(), setting: read }, 'p1')).toBeNull();
    expect(read.mock.calls).toEqual([[exportAskedKey('p1')]]);
  });
  it('is dropped when an export has been noted since, and when what was kept can\'t be read', async () => {
    const db = settings();
    await keepAsked(db, 'p1', CHECK); await db.putSetting(lastExportKey('p1'), String(AT)); expect(await askedBefore(db, 'p1')).toBeNull();
    await db.putSetting(exportAskedKey('p2'), '{"at":-1}'); expect(await askedBefore(db, 'p2')).toBeNull();
    await db.putSetting(exportAskedKey('p2'), 'x'); expect(await askedBefore(db, 'p2')).toBeNull();
    expect(exportSettingKeys).toContain(exportAskedKey);
  });
  it('reads the last export only when a question waits, so a failed read is left for the screen to report', async () => {
    const db = settings(), read = vi.fn((key: string) => db.setting(key));
    expect(await askedBefore({ ...db, setting: read }, 'p1')).toBeNull(); expect(read.mock.calls).toEqual([[exportAskedKey('p1')]]);
    await keepAsked(db, 'p1', CHECK); expect(await askedBefore({ ...db, setting: read }, 'p1')).toEqual(CHECK); expect(read).toHaveBeenCalledWith(lastExportKey('p1'));
  });
});
