import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { RekeyResult } from '../../app/rekey';

// Spec 02 §4: a new sign-in names the devices that stay removed, and says how much of what the old device wrote stays hidden, before anything is signed. The real flow and screen, with the re-key stood in for.
const rekey = vi.hoisted(() => ({ given: [] as unknown[], kids: [] as unknown[], answers: [] as unknown[] }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/setup/forgotten?profile=p1') } }));
vi.mock('../../app/rekey', () => ({ rekeyProfile: async (_p: unknown, _ports: unknown, o: { acceptStay?: unknown; childAnswer?: unknown }) => { rekey.given.push(o.acceptStay); rekey.kids.push(o.childAnswer); return rekey.answers.shift(); }, finishRekeyAnyway: async () => { throw new Error('not in this test'); }, canCancelRekey: async () => true }));
vi.mock('../../app/rekey-state', () => ({ findRekey: async () => null, rekeyOf: () => null, rekeyRoute: () => 'rekey' }));
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { screen: 'picker', sessionState: null, rekeys: [] }, db: { profile: async () => null }, device: null, ordinary: (run: (s: AbortSignal) => unknown) => Promise.resolve(run(new AbortController().signal)),
  rekeyPorts: (extra: object) => extra, restorePorts: () => ({}), refreshSetups: async () => undefined } }));
const { rekeyFlow } = await import('./rekey-flow.svelte');
const { default: ForgottenScreen } = await import('./ForgottenScreen.svelte');
afterEach(() => rekeyFlow.destroy());

it('names them, goes on with exactly those, and asks again for more', async () => {
  const asks = (stay: object[], hidden: number) => ({ ok: false, reason: 'stay-removed', step: 'recovering', stay, hidden }) as unknown as RekeyResult, a = 'a'.repeat(64), b = 'b'.repeat(64);
  rekey.answers.push(asks([{ name: 'Old laptop', device: a }], 0), asks([{ name: '', device: b, child: 'Sam' }], 2), { ok: false, reason: 'waiting', step: 'recovering' });
  await rekeyFlow.begin(); let html = render(ForgottenScreen).body;
  expect(html).toContain('Old laptop'); expect(html).toContain('stay removed'); expect(html).toContain('Go on'); expect(html).not.toContain('Items:'); expect(html).not.toContain('Try again');
  await rekeyFlow.goOnRemoved([{ device: a }], 0); html = render(ForgottenScreen).body; expect(html).toContain('Sam: '); expect(html).toContain('Items: 2');
  await rekeyFlow.goOnRemoved([{ device: b }], 2);
  expect(rekey.given).toEqual([undefined, { devices: [a], hidden: 0 }, { devices: [a, b], hidden: 2 }]); expect(render(ForgottenScreen).body).not.toContain('stay removed');
});
it('names the devices it can\'t tell to be the person\'s and says how many more there are, and goes on with all of them', async () => {
  rekey.given.length = 0; const c = 'c'.repeat(64), d = 'd'.repeat(64);
  rekey.answers.push({ ok: false, reason: 'stay-removed', step: 'recovering', stay: [], hidden: 0, added: [{ name: 'Tablet', device: c }], more: [d] }, { ok: false, reason: 'waiting', step: 'recovering' });
  await rekeyFlow.begin(); const html = render(ForgottenScreen).body;
  expect(html).toContain('Tablet'); expect(html).toContain('can\'t tell whether they are yours'); expect(html).toContain('How many: 1'); expect(html).not.toContain('stay removed');
  const source = readFileSync(new URL('./ForgottenScreen.svelte', import.meta.url), 'utf8'); expect(source).toContain('void flow.goOnRemoved([...stay, ...added, ...(kids?.named ?? []), ...[...more, ...(kids?.more ?? [])].map((device) => ({ device }))], hidden, lost, removedHere)'); // `lost`: how many items of those can't be kept, as the screen said
});
it('asks whether the child still uses each device that was set up for them, hands on the answer for that one alone, names those that go without a question, and says in the end who has to be told', async () => {
  rekey.kids.length = 0; rekey.answers.length = 0; const a = 'a'.repeat(64), b = 'b'.repeat(64), ask = (device: string, label: string, here: boolean) => ({ ok: false, reason: 'child-device', step: 'recovering', device, label, name: 'Sam', here }), shown = (): string => render(ForgottenScreen).body.replace(/<!--.*?-->/g, '').replace(/&#39;/g, "'");
  rekey.answers.push(ask(a, 'Red phone', true), ask(b, '', false), { ok: false, reason: 'stay-removed', step: 'recovering', stay: [], hidden: 0, kids: { named: [{ name: 'Spare', device: 'c'.repeat(64), child: 'Sam' }], more: ['d'.repeat(64)], lived: false } },
    { ok: true, unescrowed: [], draftsLost: false, damaged: 0, family: { resumed: 0, undone: 0 }, cuts: [], willCut: [], tell: [{ name: 'Old tablet', device: b, child: 'Sam' }] });
  await rekeyFlow.begin(); let html = shown(); expect(html).toContain('“Red phone” was set up for Sam from this profile. Does Sam still use it?'); expect(html).toContain('Sam still uses it</button>'); expect(html).toContain('Remove it</button>'); expect(html).not.toContain('Try again');
  await rekeyFlow.answerChild(a, false); html = shown(); expect(html).toContain('A device was set up for Sam on your old device. Does Sam still use it?');
  await rekeyFlow.answerChild(b, true); html = shown(); expect(html).toContain('Sam: Spare'); expect(html).toContain('How many: 1.'); expect(rekey.kids).toEqual([undefined, { device: a, remove: false }, { device: b, remove: true }]);
  await rekeyFlow.goOnRemoved([{ device: 'c'.repeat(64) }], 0); expect(rekeyFlow.phase.kind).toBe('done'); expect(shown()).toContain('Tell Sam: “Old tablet” doesn\'t know that it was removed');
});
