import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { verifyEvent } from 'nostr-tools/pure';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { openIdbStore } from '../platform/idb/idb-store';
import { initializeDeviceSetupTarget } from './device-setup-target';

// Spec 02 §3, 05 §4: the existing device's steps must fit in the code's 10 minutes, and checking signatures is most of their work, so one step checks a fact's once however many times it proves the same facts.
// Every check that is not a cache hit reaches nostr-tools' verifyEvent.
vi.mock('nostr-tools/pure', async (original) => { const mod = await original<typeof import('nostr-tools/pure')>(); return { ...mod, verifyEvent: vi.fn(mod.verifyEvent) }; });
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

async function repeats(batches: number): Promise<Record<string, Record<string, number>>> {
  const h = await deviceSetupPairFixture({ batches }); cleanup.push(() => h.close());
  const spy = vi.mocked(verifyEvent), again: Record<string, Record<string, number>> = {};
  /** How many checks of a signature this step had already checked, by kind. */
  const step = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    spy.mockClear(); const result = await work(), seen = new Set<string>(), kinds: Record<string, number> = {};
    for (const [event] of spy.mock.calls) { const key = event.id + event.sig; if (seen.has(key)) kinds[event.kind] = (kinds[event.kind] ?? 0) + 1; seen.add(key); }
    expect(seen.size).toBeGreaterThan(batches); again[name] = kinds; return result;
  };
  const issued = await step('issue', () => h.source.issueDeviceSetupSource()); if (issued.kind !== 'issued') throw Error(JSON.stringify(issued));
  const started = await initializeDeviceSetupTarget(h.ports, issued.qr, { scope: h.targetScope, check() {}, onUri() {} }); if (started.kind !== 'pending') throw Error(JSON.stringify(started));
  const store = await openIdbStore({ factory: h.factory, devicePubkey: (await h.db.profile(started.profile))!.device }); cleanup.push(() => store.close());
  const wire = (await store.events()).find((event) => event.kind === 1059)!.wire;
  const hello = await step('hello', () => h.source.acceptDeviceSetupSourceHello(wire)); if (hello.kind !== 'candidate') throw Error(JSON.stringify(hello));
  expect((await step('confirm', () => h.source.confirmDeviceSetupSource(hello.candidate))).kind).toBe('bound');
  return again;
}

// A handful (the signed settings, the children's guardian links) are read more than once by readers of their own. What matters is that no more are for a longer history.
it('the existing device checks no more signatures again for a longer history: showing the code, reading the hello, confirming', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const short = await repeats(6), long = await repeats(18);
  expect(long).toEqual(short);
}, 120_000);
