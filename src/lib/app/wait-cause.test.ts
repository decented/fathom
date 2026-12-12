import { describe, expect, it } from 'vitest';
import { recoverRestored, type RecoverNote, type RecoveryPorts } from './backup';
import { runGuarded } from './child-profile';
import { runFirstRun, type FirstRunDeps, type FirstRunHost, type FirstRunOutcome } from './first-run';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';

// Wait ruling C2 and C8: a waiting outcome says its own cause, and the cause is required by the type. The three catch-alls that turn a thrown error
// into a waiting outcome (`runGuarded`, `runFirstRun`, `recoverRestored`) tell a signer that gave no answer from a flow that was cut short.

describe('a waiting outcome must say its cause (the type)', () => {
  it('PendingOutcome and FirstRunOutcome both require it', () => {
    // @ts-expect-error a waiting outcome without a cause does not compile
    const bare: PendingOutcome = { status: 'waiting' };
    // @ts-expect-error first run's outcome is the same type: no call boundary supplies the cause
    const bareFirstRun: FirstRunOutcome = { status: 'waiting' };
    const named: PendingOutcome = { status: 'waiting', cause: 'child-busy' };
    const firstRun: FirstRunOutcome = named;
    // @ts-expect-error only the three causes exist
    const unknown: PendingOutcome = { status: 'waiting', cause: 'other-tab' };
    expect([bare.status, bareFirstRun.status, firstRun.status, unknown.status]).toEqual(['waiting', 'waiting', 'waiting', 'waiting']);
  });
});

const failure = (name: string): Error => Object.assign(new Error(`TEST ${name}`), { name });

/** Wait ruling C8 item 2: what each thrown error means, given whether the flow's own signal was aborted. */
const TABLE: { thrown: string; aborted: boolean; cause: 'signer' | 'working' }[] = [
  { thrown: 'SignerUnavailable', aborted: true, cause: 'working' },
  { thrown: 'AbortError', aborted: false, cause: 'working' },
  { thrown: 'TimeoutError', aborted: false, cause: 'signer' },
  { thrown: 'SignerUnavailable', aborted: false, cause: 'signer' },
];

const signalOf = (aborted: boolean): AbortSignal => {
  const ctl = new AbortController();
  if (aborted) ctl.abort();
  return ctl.signal;
};

describe.each(TABLE)('a flow cut short by $thrown with the signal aborted: $aborted', ({ thrown, aborted, cause }) => {
  it(`runGuarded says ${cause}`, async () => {
    const out = await runGuarded(async () => { throw failure(thrown); }, {}, signalOf(aborted));
    expect(out).toEqual({ status: 'waiting', cause });
  });

  it(`runFirstRun says ${cause}`, async () => {
    const host = { profile: { id: 'p', person: 'x'.repeat(64) } } as unknown as FirstRunHost;
    const deps = { db: { profile: async () => { throw failure(thrown); } }, clock: { nowSeconds: () => 1 }, rng: {} } as unknown as FirstRunDeps;
    expect(await runFirstRun(host, deps, signalOf(aborted))).toEqual({ status: 'waiting', cause });
  });

  it(`recoverRestored says ${cause}`, async () => {
    const host = { profile: { id: 'p', person: 'x'.repeat(64) }, fathom: () => { throw failure(thrown); } } as unknown as SessionHost;
    const note: RecoverNote = { from: 'y'.repeat(64), label: 'Phone', platform: 'web' };
    const ports = { db: {}, clock: { nowSeconds: () => 1 }, onError: () => undefined } as unknown as RecoveryPorts;
    expect(await recoverRestored(host, ports, note, signalOf(aborted))).toEqual({ status: 'waiting', cause });
  });
});
