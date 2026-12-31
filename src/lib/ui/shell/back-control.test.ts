import { describe, expect, it } from 'vitest';
import { type BackBridge, createBackControl } from './back-control';
import { openDialogIn } from './back-dialog';
import type { BackShell } from './back-target';

const OPEN: BackShell = { covered: false, session: true };

function setup(start = '/settings/models') {
  let dialog: { closed: number; keep: boolean } | null = null;
  let url = new URL(start, 'https://localhost');
  let shell: BackShell = { ...OPEN };
  let press: () => void = () => {};
  const calls: boolean[] = [];
  const went: string[] = [];
  let failNext = false;
  const bridge: BackBridge = {
    setEnabled: async (enabled) => { calls.push(enabled); if (failNext) { failNext = false; throw new Error('native'); } },
    onPress: async (handler) => { press = handler; return () => { press = () => {}; }; },
  };
  const control = createBackControl({
    bridge,
    read: () => ({ url, shell }),
    go: (href) => void went.push(href),
    openDialog: () => (dialog === null ? null : { close: () => { dialog!.closed++; if (!dialog!.keep) dialog = null; } }),
  });
  const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return {
    control, calls, went, settle,
    show(href: string, next: Partial<BackShell> = {}) { url = new URL(href, 'https://localhost'); shell = { ...OPEN, ...next }; control.sync(); },
    press: () => press(),
    /** A modal dialog opens (what the observer reports to `sync`) or closes by itself. */
    dialog(open: boolean, keep = false) { dialog = open ? { closed: 0, keep } : null; control.sync(); },
    closedCount: () => dialog?.closed ?? 0,
    failNext: () => { failNext = true; },
  };
}

describe('telling the phone whether Back is ours', () => {
  it('switches Back on when a screen with a parent shows, and off when the lock, the picker, a cover or Today shows, and only when that changes', async () => {
    const t = setup('/');
    t.control.sync();
    await t.settle();
    expect(t.calls).toEqual([]); // Today: the phone starts with Back not ours
    t.show('/log');
    await t.settle();
    t.show('/log/e1');
    t.show('/plan');
    await t.settle();
    expect(t.calls).toEqual([true]);
    t.show('/plan', { covered: true }); // the handover cover
    await t.settle();
    t.show('/plan', { session: false }); // the lock
    await t.settle();
    t.show('/settings');
    await t.settle();
    t.show('/', { session: true });
    await t.settle();
    expect(t.calls).toEqual([true, false, true, false]);
  });

  it('is off on a first-run page and on the verifier with no profile open', async () => {
    const t = setup('/log');
    t.control.sync();
    await t.settle();
    expect(t.calls).toEqual([true]);
    t.show('/setup/sign-in', { session: false });
    await t.settle();
    t.show('/verify', { session: false });
    await t.settle();
    expect(t.calls).toEqual([true, false]);
    t.show('/verify', { session: true });
    await t.settle();
    expect(t.calls).toEqual([true, false, true]);
  });

  it('asks again after a failed call', async () => {
    const t = setup('/log');
    t.failNext();
    t.control.sync();
    await t.settle();
    t.control.sync();
    await t.settle();
    expect(t.calls).toEqual([true, true]);
  });

  it('never switches Back on when the press cannot be heard', async () => {
    let called = 0;
    const control = createBackControl({
      bridge: { setEnabled: async () => void called++, onPress: async () => { throw new Error('no listener'); } },
      read: () => ({ url: new URL('https://localhost/log'), shell: OPEN }),
      go: () => {},
    });
    control.sync();
    await new Promise((r) => setTimeout(r, 0));
    expect(called).toBe(0);
  });
});

describe('a press the phone hands over', () => {
  it('opens the parent of the screen showing now', async () => {
    const t = setup('/settings/this-device/connect');
    t.control.sync();
    await t.settle();
    t.press();
    expect(t.went).toEqual(['/settings/this-device']);
    t.show('/calendar/new?capture=1');
    t.press();
    expect(t.went).toEqual(['/settings/this-device', '/calendar']);
  });

  it('with no parent after all, does not navigate and switches Back off, so the next press is the phone\'s', async () => {
    const t = setup('/log');
    t.control.sync();
    await t.settle();
    expect(t.calls).toEqual([true]);
    t.show('/log', { covered: true }); // changed between the last sync and the press
    t.press();
    await t.settle();
    expect(t.went).toEqual([]);
    expect(t.calls).toEqual([true, false]);
  });

  it('is ignored once stopped, and stopping gives Back to the phone', async () => {
    const t = setup('/log');
    t.control.sync();
    await t.settle();
    t.control.stop();
    await t.settle();
    t.press();
    expect(t.went).toEqual([]);
    expect(t.calls).toEqual([true, false]);
  });
});

