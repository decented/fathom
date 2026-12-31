import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Spec 15 §4: the pairing code is on the screen only while Fathom waits for Signet to answer it. Once it has, a person must not be asked to scan it again.
const state = vi.hoisted(() => ({ step: 'pairing', run: null as null | ((ports: { chooseLock(r: object, s: AbortSignal): Promise<unknown> }, opts: { onUri(u: string): void; signal: AbortSignal }) => Promise<unknown>) }));
vi.mock('../../app/rekey', () => ({ rekeyProfile: (_who: object, ports: never, opts: never) => state.run!(ports, opts), finishRekeyAnyway: async () => { throw new Error('not in this test'); }, canCancelRekey: async () => false }));
vi.mock('../../app/rekey-state', () => ({ findRekey: async () => ({ id: 'new' }), rekeyOf: () => ({ step: state.step }), rekeyRoute: () => 'rekey' }));
vi.mock('../shell/shell.svelte', () => ({ shell: { db: { profile: async () => null }, device: null, ordinary: (run: (s: AbortSignal) => unknown) => Promise.resolve(run(new AbortController().signal)),
  rekeyPorts: (extra: object) => extra, restorePorts: () => ({}), refreshSetups: async () => undefined } }));
const { rekeyFlow } = await import('./rekey-flow.svelte');

beforeEach(() => { vi.useFakeTimers(); state.step = 'pairing'; });
afterEach(() => { rekeyFlow.destroy(); vi.useRealTimers(); });
const running = async (): Promise<{ ports: Parameters<NonNullable<typeof state.run>>[0]; opts: Parameters<NonNullable<typeof state.run>>[1]; end(): Promise<void> }> => {
  let got!: { ports: never; opts: never }, end!: () => void;
  state.run = (ports, opts) => { got = { ports: ports as never, opts: opts as never }; return new Promise((done) => { end = () => done({ ok: false, reason: 'needs-pin', wrong: false }); }); };
  const run = rekeyFlow.begin();
  await vi.waitFor(() => expect(got).toBeDefined());
  return { ...got, end: async () => { end(); await run; } };
};

it('the code goes when the saved step moves past signing in', async () => {
  const flow = await running();
  flow.opts.onUri('nostrconnect://code');
  await vi.advanceTimersByTimeAsync(800);
  expect(rekeyFlow.uri).toBe('nostrconnect://code');
  state.step = 'importing';
  await vi.advanceTimersByTimeAsync(800);
  expect(rekeyFlow.uri).toBeNull();
  await flow.end();
});

it('the code goes when Fathom asks for the new lock: Signet has answered by then', async () => {
  const flow = await running();
  flow.opts.onUri('nostrconnect://code');
  const asked = flow.ports.chooseLock({ weak: false }, flow.opts.signal);
  expect(rekeyFlow.uri).toBeNull();
  const ask = rekeyFlow.ask;
  if (ask?.kind !== 'lock') throw new Error('expected the lock question');
  ask.resolve(null);
  await asked;
  expect(rekeyFlow.uri).toBeNull();
  await flow.end();
});

it('the step it is at is marked for the eye too, not only in aria-current', () => {
  const screen = readFileSync(new URL('./ForgottenScreen.svelte', import.meta.url), 'utf8');
  expect(screen).toContain("aria-current={s === flow.step ? 'step' : undefined}");
  expect(screen).toMatch(/li\[aria-current='step'\] \{\s*font-weight: 700;/);
});

it('a code shown while carrying on from a later step stays until that step is done', async () => {
  state.step = 'importing';
  await rekeyFlow.load('old');
  const flow = await running();
  flow.opts.onUri('nostrconnect://again');
  await vi.advanceTimersByTimeAsync(800);
  expect(rekeyFlow.uri).toBe('nostrconnect://again');
  state.step = 'recovering';
  await vi.advanceTimersByTimeAsync(800);
  expect(rekeyFlow.uri).toBeNull();
  await flow.end();
});
