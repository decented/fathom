import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../../core';
import StillReads from './StillReads.svelte';

// What the Devices screen says under a device removed without new keys (04 §6). Which device that is, is judged in roots-owed.test.ts.
const mocks = vi.hoisted(() => ({ waits: null as { pubkey: string; name: string } | null, role: 'guardian' as 'guardian' | 'adult', unheard: [] as { name: string; several: boolean }[] }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return { profile: { role: mocks.role } }; } } }));
vi.mock('../../app/list-device', () => ({ waitsForListing: () => mocks.waits }));
vi.mock('../../app/unread-guardians', () => ({ stillUnheard: () => mocks.unheard }));
const line = (waits: typeof mocks.waits, role: typeof mocks.role = 'guardian', hours = 0, removable = true): string => { mocks.waits = waits; mocks.role = role; return render(StillReads, { props: { snapshot: {} as Snapshot, person: 'dad', me: 'new', device: 'Dad’s old phone', since: 1_700_000_000, now: 1_700_000_000 + hours * 3600, removable } }).body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); };

describe('under a device that is gone while the vaults are still on the keys it has', () => {
  it('says that it can still read, and until when', () => {
    expect(line({ pubkey: 'mum', name: 'Mum' })).toBe('Until Mum has said yes to this device, “Dad’s old phone” can still read what your family writes.');
    expect(line({ pubkey: 'dad', name: 'Dad' })).toBe('Until you have said yes to this device, “Dad’s old phone” can still read what your family writes.');
    expect(line(null)).toBe('Fathom makes new keys by itself, because “Dad’s old phone” is gone. Until that’s done, it can still read what your family writes. Keep Fathom open and online.');
    expect(line(null, 'adult')).toContain('it can still read what you write.');
  });
  it('names whose Fathom has to be opened first, in one sentence for several people', () => {
    mocks.unheard = [{ name: 'Mum', several: false }]; expect(line(null)).toBe('“Dad’s old phone” can still read what your family writes until Mum has opened Fathom.');
    // With two devices of hers in the family, this device's message waits there for a press (05 §5).
    mocks.unheard = [{ name: 'Mum', several: true }]; expect(line(null)).toBe('“Dad’s old phone” can still read what your family writes until Mum has opened Fathom and pressed “Open them with My Signet” in Settings, Sync.');
    mocks.unheard = [{ name: 'Mum', several: true }, { name: 'Gran', several: false }]; expect(line(null)).toBe('“Dad’s old phone” can still read what your family writes until Mum and Gran have each opened Fathom. What to ask them is in Settings, Sync.');
    // The yes to this device comes first.
    expect(line({ pubkey: 'mum', name: 'Mum' })).toContain('has said yes to this device'); mocks.unheard = [];
  });
  it('after some hours says that the new keys can be made now, where the button for that is there: not before, nor while this device waits for a yes', () => {
    const PRESS = 'You can press “Remove this device” below to change your keys now. What you write here from then on it can’t read. What a child’s phone writes it may still read until the wait is over.';
    mocks.unheard = [{ name: 'Mum', several: false }]; expect(line(null, 'guardian', 7)).toBe(`“Dad’s old phone” can still read what your family writes until Mum has opened Fathom. ${PRESS}`); mocks.unheard = [];
    // With nobody to wait for, it is the servers; then others don't see what is written until one has the new keys.
    const SERVERS = 'This is taking long. Most likely no server has taken the new keys yet. You can press “Remove this device” below to use them now. Until a server has them, your';
    expect(line(null, 'guardian', 7)).toContain(`${SERVERS} family may not see`); expect(line(null, 'adult', 7)).toContain(`${SERVERS} other devices may not see`);
    for (const no of [line(null, 'guardian', 5), line(null, 'guardian', 7, false), line(null, 'guardian', -50), line({ pubkey: 'mum', name: 'Mum' }, 'guardian', 7), line({ pubkey: 'dad', name: 'Dad' }, 'guardian', 7)]) expect(no).not.toContain('“Remove this device”');
  });
  it('stands on the row only until that removal is under way: then the row says what it says of any removal', () => {
    const page = readFileSync('src/lib/ui/settings/DevicesSection.svelte', 'utf8');
    expect(page).toMatch(/owes = removing !== d\.device \? stillReads\.find/); expect(page).toMatch(/\{#if owes\}<StillReads /); expect(page).toMatch(/removable=\{removing === null && removable\.includes\(d\.device\)\}/); expect(page).toMatch(/rootsOwed\(live\.value, profile\.person, profile\.device\)/);
  });
});