// Trial 35 on the Pixel: with the "Hand over this device?" dialog open Back needed one or two presses before the app went to the background, and with "Stop following ..." open it closed
// the dialog and also left the page. The rule: while a modal dialog is open Back is ours, a press closes the topmost dialog as Cancel or Escape would, and does nothing else.
describe('a modal dialog is open', () => {
  it('on Today: Back is ours while it shows, a press closes it and goes nowhere, and the press after that is the phone\'s', async () => {
    const t = setup('/');
    t.control.sync();
    await t.settle();
    expect(t.calls).toEqual([]); // Today alone: Back is Android's
    t.dialog(true);
    await t.settle();
    expect(t.calls).toEqual([true]);
    t.press();
    await t.settle();
    expect(t.went).toEqual([]);
    expect(t.calls).toEqual([true, false]); // closed: Today has no parent, so Back is given back to the phone
  });

  it('on a sub-page: a press closes the dialog and does not leave the page; the next press goes to the parent', async () => {
    const t = setup('/settings/communities');
    t.control.sync();
    await t.settle();
    expect(t.calls).toEqual([true]);
    t.dialog(true);
    await t.settle();
    t.press();
    await t.settle();
    expect(t.went).toEqual([]);
    expect(t.closedCount()).toBe(0); // the dialog is gone
    expect(t.calls).toEqual([true]); // the page still has a parent, so Back stays ours
    t.press();
    expect(t.went).toEqual(['/settings']);
  });

  it('a dialog that stays open keeps Back ours, and each press only tries to close it', async () => {
    const t = setup('/');
    t.dialog(true, true);
    await t.settle();
    t.press();
    t.press();
    await t.settle();
    expect(t.went).toEqual([]);
    expect(t.closedCount()).toBe(2);
    expect(t.calls).toEqual([true]);
  });

  it('closing a dialog some other way (a tap on its Cancel) hands Back back on Today', async () => {
    const t = setup('/');
    t.dialog(true);
    await t.settle();
    t.dialog(false);
    await t.settle();
    expect(t.calls).toEqual([true, false]);
  });

  it('over a cover: the press closes the dialog, and once it has closed Back is the phone\'s again', async () => {
    const t = setup('/log');
    t.show('/log', { covered: true });
    await t.settle();
    t.dialog(true);
    await t.settle();
    t.press();
    await t.settle();
    expect(t.went).toEqual([]);
    expect(t.calls).toEqual([true, false]);
  });
});

describe('the dialog Back closes', () => {
  const fake = (cancelled: boolean) => { const log: string[] = []; return { log, el: { dispatchEvent: (e: Event) => { log.push(e.type); return !cancelled; }, close: () => void log.push('close') } }; };

  it('is the last open dialog on the page, and none when none is open', () => {
    expect(openDialogIn({ querySelectorAll: () => [] })).toBeNull();
    const a = fake(false), b = fake(false);
    openDialogIn({ querySelectorAll: () => [a.el, b.el] })!.close();
    expect(a.log).toEqual([]);
    expect(b.log).toEqual(['cancel', 'close']);
  });

  it('closes as Escape does: the dialog may refuse the cancel event', () => {
    const d = fake(true);
    openDialogIn({ querySelectorAll: () => [d.el] })!.close();
    expect(d.log).toEqual(['cancel']);
  });
});

describe('the wiring', () => {
  it('asks for Back only in the Android build, after what it shows is known, and reads the screen at the press', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/routes/+layout.svelte', 'utf8');
    expect(src).toMatch(/import\.meta\.env\.VITE_FATHOM_TARGET === 'android'[\s\S]*import\('\$lib\/ui\/shell\/back-android'\)/);
    expect(src).toContain('covered: !!(shell.updatedElsewhere || shell.boot || shell.privateSetup || shell.setupMode !== \'ordinary\' || handover)');
    expect(src).toContain("session: screen === 'open' && !unfinishedOpen");
    // Cancel on the pairing screen replaces its entry: Back from This device must not return to a pairing that starts at once.
    expect(readFileSync('src/lib/ui/settings/SignerAgain.svelte', 'utf8')).toMatch(/back = \$derived\(removal \? '\/settings\/devices' : '\/settings\/this-device'\)[^]*shell\.navigate\(back, \{ replaceState: true \}\)/);
  });
});
