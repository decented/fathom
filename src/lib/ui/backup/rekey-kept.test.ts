import { render } from 'svelte/server';
import { afterEach, expect, it, vi } from 'vitest';

// Spec 15 §3 "Family flows under way": after a re-key, a child's profile that was kept is told apart from a set-up that was undone. The real flow and screen, with the re-key's answer stood in for.
const answer = vi.hoisted(() => ({ family: {} as object }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/setup/forgotten?profile=p1') } }));
vi.mock('../../app/rekey', () => ({ rekeyProfile: async () => ({ ok: true, unescrowed: [], draftsLost: false, damaged: 0, family: answer.family, cuts: [], willCut: [] }), finishRekeyAnyway: async () => { throw new Error('not in this test'); }, canCancelRekey: async () => false }));
vi.mock('../../app/rekey-state', () => ({ findRekey: async () => null, rekeyOf: () => null, rekeyRoute: () => 'rekey' }));
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { screen: 'picker', sessionState: null, rekeys: [] }, db: { profile: async () => null }, device: null, ordinary: (run: (s: AbortSignal) => unknown) => Promise.resolve(run(new AbortController().signal)),
  rekeyPorts: (extra: object) => extra, restorePorts: () => ({}), refreshSetups: async () => undefined } }));
const { rekeyFlow } = await import('./rekey-flow.svelte');
const { default: ForgottenScreen } = await import('./ForgottenScreen.svelte');
afterEach(() => rekeyFlow.destroy());

const KEPT = 'A child\'s profile that was not finished is still on this device', UNDONE = 'A child set-up that was half done on the old profile';
it.each([
  ['kept', { resumed: 0, undone: 0, kept: 1 }, true, false],
  ['undone', { resumed: 0, undone: 1, kept: 0 }, false, true],
  ['both', { resumed: 0, undone: 1, kept: 1 }, true, true],
  ['neither, from an earlier version\'s saved progress', { resumed: 0, undone: 0 }, false, false],
])('says %s, and only that', async (_what, family, kept, undone) => {
  answer.family = family;
  await rekeyFlow.begin();
  expect(rekeyFlow.phase.kind).toBe('done');
  const html = render(ForgottenScreen).body.replace(/&#39;/g, "'");
  expect(html.includes(KEPT)).toBe(kept); expect(html.includes(UNDONE)).toBe(undone);
});
