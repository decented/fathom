import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// What the device set-up screens offer, as the server renderer draws them (the repository has no DOM test environment; the presses themselves are driven by the e2e flows).
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));

const { default: Target } = await import('./DeviceSetupTarget.svelte');
const { default: Pending } = await import('./DeviceSetupPending.svelte');
const { default: Delivery } = await import('./DeviceSetupSourceDelivery.svelte');
const { default: Source } = await import('./DeviceSetupSource.svelte');
const { DeviceSetupSourceTransferHeld } = await import('../../app/device-setup-source-transfer');

const clock = { nowSeconds: () => 100 }, timers = { schedule: () => () => {} };
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!.trim());
const saved = { profile: 'a'.repeat(32), reservation: 'b'.repeat(32), hello: 'staged', held: null };
const stored = { known: { added: 1, nativeStarted: true }, result: { kind: 'stored' } };
const target = (state: object, oncontinue?: () => void): string => {
  const controller = { state: { phase: 'pending', uri: null, dialogue: null, error: null, pending: saved, ...state }, inputAvailable: true, close: async () => {} };
  return render(Target, { props: { entry: { kind: 'camera', controller } as never, clock: clock as never, timers: timers as never, ...(oncontinue ? { oncontinue } : {}) } }).body;
};

describe('the new device, once its setup data is stored', () => {
  it('offers Continue on the same screen as the words that ask for it', () => {
    const html = target({ input: stored }, () => {});
    expect(html).toContain('Setup data is saved on this device. Continue to finish setup.');
    expect(buttons(html)).toEqual(['Continue', 'Receive setup data', 'Cancel']);
  });
  it('does not offer Continue before anything is stored', () => {
    expect(buttons(target({ input: { known: stored.known, result: { kind: 'waiting' } } }, () => {}))).toEqual(['Receive setup data', 'Cancel']);
    expect(buttons(target({}, () => {}))).toEqual(['Receive setup data', 'Cancel']);
  });
  it('says what to do when Receive is pressed before the source has sent', () => {
    expect(target({ input: { known: stored.known, result: { kind: 'waiting' } } })).toContain('On the other device, confirm that the words match so it sends the data. When it says sending finished, press Receive setup data again.');
  });
  it('a saved setup still showing its words offers Continue too, once the data is stored', () => {
    const controller = { state: { phase: 'incoming', route: 'incoming', error: null, knownRemoval: null, knownRetired: false, knownCleared: false, input: stored }, initialState: { dialogue: { words: ['a', 'b', 'c', 'd'], expiresAt: 200 } }, inputAvailable: true, close: async () => {} };
    expect(buttons(render(Pending, { props: { controller: controller as never, profile: saved.profile, clock: clock as never, timers: timers as never, onfinished: () => {} } }).body)).toContain('Continue');
  });
});

describe('the new device, finishing', () => {
  it('a pause says to press the Continue beside it', () => {
    const controller = { state: { phase: 'held', route: 'incoming', error: null, knownRemoval: null, knownRetired: false, knownCleared: false }, initialState: null, inputAvailable: false, close: async () => {} };
    const html = render(Pending, { props: { controller: controller as never, profile: saved.profile, clock: clock as never, timers: timers as never, onfinished: () => {} } }).body;
    expect(html).toContain('Setup has paused. Nothing is lost. Press Continue to try again.');
    expect(buttons(html)).toContain('Continue');
  });
  it('a saved setup that reaches its data says what is true: it is saved, and Continue finishes', () => {
    const controller = { state: { phase: 'incoming', route: 'incoming', error: null, knownRemoval: null, knownRetired: false, knownCleared: false }, initialState: null, inputAvailable: true, close: async () => {} };
    const html = render(Pending, { props: { controller: controller as never, profile: saved.profile, clock: clock as never, timers: timers as never, onfinished: () => {} } }).body;
    expect(html).toContain('Setup data from your other device is saved on this device. Continue to finish setup.');
    expect(html).not.toContain('Waiting for the rest');
    expect(buttons(html)).toEqual(expect.arrayContaining(['Continue', 'Receive setup data']));
    const stored_ = { ...controller, state: { ...controller.state, input: stored } };
    expect(render(Pending, { props: { controller: stored_ as never, profile: saved.profile, clock: clock as never, timers: timers as never, onfinished: () => {} } }).body).not.toContain('Setup data from your other device');
  });
});

