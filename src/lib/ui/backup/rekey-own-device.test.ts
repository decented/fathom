import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, expect, it, vi } from 'vitest';
import OwnDeviceAsk from './OwnDeviceAsk.svelte';

// Spec 02 §2 "Another device": what a new sign-in says of another device of the person's, of relays it couldn't read, and of a phone that was removed itself. The real flow and screen, with the re-key stood in for.
const rekey = vi.hoisted(() => ({ given: [] as Record<string, unknown>[], answers: [] as unknown[], cancellable: true }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/setup/forgotten?profile=p1') } }));
vi.mock('../../app/rekey', () => ({ rekeyProfile: async (_p: unknown, _ports: unknown, { goneDevice, childAnswer, acceptUnread, acceptStay, acceptKeys, acceptUnseen, acceptApart }: Record<string, unknown>) => { rekey.given.push(JSON.parse(JSON.stringify({ goneDevice, childAnswer, acceptUnread, acceptStay, acceptKeys, acceptUnseen, acceptApart })) as Record<string, unknown>); return rekey.answers.shift(); }, finishRekeyAnyway: async () => { throw new Error('not in this test'); }, canCancelRekey: async () => rekey.cancellable }));
vi.mock('../../app/rekey-state', () => ({ findRekey: async () => ({ id: 'new' }), rekeyOf: () => null, rekeyRoute: () => 'rekey' }));
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { screen: 'picker', sessionState: null, rekeys: [] }, db: { profile: async () => null }, device: null, ordinary: (run: (s: AbortSignal) => unknown) => Promise.resolve(run(new AbortController().signal)),
  rekeyPorts: (extra: object) => extra, restorePorts: () => ({}), refreshSetups: async () => undefined } }));
const { rekeyFlow } = await import('./rekey-flow.svelte');
const { default: ForgottenScreen } = await import('./ForgottenScreen.svelte');
const shown = (): string => render(ForgottenScreen).body.replace(/<!--.*?-->/g, '');
afterEach(() => rekeyFlow.destroy());

