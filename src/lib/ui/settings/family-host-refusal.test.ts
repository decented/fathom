import { afterEach, describe, expect, it, vi } from 'vitest';
import { familyHost } from './family-host.svelte';

// Spec 03 §3: a refusal is retried only when the person asks. A refused add-guardian flow stays refused: the host must not register it again by itself (R8-01).
const fake = vi.hoisted(() => ({ session: null as unknown, ports: {} as unknown, status: { name: 'Bea', linking: null } as unknown }));
vi.mock('../shell/shell.svelte', () => ({
  shell: {
    get snap() { return { session: fake.session, sessionState: {}, profiles: [] }; },
    get finishingRestore() { return false; },
    familyPorts: () => fake.ports,
  },
}));
const outcome = vi.hoisted(() => ({ next: { status: 'refused', detail: 'signer-refused' } as { status: string; detail?: string } }));
vi.mock('../../app/add-guardian', () => ({
  ADD_GUARDIAN_FLOW: 'add-guardian',
  beginAddGuardian: async () => ({ ok: true }),
  addGuardianStatus: async () => fake.status,
  runAddGuardian: async () => outcome.next,
}));

afterEach(() => familyHost.stop());
const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

describe('a refused add-guardian flow', () => {
  it('is registered once, runs once, and is not registered again until the person asks', async () => {
    const registered: (() => Promise<unknown>)[] = [];
    fake.session = {
      closed: false,
      profile: { role: 'guardian' },
      withHost: <T>(fn: (host: unknown) => Promise<T>) => fn({ keyStore: {} }),
      addHostPending: vi.fn((_id: string, run: (host: unknown, signal: AbortSignal) => Promise<unknown>) => { registered.push(() => run({}, new AbortController().signal)); return () => undefined; }),
    };
    expect(await familyHost.startAddGuardian({ guardian: 'be'.repeat(32), name: 'Bea', colour: 'blue' })).toEqual({ ok: true });
    expect(registered).toHaveLength(1);
    await registered[0]!(); // the scheduler's one run: refused, with the progress kept
    await settle();
    expect(registered).toHaveLength(1);
    await familyHost.refreshGuardian(); // a later read (a timer, a snapshot) does not run it again either
    await settle();
    expect(registered).toHaveLength(1);
  });

  it('a refusal does not stop the next add from being registered when the person begins it', async () => {
    const registered: (() => Promise<unknown>)[] = [];
    fake.session = {
      closed: false,
      profile: { role: 'guardian' },
      withHost: <T>(fn: (host: unknown) => Promise<T>) => fn({ keyStore: {} }),
      addHostPending: vi.fn((_id: string, run: (host: unknown, signal: AbortSignal) => Promise<unknown>) => { registered.push(() => run({}, new AbortController().signal)); return () => undefined; }),
    };
    outcome.next = { status: 'refused', detail: 'already-member' };
    fake.status = { name: 'Bea', linking: null };
    expect(await familyHost.startAddGuardian({ guardian: 'be'.repeat(32), name: 'Bea', colour: 'blue' })).toEqual({ ok: true });
    await registered[0]!();
    await settle();
    expect(registered).toHaveLength(1);
    fake.status = null; // the refusal cleared its progress, or the person cancelled
    await familyHost.refreshGuardian();
    fake.status = { name: 'Cy', linking: null };
    expect(await familyHost.startAddGuardian({ guardian: 'ce'.repeat(32), name: 'Cy', colour: 'blue' })).toEqual({ ok: true });
    expect(registered).toHaveLength(2);
  });

  it('an older run that finishes after a press does not drop the newer registration, so nothing runs again without a press', async () => {
    const registered: (() => Promise<unknown>)[] = [];
    fake.session = {
      closed: false,
      profile: { role: 'guardian' },
      withHost: <T>(fn: (host: unknown) => Promise<T>) => fn({ keyStore: {} }),
      addHostPending: vi.fn((_id: string, run: (host: unknown, signal: AbortSignal) => Promise<unknown>) => { registered.push(() => run({}, new AbortController().signal)); return () => undefined; }),
    };
    fake.status = { name: 'Bea', linking: null };
    expect(await familyHost.startAddGuardian({ guardian: 'be'.repeat(32), name: 'Bea', colour: 'blue' })).toEqual({ ok: true });
    fake.status = { name: 'Cy', linking: null };
    expect(await familyHost.startAddGuardian({ guardian: 'ce'.repeat(32), name: 'Cy', colour: 'blue' })).toEqual({ ok: true });
    expect(registered).toHaveLength(2);
    outcome.next = { status: 'done' };
    await registered[0]!(); // the first press's run ends now
    await settle();
    expect(registered).toHaveLength(2);
  });

  it('a finished flow is registered afresh when another add is begun', async () => {
    const registered: (() => Promise<unknown>)[] = [];
    fake.session = {
      closed: false,
      profile: { role: 'guardian' },
      withHost: <T>(fn: (host: unknown) => Promise<T>) => fn({ keyStore: {} }),
      addHostPending: vi.fn((_id: string, run: (host: unknown, signal: AbortSignal) => Promise<unknown>) => { registered.push(() => run({}, new AbortController().signal)); return () => undefined; }),
    };
    outcome.next = { status: 'done' };
    fake.status = null;
    expect(await familyHost.startAddGuardian({ guardian: 'be'.repeat(32), name: 'Bea', colour: 'blue' })).toEqual({ ok: true });
    await registered[0]!();
    await settle();
    fake.status = { name: 'Cy', linking: null };
    expect(await familyHost.startAddGuardian({ guardian: 'ce'.repeat(32), name: 'Cy', colour: 'blue' })).toEqual({ ok: true });
    expect(registered).toHaveLength(2);
  });
});
