import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adultAudienceWorld, adultDevice, adultStoreMeta, AUDIENCE_EVENT, audienceRow, audienceWrapsTo, openAdult, seedAdultKeys } from '../../../../test/fixtures/adult-audience';
import { calendarAccess } from '../../app/audience-access';
import { writeDeviceKey } from '../../app/key-names';
import { createProfile } from '../../app/profiles';
import { routeDeviceWrap } from '../../app/wrap-router';
import { readFactTags } from '../../core/events/fact-event';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { openIdbStore } from '../../platform/idb/idb-store';
import { calendarEventDetail } from '../../views/calendar';
import { calendarValues, editCalendarRequest } from '../calendar/requests';
import { createApp } from './root';

// Ruling 6 through the real app composition (`createApp`) on the receiving side only: Mum is a core session (`createApp` has no injectable relay transport: its
// sync transport is a browser Worker over real WebSockets, so the live lane is the e2e's). Mum's ordinary fan-out stages her audience tier for Dad, who joined after it was registered;
// Dad's app routes the wrap as its live lane does (`routeDeviceWrap`), and its composed session then reads Mum's event, may edit it, and saves the edit
// in Mum's audience tier. An earlier fix passed its unit tests while the real wiring dropped it; this one is held to the composed session.

const cleanup: (() => void | Promise<void>)[] = [];
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('BroadcastChannel', Channel); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function dadApp(w: ReturnType<typeof adultAudienceWorld>) {
  const inner = inProcessLocks();
  const locks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return inner.withLock(name, () => run(lock));
    return (async () => { const held = await inner.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const values = new Map<string, string>();
  const localStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const win = Object.assign(new EventTarget(), { indexedDB, localStorage, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks, onLine: false, userAgent: 'synthetic', storage: { persist: async () => false } },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  const app = await createApp(win, { liveSync: false });
  cleanup.push(async () => { app.controller.stop(); await app.dispose().catch(() => {}); });
  const device = adultDevice(w, 'dad');
  const row = await createProfile(app.db, { rng: insecureSeededRng('root-adult-audience'), clock: { nowSeconds: () => 1_800_000_000 } },
    { person: w.s.fx.people.dad.pubkey, device: device.pubkey, role: 'guardian', name: 'Dad', colour: 'blue', familyId: w.s.fx.familyId, anchor: w.s.fx.people.mum.pubkey });
  const keys = app.keyStore(row.id); if (!(await keys.unlockGrace())) throw Error('grace profile');
  await seedAdultKeys(w, 'dad', keys); await writeDeviceKey(keys, device);
  const seed = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
  try { await seed.commit({ events: { put: w.s.events.map(event => audienceRow(event)) }, meta: await adultStoreMeta(w, 'dad', keys) }); }
  finally { await seed.close(); keys.lock(); }
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('open: ' + opened.reason);
  await opened.session.ready();
  return { app, row, session: opened.session };
}

it('the other guardian\'s composed app takes the audience delivery, reads the event made before they joined, may edit it, and saves the edit', async () => {
  const w = adultAudienceWorld(), mum = await openAdult(w, 'mum');
  cleanup.push(async () => { await mum.f.close(); await mum.store.close(); });
  expect(await mum.f.ensureChildEpochFanout({ expectedRecord: mum.f.snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'committed' });
  const wraps = await audienceWrapsTo(mum.store, w.s.fx.devices.dadPhone.pubkey);
  expect(wraps.length).toBeGreaterThan(0);
  const { app, row, session } = await dadApp(w), core = session.fathom(), mumKey = w.s.fx.people.mum.pubkey, dad = w.s.fx.people.dad.pubkey;
  const before = core.snapshot()!;
  expect(calendarEventDetail(before, dad, mumKey, AUDIENCE_EVENT, calendarAccess(before, core, null))).toBeNull();
  for (const wrap of wraps) expect(await routeDeviceWrap(core, wrap.wire, new AbortController().signal)).toEqual({ kind: 'done', as: 'epoch' });
  const snap = core.snapshot()!, detail = calendarEventDetail(snap, dad, mumKey, AUDIENCE_EVENT, calendarAccess(snap, core, null));
  expect(detail).toMatchObject({ canEdit: true, tierId: w.tier, event: { summary: 'Swimming' } });
  // The edit the calendar editor builds for a guardian who does not own the event: it stays in Mum's audience tier.
  const request = editCalendarRequest(snap, dad, mumKey, AUDIENCE_EVENT, { ...calendarValues(detail!.event, w.tier), summary: 'Swimming at 5' });
  expect(request).toMatchObject({ vaultOwner: mumKey, tierName: 'audience', tierId: w.tier });
  const saved = await core.saveMany([request!], { expectedRecord: snap.ledger.record.eventId });
  expect(saved.ok).toBe(true);
  if (saved.ok) expect(saved.events.map(event => readFactTags(event)?.tierId)).toEqual([w.tier]);
  const after = core.snapshot()!;
  expect(calendarEventDetail(after, dad, mumKey, AUDIENCE_EVENT, calendarAccess(after, core, null))?.event.summary).toBe('Swimming at 5');
  // Closed and opened again, the composed session loads the delivered audience keys from storage: it still reads the event and may edit it.
  await app.runtime.closeProfile();
  const reopened = await app.runtime.openProfile(row); if (!reopened.ok) throw Error('reopen: ' + reopened.reason);
  await reopened.session.ready();
  const fresh = reopened.session.fathom(), cold = fresh.snapshot()!;
  expect(calendarEventDetail(cold, dad, mumKey, AUDIENCE_EVENT, calendarAccess(cold, fresh, null))).toMatchObject({ canEdit: true, event: { summary: 'Swimming at 5' } });
});
