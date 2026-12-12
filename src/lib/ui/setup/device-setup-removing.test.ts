import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { deviceSetupReference } from './device-setup-profile-reference';
import { moreToComeShown, removalPane, removeFailedShown } from './device-setup-pending-pane';

// A row already marked for removal (`rm1:`), opened from the picker (02 §3): the removal is committed, so the screen offers Remove only, whether or not a Remove has run in this screen. The screen
// is told by the picker, never by `knownRemoval`, which a cold open does not have. Server rendering does not run `onMount`, so what the pane offers is a plain function (`removalPane`), tested on its own,
// and the screens are rendered from the state a cold open leaves (nothing run yet) with the picker's mark passed in; the wiring from the picker to the screen is read from the source.
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: Pending } = await import('./DeviceSetupPending.svelte');
const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
const clock = { nowSeconds: () => 100 }, timers = { schedule: () => () => {} };
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!.trim());
const ids = { profile: 'a'.repeat(32), reservation: 'b'.repeat(32) };
const cold = (patch: object = {}) => ({ state: { phase: 'idle', route: null, error: null, knownRemoval: null, knownRetired: false, knownCleared: false, lapsed: null, ...patch }, initialState: null, inputAvailable: true, stuck: false, close: async () => {} });
const screen = (controller: object, props: object = {}): string => render(Pending, { props: { controller: controller as never, ...ids, clock: clock as never, timers: timers as never, onfinished: () => {}, ...props } }).body;

describe('what the removal confirmation offers', () => {
  const base = { gone: false, removing: false, intent: false, confirming: false };
  it('a row the picker marked is committed whatever this screen has learned: Remove only, no Keep it', () => {
    expect(removalPane({ ...base, removing: true })).toEqual({ committed: true, confirmation: true, offersKeep: false });
    expect(removalPane({ ...base, removing: true, confirming: true })).toEqual({ committed: true, confirmation: true, offersKeep: false });
  });
  it('a Remove that passed its intent in this screen is committed too', () => {
    expect(removalPane({ ...base, intent: true })).toEqual({ committed: true, confirmation: true, offersKeep: false });
  });
  it('a row not marked behaves as it did: Keep it while asking, nothing before', () => {
    expect(removalPane(base)).toEqual({ committed: false, confirmation: false, offersKeep: true });
    expect(removalPane({ ...base, confirming: true })).toEqual({ committed: false, confirmation: true, offersKeep: true });
  });
  it('a removal that finished offers none of it', () => {
    expect(removalPane({ ...base, gone: true, removing: true, intent: true, confirming: true })).toEqual({ committed: false, confirmation: false, offersKeep: true });
  });
});

describe('a cold open of a row marked for removal', () => {
  it('offers Remove only, before any Remove: no Keep it, no Continue, no Nothing is lost', () => {
    const html = screen(cold(), { removing: true, remove: true });
    expect(buttons(html)).toEqual(['Remove set-up']); expect(html).not.toContain('Nothing is lost'); expect(html).toContain('Remove this set-up?');
  });
  it('and the same after a Remove that failed, with whatever it failed on', () => {
    for (const error of [new Error('refused'), 'busy', null]) {
      const html = screen(cold({ phase: 'held', error, removalFailed: true }), { removing: true, remove: true });
      expect(buttons(html)).toEqual(['Remove set-up']); expect(html).not.toContain('Nothing is lost'); expect(html).not.toContain('Setup has paused'); expect(html).toContain("Removing this set-up didn't finish.");
    }
  });
  it('and when the screen failed for another reason (a close that did not finish), it still does not call it a pause that loses nothing', () => {
    const html = screen(cold({ phase: 'held', error: new Error('close') }), { removing: true, remove: true });
    expect(html).not.toContain('Nothing is lost'); expect(html).not.toContain('Setup has paused'); expect(buttons(html)).toEqual(['Remove set-up']);
  });
  it('a row not marked is offered what it was: Continue, and the Remove that asks first', () => {
    const html = screen(cold());
    expect(buttons(html)).toEqual(expect.arrayContaining(['Continue', 'Remove set-up']));
  });
});

describe('whether the screen says a Remove stopped', () => {
  const base = { gone: false, removalFailed: false, failed: false, erasing: false, committed: false };
  it('a screen that failed on a row whose removal is committed says so, though the controller recorded no failed Remove', () => {
    expect(removeFailedShown({ ...base, failed: true, committed: true })).toBe(true);
    expect(removeFailedShown({ ...base, failed: true, erasing: true })).toBe(true);
    expect(removeFailedShown({ ...base, removalFailed: true })).toBe(true);
  });
  it('another failure on a row that can still be kept is not a Remove that stopped, and nor is one that has gone', () => {
    expect(removeFailedShown({ ...base, failed: true })).toBe(false);
    expect(removeFailedShown({ ...base, committed: true })).toBe(false);
    expect(removeFailedShown({ ...base, gone: true, removalFailed: true, failed: true, committed: true })).toBe(false);
  });
  it('the screen reads these, not its own copy', () => {
    expect(read('./DeviceSetupPending.svelte')).toMatch(/removeFailedShown\(\{ gone, removalFailed: !!view\.removalFailed, failed, erasing, committed \}\)/);
  });
});

describe('the sentence about what is still to come, on the paused screen', () => {
  const base = { holding: false, removeFailed: false, unsent: false, confirmation: false, phase: 'incoming', busy: false };
  it('is there before Continue, and not once it is pressed', () => {
    expect(moreToComeShown(base)).toBe(true);
    expect(moreToComeShown({ ...base, busy: true })).toBe(false);
  });
  it('is not there on a hold, a removal, or a screen that is going', () => {
    for (const patch of [{ holding: true }, { removeFailed: true }, { unsent: true }, { confirmation: true }, { phase: 'removing' }, { phase: 'closing' }, { phase: 'closed' }]) expect(moreToComeShown({ ...base, ...patch })).toBe(false);
  });
  it('the screen reads this, with its own busy', () => {
    expect(read('./DeviceSetupPending.svelte')).toMatch(/moreToComeShown\(\{ holding, removeFailed, unsent, confirmation: pane\.confirmation, phase: view\.phase, busy \}\)/);
  });
});

describe('the picker tells the screen', () => {
  it('reads the mark from the row: only an rm1: marker is removing', () => {
    expect(deviceSetupReference({ id: ids.profile, deviceSetup: ids.reservation } as never)?.removing).toBe(false);
    expect(deviceSetupReference({ id: ids.profile, deviceSetup: 'rm1:' + ids.reservation } as never)?.removing).toBe(true);
  });
  it('passes it from the picker, through the shell and the frame, to the screen', () => {
    expect(read('../profile/ProfilePicker.svelte')).toMatch(/shell\.continueDeviceSetup\(reference\.profile, reference\.reservation, true, reference\.removing\)/);
    expect(read('../shell/shell.svelte.ts')).toMatch(/continueDeviceSetup\(profile: string, reservation\?: string, remove = false, removing = false\)[\s\S]{0,400}\.\.\.\(removing \? \{ removing \} : \{\}\)/);
    expect(read('../shell/DeviceSetupFrame.svelte')).toMatch(/removing=\{owner\.removing === true\}/);
    expect(read('./DeviceSetupPending.svelte')).toMatch(/removalPane\(\{ gone, removing: removing \|\| !!view\.routeMarked, intent: !!view\.knownRemoval\?\.intent, confirming \}\)/);
  });
  it('does not resume a row that is marked for removal', () => {
    expect(read('./DeviceSetupPending.svelte')).toMatch(/if \(!remove && !removing\) void resume\(\);/);
  });
});