it('names the relays first, then the other device, and hands on each answer for what was shown', async () => {
  const a = 'a'.repeat(64), stop = (more: object) => ({ ok: false, step: 'recovering', ...more });
  rekey.answers.push(stop({ reason: 'relays', relays: ['wss://one.example'] }), stop({ reason: 'own-device', device: a, label: 'Laptop', children: [], hidden: 3 }), stop({ reason: 'child-device', device: a, label: 'Red phone', name: 'Sam', here: true, unread: true }), stop({ reason: 'refused', detail: 'removed-here' }));
  await rekeyFlow.begin(); let html = shown(); expect(html).toContain('wss://one.example'); expect(html).toContain('Try again</button>'); expect(html).toContain('Go on without it</button>'); expect(html).toContain('Give this attempt up</button>');
  await rekeyFlow.goOnUnread(['wss://one.example']); html = shown(); expect(html).toContain('another device of yours, “Laptop”'); expect(html).toContain('I no longer have that device</button>'); expect(html).toContain('Give this attempt up</button>'); expect(html).not.toContain('Try again');
  await rekeyFlow.goneDevice(a, 3); expect(shown()).toContain('Red phone');
  await rekeyFlow.answerChild(a, true); html = shown(); expect(html).toContain('This device has been removed from your family'); expect(html).toContain('use “add a device” on your other one.'); expect(html).not.toContain('Try again');
  expect(rekey.given).toEqual([{}, { acceptUnread: ['wss://one.example'] }, { goneDevice: { device: a, hidden: 3 } }, { childAnswer: { device: a, remove: true } }]);
});
it('where this device was removed itself says so before the yes, puts giving up first, and hands on that it was said', async () => {
  rekey.given.length = 0; const b = 'b'.repeat(64); rekey.answers.push({ ok: false, reason: 'stay-removed', step: 'recovering', stay: [], hidden: 0, added: [{ name: 'Laptop', device: b }], removedHere: true }, { ok: false, reason: 'waiting', step: 'recovering' });
  await rekeyFlow.begin(); const html = shown(); expect(html).toContain('This device was removed from your family. If you use “Laptop” now, go on there instead'); expect(html).toContain('A yes here removes it, and what was written on it and isn’t confirmed yet will be hidden.');
  expect(html.split('Give this attempt up</button>')).toHaveLength(2); expect(html.indexOf('Give this attempt up</button>')).toBeLessThan(html.indexOf('Yes, remove and go on</button>')); expect(html).not.toContain('Go on</button>');
  await rekeyFlow.goOnRemoved([{ device: b }], 0, 0, true); expect(rekey.given.map((g) => g['acceptStay'])).toEqual([undefined, { devices: [b], hidden: 0, removedHere: true }]);
});
it('and where the attempt can\'t be given up any more, leaving it comes first', async () => {
  rekey.cancellable = false; rekey.answers.push({ ok: false, reason: 'stay-removed', step: 'recovering', stay: [], hidden: 0, added: [{ name: '', device: 'b'.repeat(64) }], removedHere: true });
  await rekeyFlow.begin(); const html = shown(); rekey.cancellable = true; expect(html).toContain('If you use one of the devices named as added for you now, go on there instead.'); expect(html).not.toContain('Give this attempt up');
  expect(html.split('>Back</a>')).toHaveLength(2); expect(html.indexOf('>Back</a>')).toBeLessThan(html.indexOf('Yes, remove and go on</button>'));
});
it('asks before it says that the device is gone', () => {
  const html = render(OwnDeviceAsk, { props: { label: '', gone: () => { throw new Error('not yet'); } } }).body; expect(html).toContain('lists another device of yours, and signing in again'); expect(html).not.toContain('Yes, remove it');
});
it('says whose keys aren\'t there, offers to try again, to go on and to give up, and hands on the yes for those roots', async () => {
  const own = { owner: 'a'.repeat(64), root: 'c'.repeat(64) }, sams = { owner: 'd'.repeat(64), root: 'e'.repeat(64), child: 'Sam' }, OWN = 'The newest keys of your own diary aren’t here', SAMS = 'Some keys to what was written for Sam aren’t here';
  for (const [roots, says] of [[[own], [true, false]], [[sams], [false, true]], [[own, sams], [true, true]]] as const) {
    rekey.given.length = 0; rekey.answers.push({ ok: false, reason: 'keys', step: 'recovering', roots }, { ok: false, reason: 'waiting', step: 'recovering' });
    await rekeyFlow.begin(); const html = shown(); expect([OWN, SAMS].map((x) => html.includes(x))).toEqual(says); for (const press of ['Try again', 'Go on without it', 'Give this attempt up']) expect(html.split(`${press}</button>`)).toHaveLength(2);
    await rekeyFlow.goOnWithoutKeys(roots); expect(rekey.given.map((g) => (g as { acceptKeys?: unknown }).acceptKeys)).toEqual([undefined, roots]);
  }
});
it('says nothing of relays at that question where sync is off', async () => {
  const roots = [{ owner: 'a'.repeat(64), root: 'c'.repeat(64) }, { owner: 'd'.repeat(64), root: 'e'.repeat(64), child: 'Sam' }, { owner: 'd'.repeat(64), root: 'f'.repeat(64), child: 'Sam' }]; rekey.answers.push({ ok: false, reason: 'keys', step: 'recovering', roots, noSync: true });
  await rekeyFlow.begin(); const html = shown(); for (const says of ['The newest keys of your own diary aren’t here', 'what was written for Sam aren’t here']) expect(html).toContain(says); expect(html).not.toMatch(/relay|still arrive/);
});
it('says before each yes to going on without keys that the locked profile is deleted, and what can\'t be opened after that', () => {
  const words = JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>, screen = readFileSync('src/lib/ui/backup/ForgottenScreen.svelte', 'utf8');
  for (const id of ['lock.rekey.keysWarning', 'lock.rekey.unseenWarning']) {
    expect(screen).toContain(`<p class="warn">{t('${id}')}</p>`); for (const says of ['this locked profile is deleted', 'If the only copy of a key is in it, what was written with that key can’t be opened again, even if you remember your PIN later', 'another device where Fathom still opens, open it there first']) expect(words[id]).toContain(says);
  }
  expect(words['devices.unseenChild']).toContain('after your restore or new sign-in was done');
});
it('says whose device can\'t be seen yet, offers to try again, to go on and to give up, and hands on the yes for those children', async () => {
  rekey.given.length = 0; const child = 'd'.repeat(64); rekey.answers.push({ ok: false, reason: 'unseen', step: 'recovering', children: [child], names: ['Sam', 'Ada'] }, { ok: false, reason: 'waiting', step: 'recovering' });
  await rekeyFlow.begin(); const html = shown(); expect(html).toContain('anything written for Sam, Ada.'); for (const press of ['Try again', 'Go on without it', 'Give this attempt up']) expect(html.split(`${press}</button>`)).toHaveLength(2);
  await rekeyFlow.goOnUnseen([child]); expect(rekey.given.map((g) => (g as { acceptUnseen?: string[] }).acceptUnseen)).toEqual([undefined, [child]]);
});
it('hands on that the question named relays that weren\'t read', async () => {
  rekey.given.length = 0; const e = 'e'.repeat(64); rekey.answers.push({ ok: false, reason: 'waiting', step: 'recovering' });
  await rekeyFlow.goneDevice(e, 0, true); expect(rekey.given.map((g) => g['goneDevice'])).toEqual([{ device: e, unread: true }]);
});
it('says who no longer sees what while sync is off, offers to go on and to give up, and hands on the yes', async () => {
  for (const managing of [true, false]) {
    rekey.given.length = 0; rekey.answers.push({ ok: false, reason: 'apart', step: 'recovering', names: ['Dad'], managing }, { ok: false, reason: 'waiting', step: 'recovering' });
    await rekeyFlow.begin(); const html = shown(); expect(html).toContain('you no longer see what Dad shared with you'); expect(html.includes('can’t save anything for the children')).toBe(managing); expect(html).toContain('It comes back once the managing guardian has turned sync on');
    for (const press of ['Go on', 'Give this attempt up']) expect(html.split(`${press}</button>`)).toHaveLength(2); await rekeyFlow.goOnApart(); expect(rekey.given.map((g) => g['acceptApart'])).toEqual([undefined, true]);
  }
});