describe('the source, once the words match', () => {
  const source = (state: object): string[] => {
    const controller = { state: { phase: 'bound', qr: null, words: null, expiresAt: null, bound: { fact: 'f' }, selected: null, error: null, preparations: [], retirement: null, ...state }, close: async () => {} };
    return buttons(render(Source, { props: { controller: controller as never, clock: clock as never, timers: timers as never, onsend: () => {} } }).body);
  };
  const delivery = (state: object): string => render(Delivery, { props: { clock: clock as never, timers: timers as never, controller: { state: { phase: 'idle', result: null, known: { dispatched: false, settled: false, fulfilled: false }, error: null, ...state }, send: async () => ({}), close: async () => {} } as never } }).body;

  it('has no button to prepare or send while nothing has failed', () => {
    expect(source({ staged: { pending: 3 } })).toEqual(['Close']);
    expect(source({ staged: { pending: 0 } })).toEqual(['Close']);
    expect(buttons(delivery({}))).toEqual([]);
    expect(buttons(delivery({ phase: 'sending' }))).toEqual([]);
  });
  it('says the device is linked while the rest prepares', () => {
    const { body } = render(Source, { props: { controller: { state: { phase: 'bound', qr: null, words: null, expiresAt: null, bound: { fact: 'f' }, selected: null, staged: { pending: 3 }, error: null, preparations: [], retirement: null }, close: async () => {} } as never, clock: clock as never, timers: timers as never, onsend: () => {} } });
    expect(body).toContain('The device is linked.');
  });
  it('offers Send only when sending failed, and says so', () => {
    const held = delivery({ phase: 'held', known: { dispatched: true, settled: true, fulfilled: false } });
    expect(held).toContain('The setup data could not all be sent. Press Send setup data to try again. Nothing is lost.');
    expect(held).toContain('Some data may have been sent.');
    expect(buttons(held)).toEqual(['Send setup data']);
    // Nothing went out: this device refused its own packet, so pressing Send cannot help.
    const refused = delivery({ phase: 'held', known: { dispatched: false, settled: false, fulfilled: false } });
    expect(refused).toContain('Press Back, then start this step again.');
    expect(buttons(refused)).toEqual([]);
    expect(buttons(delivery({ phase: 'finished', result: { kind: 'finished' } }))).toEqual([]);
  });
  it('sends nothing again while a removal is still going out: that is for after the family has synced', () => {
    const error = new DeviceSetupSourceTransferHeld({ reason: 'removal-pending' }, { dispatched: false, settled: false, fulfilled: false });
    expect(buttons(delivery({ phase: 'held', error }))).toEqual([]);
  });
});
describe('a send held by something only syncing can change', () => {
  it('names the cause and offers no button', async () => {
    const error = new DeviceSetupSourceTransferHeld({ kind: 'refused', reason: 'unread-wrap' }, { dispatched: false, settled: false, fulfilled: false });
    const html = render(Delivery, { props: { clock: clock as never, timers: timers as never, controller: { state: { phase: 'held', result: null, known: error.known, error }, send: async () => ({}), close: async () => {} } as never } }).body;
    expect(html).toContain('One of your family');
    expect(html).toContain('Press Back and let this device sync, then add the device again.');
    expect(buttons(html)).toEqual([]);
  });
});

