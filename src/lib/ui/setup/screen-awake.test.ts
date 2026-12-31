import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createScreenAwake, type AwakeSentinel } from './screen-awake.svelte';

// Spec 02 §3: the display stays on while a set-up step runs, on both devices, and is let go on every way out.
const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
function world() {
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState }), locks: { released: boolean; drop(): void }[] = [];
  const request = vi.fn(async (): Promise<AwakeSentinel> => {
    let gone = (): void => {}; const lock = { released: false, drop() { gone(); } }; locks.push(lock);
    return { async release() { lock.released = true; gone(); }, addEventListener: (_type, fn) => { gone = fn; } };
  });
  const show = async (state: DocumentVisibilityState): Promise<void> => { page.visibilityState = state; page.dispatchEvent(new Event('visibilitychange')); await settle(); };
  return { page, locks, request, show, awake: createScreenAwake({ request, document: page as never }) };
}

describe('keeping the display on', () => {
  it('asks once for overlapping holders, and lets go when the last one ends', async () => {
    const w = world(), a = w.awake.hold(), b = w.awake.hold(); await settle(); expect(w.request).toHaveBeenCalledTimes(1);
    a(); a(); await settle(); expect(w.locks[0]!.released).toBe(false); b(); await settle(); expect(w.locks[0]!.released).toBe(true); expect(w.awake.unavailable).toBe(false);
  });
  it('lets go of a lock that comes after the step has ended', async () => {
    const w = world(), done = w.awake.hold(); done(); await settle(); expect(w.locks).toHaveLength(1); expect(w.locks[0]!.released).toBe(true);
    await w.show('hidden'); await w.show('visible'); expect(w.request).toHaveBeenCalledTimes(1);
  });
  it('asks again when the page is back, and not while it is hidden', async () => {
    const w = world(), done = w.awake.hold(); await settle(); await w.show('hidden'); expect(w.request).toHaveBeenCalledTimes(1); expect(w.awake.unavailable).toBe(false);
    await w.show('visible'); expect(w.request).toHaveBeenCalledTimes(2); done(); await settle(); expect(w.locks[1]!.released).toBe(true);
  });
  it('says when it can’t: no such lock, a refusal, or one the system took back while the page shows; and tries a refusal again on return', async () => {
    const none = createScreenAwake({ request: null }), end = none.hold(); await settle(); expect(none.unavailable).toBe(true); end(); expect(none.unavailable).toBe(false);
    const w = world(); w.request.mockRejectedValueOnce(new Error('low battery')); const done = w.awake.hold(); await settle(); expect(w.awake.unavailable).toBe(true);
    await w.show('hidden'); await w.show('visible'); expect(w.awake.unavailable).toBe(false); w.locks[0]!.drop(); expect(w.awake.unavailable).toBe(true); done(); expect(w.awake.unavailable).toBe(false);
  });
});

// The repository has no DOM test environment, so what each screen holds the display for is read from its source, as for the secure window.
describe('the set-up screens', () => {
  const read = (file: string): string => readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
  it.each(['DeviceSetupSource', 'DeviceSetupSourceDelivery', 'DeviceSetupTarget', 'DeviceSetupPending', 'ChildDeviceSetupSource', 'ChildDeviceSetupTarget'])('%s keeps the display on while a step runs, and asks the person to where it can’t', (name) => {
    const source = read(name + '.svelte');
    expect(source).toMatch(/\$effect\(\(\) => \{ if \(!running\) return; return awake\.hold\(\); \}\);/);
    expect(source).toMatch(/\{#if running && awake\.unavailable\}<p role="status">\{t\('setup\.device\.keepScreenOn'\)\}<\/p>\{\/if\}/);
  });
});
