import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveCalendarView } from './calendar/export';
import { beginDeviceExport, pickDeviceExport, saveDeviceIcs } from './device-files';

// Actual desktop file adapter, fake native IPC: a dialog may finish after the
// restore screen has left. This does not exercise an OS dialog or either phone.
afterEach(() => vi.unstubAllEnvs());

function nativeWindow(invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>): Window & typeof globalThis {
  return { __TAURI_INTERNALS__: { invoke } } as unknown as Window & typeof globalThis;
}
const opened = { ticket: 'test-open-ticket', name: 'test.fathom', size: 3 };

describe('desktop restore file selection lifetime', () => {
  it('an already closed screen opens no native dialog', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const invoke = vi.fn(async () => null), stop = new AbortController();
    stop.abort();
    expect(await pickDeviceExport(nativeWindow(invoke), stop.signal)).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('leaving while the desktop adapter loads also opens no dialog', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const invoke = vi.fn(async () => null), stop = new AbortController();
    const selecting = pickDeviceExport(nativeWindow(invoke), stop.signal);
    stop.abort();
    expect(await selecting).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('closes a file returned by a pending dialog after the screen leaves, without reading it', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    let complete!: (value: typeof opened) => void, entered!: () => void;
    const chosen = new Promise<typeof opened>(resolve => { complete = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const invoke = vi.fn(async (command: string) => {
      if (command === 'files_begin_open') { entered(); return chosen; }
      return null;
    });
    const stop = new AbortController(), selecting = pickDeviceExport(nativeWindow(invoke), stop.signal);
    await started;
    stop.abort();
    complete(opened);
    expect(await selecting).toBeNull();
    await vi.waitFor(() => expect(invoke.mock.calls.map(([command]) => command)).toEqual(['files_begin_open', 'files_close']));
    expect(invoke).toHaveBeenLastCalledWith('files_close', { ticket: opened.ticket });
  });

  it('a native close failure after leaving does not return the abandoned file or reject the screen', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const stop = new AbortController();
    const invoke = vi.fn(async (command: string) => {
      if (command === 'files_begin_open') { stop.abort(); return opened; }
      throw new Error('close failed');
    });
    expect(await pickDeviceExport(nativeWindow(invoke), stop.signal)).toBeNull();
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['files_begin_open', 'files_close']);
  });

  it('a live selection stays readable and its owner closes it', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const invoke = vi.fn(async (command: string) => command === 'files_begin_open' ? opened : command === 'files_read' ? 'AQID' : null);
    const file = await pickDeviceExport(nativeWindow(invoke), new AbortController().signal);
    expect(file).toMatchObject({ name: opened.name, size: 3 });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['files_begin_open']);
    expect(await file!.readRange!(0, 3)).toEqual(new Uint8Array([1, 2, 3]));
    file!.close!();
    await vi.waitFor(() => expect(invoke).toHaveBeenLastCalledWith('files_close', { ticket: opened.ticket }));
  });

  it('native cancellation creates no file ticket to close', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const invoke = vi.fn(async () => null);
    expect(await pickDeviceExport(nativeWindow(invoke), new AbortController().signal)).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});


describe('completed device file saves', () => {
  it('reports the desktop close result, including a name changed while saving', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const invoke = vi.fn(async (command: string) => command === 'files_begin_save'
      ? { ticket: 'test-save-ticket', name: 'suggested.fathom' }
      : command === 'files_finish' ? 'chosen-2.fathom' : null);
    const file = await beginDeviceExport(nativeWindow(invoke), 'suggested.fathom');
    expect(await file!.finish()).toEqual({ name: 'chosen-2.fathom' });
    await file!.abort();
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['files_begin_save', 'files_finish']);
  });

  it('keeps a cancelled desktop export distinct from a completed unnamed save', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const invoke = vi.fn(async () => null);
    expect(await beginDeviceExport(nativeWindow(invoke), 'suggested.fathom')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps each omitted series ID for layer checks after saving, and reports nothing after cancellation', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const date = '2026-10-18';
    const view = { events: [{ eventId: 'series', summary: 'Swimming', start: { date } }], deadlines: [], cut: new Set(['series']) };
    const cancelled = vi.fn(async () => null);
    expect(await saveCalendarView(nativeWindow(cancelled), view, date)).toEqual([]);
    expect(cancelled.mock.calls).toHaveLength(1);
    const saved = vi.fn(async (command: string) => command === 'files_begin_save'
      ? { ticket: 'test-ics-ticket', name: 'suggested.ics' }
      : command === 'files_finish' ? 'chosen.ics' : null);
    expect(await saveCalendarView(nativeWindow(saved), view, date)).toEqual([{ eventId: 'series', summary: 'Swimming' }]);
    expect(saved.mock.calls.map(([command]) => command)).toEqual(['files_begin_save', 'files_write', 'files_finish']);
  });

  it('keeps the selected desktop calendar filename in the completed result', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const invoke = vi.fn(async (command: string) => command === 'files_begin_save'
      ? { ticket: 'test-ics-ticket', name: 'suggested.ics' }
      : command === 'files_finish' ? 'chosen.ics' : null);
    expect(await saveDeviceIcs(nativeWindow(invoke), 'BEGIN:VCALENDAR', 'suggested.ics')).toEqual({ name: 'chosen.ics' });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['files_begin_save', 'files_write', 'files_finish']);
  });
});