describe('a held source says what can help (02 §3)', () => {
  const known = { dispatched: false, settled: false, fulfilled: false };
  const delivery = (cause: object): string => { const error = new DeviceSetupSourceTransferHeld(cause, known);
    return render(Delivery, { props: { clock: clock as never, timers: timers as never, controller: { state: { phase: 'held', result: null, known, error }, send: async () => ({}), close: async () => {} } as never } }).body; };
  const source = (error: unknown): string => render(Source, { props: { clock: clock as never, timers: timers as never, onsend: () => {},
    controller: { state: { phase: 'held', qr: null, words: null, expiresAt: null, bound: null, staged: null, error, retirement: null, preparations: [], selected: null }, close: async () => {} } as never } }).body;
  const TOO_LARGE = 'This device holds too much to set up another device from it', LOCAL = 'Something stored on this device can’t be used for setup', AGAIN = 'Press Back, then start this step again.';
  const said = (html: string): string => html.replace(/&#39;/g, "'").replace(/'/g, '’');
  it.each([['delivery', delivery({ kind: 'refused', reason: 'scope-too-large' })], ['source', source('scope-too-large')]])('too large, on the %s screen: not told to start again', (_, html) => {
    expect(said(html)).toContain(TOO_LARGE); expect(html).not.toContain(AGAIN);
  });
  it.each([['delivery', delivery({ kind: 'refused', reason: 'invalid-local-state' })], ['source', source('invalid-local-state')]])('its own store refused, on the %s screen: not told to start again', (_, html) => {
    expect(said(html)).toContain(LOCAL); expect(html).not.toContain(AGAIN);
  });
  it('a source with deletions (Ruling 3, interim), on the source screen: says it can’t add a device yet, not to start again', () => {
    const html = source('unsupported-history');
    expect(said(html)).toContain('This device can’t add another device yet, because things have been deleted in this family. This is being worked on.'); expect(html).not.toContain(AGAIN);
  });
  it('a device already bound, told its data couldn\u2019t be sent for deletions: says to remove it and add it again, not that this one can\u2019t add yet', () => {
    const BOUND = 'This device was added, but its data couldn\u2019t be sent because things were deleted in the meantime. Remove it from Devices and add it again.';
    const resumed = render(Source, { props: { clock: clock as never, timers: timers as never, onsend: () => {},
      controller: { state: { phase: 'held', qr: null, words: null, expiresAt: null, bound: { fact: 'f' }, staged: null, error: 'unsupported-history', retirement: null, preparations: [], selected: null }, close: async () => {} } as never } }).body;
    for (const html of [delivery({ kind: 'refused', reason: 'unsupported-history' }), resumed]) { expect(said(html)).toContain(said(BOUND)); expect(said(html)).not.toContain('can’t add another device yet'); }
    expect(said(source('unsupported-history'))).toContain('can’t add another device yet');
  });
  it('anything else still says to start again', () => {
    expect(delivery({ reason: 'state-not-ready' })).toContain(AGAIN); expect(source('state-not-ready')).toContain(AGAIN);
  });
  it('an unread wrap says that syncing may not be what helps', () => {
    const html = said(delivery({ kind: 'refused', reason: 'unread-wrap' }));
    expect(html).toContain('let this device sync'); expect(html).toContain('remove the device that is holding this up');
  });
});

describe('a finished send (M1): told it finished, not that it stopped', () => {
  it('the screen keeps saying sending finished', () => {
    const known = { dispatched: true, settled: true, fulfilled: true };
    const html = render(Delivery, { props: { clock: clock as never, timers: timers as never, controller: { state: { phase: 'finished', result: { kind: 'finished' }, known, error: null }, send: async () => ({}), close: async () => {} } as never } }).body;
    expect(html).toContain('Sending finished.');
  });
});

describe('what the existing device still has to send (02 §3): told to press Back once sending finished, and only then', () => {
  const REST = "Press Back when you're done, so this device can send anything still waiting.";
  const known = { dispatched: true, settled: true, fulfilled: true };
  const shown = (state: object): string => render(Delivery, { props: { clock: clock as never, timers: timers as never, controller: { state: { result: null, known, error: null, ...state }, send: async () => ({}), close: async () => {} } as never } }).body;
  it('says so on the Sending finished screen, apart from the sentence the flows wait on', () => {
    const html = shown({ phase: 'finished', result: { kind: 'finished' } });
    expect(html).toContain(REST);
    expect(html).toMatch(/<p id="device-setup-source-delivery"[^>]*>Sending finished\. Check the other device to finish setup\.<\/p>/);
  });
  it.each([['sending', { phase: 'sending' }], ['idle', { phase: 'idle' }], ['held after a dispatch', { phase: 'held', error: new Error('x') }], ['held with nothing sent', { phase: 'held', known: { dispatched: false, settled: false, fulfilled: false }, error: new Error('x') }],
    ['closed', { phase: 'closed' }]])('does not say it while %s', (_, state) => { expect(shown(state)).not.toContain(REST); });
});

describe('the setup code is drawn at a fixed physical module size', () => {
  it('draws six CSS pixels a module on the adult and the child source screens, and leaves the width cap to the stylesheet', async () => {
    const { SETUP_CODE_PX_PER_MODULE } = await import('./qr');
    const { default: ChildSource } = await import('./ChildDeviceSetupSource.svelte');
    expect(SETUP_CODE_PX_PER_MODULE).toBe(6);
    const qr = { size: 77, path: 'M4 4h1v1h-1z' };
    const adult = render(Source, { props: { controller: { state: { phase: 'qr', qr, words: null, expiresAt: 200, bound: null, selected: null, error: null, preparations: [], retirement: null }, close: async () => {} } as never, clock: clock as never, timers: timers as never } }).body;
    const child = render(ChildSource, { props: { controller: { state: { phase: 'showing', qr, words: null, relay: null, error: null }, close: async () => {} } as never, name: 'Sam', clock: clock as never, timers: timers as never } }).body;
    for (const html of [adult, child]) expect(html).toMatch(/<svg class="qr[^"]*" width="462" height="462" viewBox="0 0 77 77"/);
  });
});

// What each reason a set-up can pause for says (02 §3). Starting the step again helps with some and not with others, so each says which.
describe('a set-up that pauses says what happened and what to do', () => {
  const AGAIN = /press back,? (?:and|then) start this step again/i;
  const said = (html: string): string => html.replace(/&#39;/g, '’');
  const reasons: ReadonlyArray<readonly [string, string, boolean]> = [
    ['busy', 'is using this set-up', true],
    ['clock-rollback', 'Check the date and time in this device’s settings', true],
    ['signer-unavailable', 'Make sure Signet is open and serving', true],
    ['signer-mismatch', 'Signet answered as a different person from the one in the other device’s code', true],
    ['profile-changed', 'This set-up changed on this device while it was running', true],
    ['storage-error', 'Fathom could not carry on with this set-up', true],
    ['namespace-collision', 'already has this person, or a set-up for them that is not finished', false],
    ['invalid-local-state', 'Something on this device can’t be used for set-up', false],
  ];
  it.each(reasons)('%s, refused by the scan: says its own cause, and starting again only where that helps', (reason, cause, retry) => {
    const html = said(target({ phase: 'held', pending: null, error: reason }));
    expect(html).toContain(cause); expect(html).not.toContain('Setup has paused');
    if (retry) expect(html).toMatch(AGAIN); else expect(html).not.toMatch(AGAIN);
  });
  it.each(reasons)('%s, held with the set-up saved: the same words', (reason, cause) => {
    const html = said(target({ pending: { ...saved, held: reason } }));
    expect(html).toContain(cause); expect(html).not.toContain('Setup has paused');
  });
  it('a problem on this device says to restart, then points to a restore, not to the step the person is already on', () => {
    const html = said(target({ phase: 'held', pending: null, error: 'invalid-local-state' }));
    expect(html).toContain('Restart Fathom and try again. If it keeps happening, restore from a file.'); expect(html).not.toContain('Add this device from another');
  });
  it('a sign-in as the wrong person says to check who Signet is signed in as', () => {
    expect(said(target({ phase: 'held', pending: null, error: 'signer-mismatch' }))).toContain('Check that Signet is signed in as the person the code is for');
  });
  it('a reason this screen has no words for still says the pause as before', () => {
    expect(target({ phase: 'held', pending: null, error: new Error('x') })).toContain('Setup has paused. Nothing is lost. Press Back, then start this step again.');
  });
  it('an expired code still says it has expired', () => {
    expect(target({ phase: 'held', pending: null, error: 'expired' })).toContain('That set-up code has expired.');
  });
});

describe('a saved set-up resumed with a code that has expired', () => {
  const pending = (held: string | null, extra: object = {}, reservation: string | null = saved.reservation, lapsed: string | null = null): { html: string; buttons: string[] } => {
    const controller = { state: { phase: 'initial', route: 'initial', error: null, knownRemoval: null, knownRetired: false, knownCleared: false, lapsed }, initialState: { phase: 'pending', uri: null, dialogue: null, error: null, pending: { ...saved, held }, ...extra },
      inputAvailable: true, close: async () => {} };
    const html = render(Pending, { props: { controller: controller as never, profile: saved.profile, ...(reservation ? { reservation } : {}), clock: clock as never, timers: timers as never, onfinished: () => {} } }).body;
    return { html: html.replace(/&#39;/g, '’'), buttons: buttons(html) };
  };
  it('no hello on record: says that and no more, keeps Receive first, and directs no one to Remove', () => {
    const { html, buttons: shown } = pending('expired', {}, saved.reservation, 'unsent');
    expect(html).toContain('This device has no record of sending anything to the other device');
    expect(html).not.toContain('expired'); expect(html).not.toContain('hadn’t sent'); expect(html).not.toContain('can’t carry on'); expect(html).not.toContain('Press Remove');
    expect(shown[0]).toBe('Receive setup data'); expect(shown).toContain('Remove set-up');
  });
  it('no hello on record: says what to do on a wrong clock, and draws the Continue that says, between Receive and Remove', () => {
    const { html, buttons: shown } = pending('expired', {}, saved.reservation, 'unsent');
    expect(html).toContain('If this device’s date and time are wrong, correct them and press Continue.');
    expect(shown).toEqual(['Receive setup data', 'Continue', 'Remove set-up']);
  });
  it('no hello on record: Remove is there even when opened without the reservation (the picker does not always know it)', () => {
    const { html, buttons: shown } = pending('expired', {}, null, 'unsent');
    expect(html).not.toContain('Press Remove'); expect(shown[0]).toBe('Receive setup data'); expect(shown).toContain('Remove set-up');
  });
  it.each([['unknown'], [null]])('anything else, lapsed %s, is in doubt: not called expired, Receive first, and Remove only as on main', (lapsed) => {
    const withReservation = pending('expired', {}, saved.reservation, lapsed), without = pending('expired', {}, null, lapsed);
    for (const { html } of [withReservation, without]) {
      expect(html).not.toContain('expired'); expect(html).not.toContain('can’t carry on'); expect(html).not.toContain('Press Remove set-up');
      expect(html).toContain('If the words were confirmed on the other device, press Receive setup data');
    }
    expect(withReservation.buttons).toEqual(['Receive setup data', 'Continue', 'Remove set-up']);
    expect(without.buttons).toEqual(['Receive setup data', 'Continue']);
  });
  it.each([['unknown'], ['unsent']])('lapsed %s says what to do if the words were not confirmed, and leaves the removal to the refusal a new scan meets', (lapsed) => {
    const { html } = pending('expired', {}, saved.reservation, lapsed);
    expect(html).toContain('If they weren’t, make a new code on the other device and scan it.'); expect(html).not.toContain('Press Remove');
  });
  it.each([
    ['busy', 'is using this set-up'], ['clock-rollback', 'Check the date and time in this device’s settings'], ['signer-unavailable', 'Make sure Signet is open and serving'], ['signer-mismatch', 'Signet answered as a different person'],
    ['profile-changed', 'This set-up changed on this device while it was running'], ['storage-error', 'Fathom could not carry on with this set-up'],
  ])('%s says its cause and that Continue is the way to try again', (reason, cause) => {
    const { html, buttons: shown } = pending(reason);
    expect(html).toContain(cause); expect(html).toMatch(/press Continue to try again/i); expect(html).not.toMatch(/press back/i); expect(shown).toContain('Continue');
  });
  it.each([['namespace-collision', 'already has this person'], ['invalid-local-state', 'Something on this device can’t be used for set-up']])('%s does not say to try again, nor draw the Continue that would', (reason, cause) => {
    const { html, buttons: shown } = pending(reason), without = pending(reason, {}, null);
    expect(html).toContain(cause); expect(html).not.toMatch(/press Continue to try again/i);
    expect(shown).toEqual(['Receive setup data', 'Remove set-up']);
    // Remove stays on main's condition, and the picker's own Remove is the way there without the reservation.
    expect(without.buttons).toEqual(['Receive setup data']);
  });
});

// A keychain that did not answer (the desktop app, 14 §5) is told as that on the new-device, paused and existing-device screens, never as full storage; unlocking it is what helps, and each
// sentence names the way on that screen draws. These states are the ones a real controller leaves: a continuation's hold after its route passed (`device-setup-target.svelte.ts`, a narrow
// window), the scan's refusal, a source owner's refusal (ordinary-session steps, whose keystore is the vault's), and a held send whose cause is the plain `KeychainUnavailable` the native reader's hold
// rejects with. The failures a real route, a real holder and the real reader leave are also in `device-setup-keychain.test.ts`.
describe('a keychain that did not answer during set-up', () => {
  const SAID = "Fathom couldn't reach this computer's keychain. Unlock it, press Back, then start this step again.", SAID_CONTINUE = "Fathom couldn't reach this computer's keychain. Unlock it, then press Continue.";
  const plain = (html: string): string => html.replace(/&#39;/g, "'");
  const notStorage = (html: string): void => { expect(html).not.toContain('full or blocked'); expect(html).not.toContain('Setup has paused'); expect(html).not.toContain('could not carry on'); };
  it('on the new device, whether the scan refused or a saved set-up was held', () => {
    for (const html of [plain(target({ phase: 'held', pending: null, error: 'keychain' })), plain(target({ pending: { ...saved, held: 'keychain' } }))]) { expect(html).toContain(SAID); notStorage(html); }
  });
  it('on a paused set-up, with Continue beside it to try again', () => {
    const controller = { state: { phase: 'initial', route: 'initial', error: null, knownRemoval: null, knownRetired: false, knownCleared: false, lapsed: null }, initialState: { phase: 'pending', uri: null, dialogue: null, error: null, pending: { ...saved, held: 'keychain' } },
      inputAvailable: true, close: async () => {} };
    const html = render(Pending, { props: { controller: controller as never, profile: saved.profile, reservation: saved.reservation, clock: clock as never, timers: timers as never, onfinished: () => {} } }).body;
    expect(plain(html)).toContain(SAID_CONTINUE); notStorage(plain(html)); expect(buttons(html)).toContain('Continue');
  });
  it('on the existing device, for a proof refused and for a send held', () => {
    const source = (error: unknown): string => render(Source, { props: { clock: clock as never, timers: timers as never, onsend: () => {},
      controller: { state: { phase: 'held', qr: null, words: null, expiresAt: null, bound: null, staged: null, error, retirement: null, preparations: [], selected: null }, close: async () => {} } as never } }).body;
    expect(plain(source('keychain'))).toContain(SAID); notStorage(plain(source('keychain')));
    const known = { dispatched: false, settled: false, fulfilled: false };
    const held = render(Delivery, { props: { clock: clock as never, timers: timers as never, controller: { state: { phase: 'held', result: null, known, error: new DeviceSetupSourceTransferHeld(Object.assign(new Error('away'), { name: 'KeychainUnavailable' }), known) }, send: async () => ({}), close: async () => {} } as never } }).body;
    expect(plain(held)).toContain(SAID);
  });
});

// A removal that stopped part-way is told as that (02 §3, the spec amendment "A removal that stopped part-way"): "Nothing is lost. Press Back" is false past the keys, and the way on is to press Remove again.
describe('a removal that did not finish', () => {
  const DIDNT = "Removing this set-up didn't finish. Try Remove again.", KEYCHAIN = "Fathom couldn't reach this computer's keychain. Unlock it, then press Remove again.";
  const effects = (patch: object): object => ({ intent: false, stamp: false, receipt: null, store: null, keys: false, wrapping: null, registry: false, ...patch });
  const plain = (html: string): string => html.replace(/&#39;/g, "'");
  const after = (error: unknown, known: object | null): { html: string; shown: string[] } => {
    const controller = { state: { phase: 'held', route: null, error, knownRemoval: known ? effects(known) : null, knownRetired: false, knownCleared: false, lapsed: null, removalFailed: true }, initialState: null, inputAvailable: false, close: async () => {} };
    const html = render(Pending, { props: { controller: controller as never, profile: saved.profile, reservation: saved.reservation, remove: true, clock: clock as never, timers: timers as never, onfinished: () => {} } }).body;
    return { html: plain(html), shown: buttons(html) };
  };
  const locked = Object.assign(new Error('locked'), { name: 'KeychainUnavailable' });
  it('after the keys went, a keychain that will not answer is told as that and Remove is the way on', () => {
    const { html, shown } = after(locked, { intent: true, stamp: true, keys: true });
    expect(html).toContain(DIDNT); expect(html).toContain(KEYCHAIN);
    expect(html).not.toContain('Nothing is lost'); expect(html).not.toContain('Press Back'); expect(html).not.toContain('Setup has paused');
    expect(shown).toContain('Remove set-up');
  });
  it('a keychain refusal inside the kernel hold is found too', () => {
    const held = Object.assign(new Error('held'), { cause: locked });
    expect(after(held, { intent: true, keys: true }).html).toContain(KEYCHAIN);
  });
  it('a refusal that pressing again cannot clear still does not say Nothing is lost or Press Back', () => {
    const { html } = after(new Error('refused'), { intent: true, stamp: true });
    expect(html).toContain(DIDNT); expect(html).not.toContain(KEYCHAIN); expect(html).not.toContain('Nothing is lost'); expect(html).not.toContain('Press Back');
  });
  it('once the row has gone it is removed, not paused, and Remove is not drawn', () => {
    const { html, shown } = after(locked, { intent: true, stamp: true, keys: true, store: 'removed', wrapping: 'removed', registry: true });
    expect(html).toContain('The saved setup has been removed from this device.'); expect(html).toContain('disconnect this setup');
    expect(html).not.toContain(DIDNT); expect(html).not.toContain(KEYCHAIN); expect(html).not.toContain('paused'); expect(shown).not.toContain('Remove set-up');
  });
  it('a row marked for removal offers neither Keep it nor Continue: a committed removal cannot be kept', () => {
    const { shown } = after(new Error('refused'), { intent: true });
    expect(shown).toEqual(['Remove set-up']);
  });
  it('before anything was marked, it still says the removal did not finish', () => {
    const { html } = after(new Error('refused'), null);
    expect(html).toContain(DIDNT); expect(html).not.toContain('Nothing is lost');
  });
});

describe('one clear way to leave, and no empty camera box', () => {
  const adult = (phase: string): string => target({ phase, pending: null, input: null });
  it('the new device offers no Cancel before anything has begun or once it is closed; Back is below', () => {
    for (const phase of ['idle', 'closed']) expect(buttons(adult(phase))).not.toContain('Cancel');
    for (const phase of ['camera', 'sign-in', 'pending', 'held']) expect(buttons(adult(phase))).toContain('Cancel');
  });
  it('the preview takes no room until the camera plays', () => {
    expect(adult('idle')).toMatch(/<video[^>]*class="camera-preview waiting/);
    const css = readFileSync(new URL('./setup.css', import.meta.url), 'utf8');
    const at = css.indexOf('.setup-page .camera-preview.waiting {'), rule = css.slice(at, css.indexOf('}', at));
    expect(at).toBeGreaterThan(-1);
    expect(rule).toContain('opacity: 0');
    expect(rule).toContain('position: absolute');
    for (const file of ['DeviceSetupTarget', 'ChildDeviceSetupTarget']) {
      expect(readFileSync(new URL(`./${file}.svelte`, import.meta.url), 'utf8')).toMatch(/class:waiting=\{!playing\}/);
    }
  });
  it('buttons sit in a row with the usual gap, and the frame keeps its Back clear of them', () => {
    expect(adult('camera')).toMatch(/<div class="actions">[\s\S]*?Cancel/);
    const frame = readFileSync(new URL('../shell/DeviceSetupFrame.svelte', import.meta.url), 'utf8');
    expect(frame).toMatch(/\.actions \{ margin-top: 0?\.75rem; \}/);
  });
});
