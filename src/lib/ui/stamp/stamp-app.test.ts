import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adultAudienceWorld, adultDevice, adultStoreMeta, AUDIENCE_NOW, audienceRow, seedAdultKeys } from '../../../../test/fixtures/adult-audience';
import { fakeCalendars, type FakeCalendars } from '../../../../test/fixtures/fake-calendars';
import { fakeSigner } from '../../../../test/fake-signer';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME, writeDeviceKey } from '../../app/key-names';
import { createProfile } from '../../app/profiles';
import { SIGNER_RELAYS } from '../../app/signer-relays';
import { timestampsKey } from '../../app/device-db';
import { createStamper, saveTimestamp, sessionView, type CalendarFetch } from '../../app/stamp';
import { toHex, utf8 } from '../../core/bytes';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { calendarFetch } from '../../platform/browser/calendar-fetch';
import { openIdbStore } from '../../platform/idb/idb-store';
import { liveItems, str } from '../../views/shared';
import { timeline } from '../../views/timeline';
import { loadAnchors, withAnchors } from '../../views/anchors';
import { confirmationWords } from '../timeline/confirmation';
import { createApp } from '../shell/root';

// M7 finish acceptance 2, through the real app composition (`createApp`): Dad's composed session, a fake My Signet signing his batches (the runtime's
// `reconnectSigner` port is the only stand-in, as in root-source-batch.test.ts) and stand-in calendars (test/fixtures/fake-calendars.ts) behind the page's
// own request adapter (platform/browser/calendar-fetch.ts). No live server is contacted. The service is started as the page's host starts it
// (ui/stamp/host.svelte.ts): `createStamper` over `sessionView` of the open session, with the device database for its setting.

const boundary = vi.hoisted(() => ({ signer: null as unknown as { pubkey: string } }));
vi.mock('../setup/signers', async (original) => ({ ...(await original<object>()), reconnectSigner: async () => boundary.signer }));

const cleanup: (() => void | Promise<void>)[] = [];
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('BroadcastChannel', Channel); vi.stubGlobal('__SYNC_BUILD__', 'test'); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const until = async (cond: () => boolean | Promise<boolean>, what: string) => { for (let i = 0; i < 600; i++) { if (await cond()) return; await new Promise((next) => setTimeout(next, 10)); } throw Error('never became true: ' + what); };

/** The page's `fetch` as the adapter calls it, answered by the stand-in calendars; it also keeps every RequestInit the adapter built. */
function pageFetch(cals: FakeCalendars, inits: RequestInit[]): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    inits.push(init);
    const body = await cals.fetch({ url, body: init.body as Uint8Array | undefined, accept: (init.headers as Record<string, string>).Accept!, maxBytes: 16_384, timeoutMs: 20_000 }, init.signal!);
    return new Response(body as Uint8Array<ArrayBuffer>, { status: 200 });
  }) as unknown as typeof fetch;
}

async function dadApp() {
  const w = adultAudienceWorld();
  const inner = inProcessLocks();
  const locks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return inner.withLock(name, () => run(lock));
    return (async () => { const held = await inner.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const values = new Map<string, string>();
  const localStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const win = Object.assign(new EventTarget(), { indexedDB, localStorage, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks, onLine: true, userAgent: 'stamp-app', storage: { persist: async () => false } },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  vi.spyOn(Date, 'now').mockReturnValue(AUDIENCE_NOW * 1000);
  const signer = Object.assign(fakeSigner({ key: w.s.fx.people.dad.key }), { close() {} });
  boundary.signer = signer;
  const app = await createApp(win, { liveSync: false });
  cleanup.push(async () => { app.controller.stop(); await app.dispose().catch(() => {}); });
  const device = adultDevice(w, 'dad');
  const row = await createProfile(app.db, { rng: insecureSeededRng('stamp-app'), clock: { nowSeconds: () => AUDIENCE_NOW } },
    { person: w.s.fx.people.dad.pubkey, device: device.pubkey, role: 'guardian', name: 'Dad', colour: 'blue', familyId: w.s.fx.familyId, anchor: w.s.fx.people.mum.pubkey });
  const keys = app.keyStore(row.id); if (!(await keys.unlockGrace())) throw Error('grace profile');
  await seedAdultKeys(w, 'dad', keys); await writeDeviceKey(keys, device);
  await keys.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=' + encodeURIComponent(SIGNER_RELAYS[0]!))); await keys.put(SESSION_KEY_NAME, utf8('7a'.repeat(32)));
  const seed = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
  try { await seed.commit({ events: { put: w.s.events.map((event) => audienceRow(event)) }, meta: await adultStoreMeta(w, 'dad', keys) }); }
  finally { await seed.close(); keys.lock(); }
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('open: ' + opened.reason);
  await opened.session.ready();
  return { w, app, row, session: opened.session, device, signer };
}

it('on: a signed batch goes to two calendars blinded, its upgrade writes exactly one timestamp fact, and the timeline reads "Anchored in Bitcoin block N"; off and child: no request', async () => {
  const { w, app, row, session, device } = await dadApp();
  const dad = w.s.fx.people.dad.pubkey, core = session.fathom();
  const cals = fakeCalendars(), inits: RequestInit[] = [];
  const clock = { now: AUDIENCE_NOW, nowSeconds: () => clock.now };
  const start = (profile: { id: string; role: string }) => {
    const s = createStamper(profile, sessionView(session, () => [], insecureSeededRng('stamp-nonce')), {
      settings: app.db, fetch: calendarFetch(pageFetch(cals, inits)) as CalendarFetch, clock, rng: insecureSeededRng('stamp-nonce'), timers: { schedule: () => () => undefined },
    });
    cleanup.push(() => s.stop());
    return s;
  };
  const chain = () => core.snapshot()!.ledger.chainFor(device.pubkey, dad);
  const stamps = () => (liveItems(core.snapshot()!).get('timestamp') ?? []).filter((i) => i.owner === dad);

  // Off (the default): opening, a new entry and a signed batch contact no calendar.
  const stamper = start(row);
  expect(await app.db.setting(timestampsKey(row.id))).toBeNull();
  await stamper.run();
  const entry = await core.save({ vaultOwner: dad, tierName: 'private', content: { type: 'entry', item: '5a'.repeat(16), op: 'create', set: { date: '2027-01-15', mode: 'write', text: 'Swimming badge' } } });
  expect(entry.ok).toBe(true);
  await until(async () => (await core.requestBatch())?.state === 'signed' || chain().some((b) => b.n > 1), 'a batch is signed');
  await stamper.run();
  expect(cals.seen, 'off: no request').toHaveLength(0);
  const before = chain();
  expect(before.length, 'the world holds a batch of Dad\'s and the fake My Signet has signed another').toBeGreaterThanOrEqual(2);

  // On: the confirmed batches without a timestamp are queued (the backfill), and each goes to the first two calendars, blinded.
  await stamper.enable();
  await stamper.run();
  const posted = cals.seen.filter((s) => s.method === 'POST');
  expect(posted.length).toBe(before.length * 2);
  const ids = before.map((b) => b.eventId);
  for (const s of cals.seen) for (const id of ids) {
    expect(s.url).not.toContain(id);
    expect(toHex(s.body ?? new Uint8Array())).not.toContain(id);
  }
  for (const init of inits) expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', headers: { Accept: 'application/vnd.opentimestamps.v1' } });

  // A batch signed while it is on is queued by itself (the snapshot changes) and submitted.
  await core.save({ vaultOwner: dad, tierName: 'private', content: { type: 'entry', item: '5b'.repeat(16), op: 'create', set: { date: '2027-01-16', mode: 'write', text: 'Second length' } } });
  await until(async () => (await core.requestBatch(), chain().length > before.length), 'a second batch is signed');
  const newest = chain().at(-1)!.eventId;
  await until(async () => JSON.parse((await app.db.setting(timestampsKey(row.id)))!).items.some((i: { batch: string; branches: unknown[] }) => i.batch === newest && i.branches.length === 2), 'the new batch is submitted');
  expect(stamps()).toHaveLength(0);

  // Two hours on, the calendars' upgrades name a block: one `timestamp` fact per batch, through the normal save path, and no more afterwards.
  cals.mined = 981_000; // just after the batch was submitted at AUDIENCE_NOW: the chain was near 980,800 then (M3 residual)
  clock.now += 2 * 3600;
  await stamper.run();
  const all = chain().map((b) => b.eventId);
  expect(all.length).toBe(before.length + 1);
  await until(() => stamps().length === all.length, 'every batch has its timestamp fact');
  expect(stamps().filter((i) => str(i.fields.batch) === newest)).toHaveLength(1);
  expect(stamps().every((i) => i.facts.length === 1 && i.facts[0]!.content.op === 'create')).toBe(true);
  expect(JSON.parse((await app.db.setting(timestampsKey(row.id)))!).items).toHaveLength(0);
  const asked = cals.seen.length;
  clock.now += 7 * 3600;
  await stamper.run();
  expect(cals.seen.length).toBe(asked);
  expect(stamps()).toHaveLength(all.length);
  // A second write for a stamped batch is refused under the write lock (another device's fact arrived first).
  expect(await saveTimestamp(core, dad, 'family', newest, 'ab'.repeat(16), stamps()[0]!.facts[0]!.content.set!.ots as string)).toBe('exists');
  expect(stamps()).toHaveLength(all.length);

  // The timeline reads the entry's batch as anchored.
  const snap = core.snapshot()!;
  const months = timeline(snap, dad);
  const anchored = withAnchors(snap, months, await loadAnchors(snap, months));
  const item = anchored.flatMap((m) => m.items).find((i) => i.kind === 'entry' && i.id === '5b'.repeat(16))!;
  expect(confirmationWords(item.confirmation)).toBe('Anchored in Bitcoin block 981000');

  // Off again: the queue is gone and nothing is asked.
  await stamper.disable();
  expect(await app.db.setting(timestampsKey(row.id))).toBeNull();
  const afterOff = cals.seen.length;
  await core.save({ vaultOwner: dad, tierName: 'private', content: { type: 'entry', item: '5c'.repeat(16), op: 'create', set: { date: '2027-01-17', mode: 'write', text: 'Third' } } });
  await until(async () => (await core.requestBatch(), chain().length > all.length), 'a third batch is signed');
  await stamper.run();
  expect(cals.seen.length).toBe(afterOff);

  // A child-role profile never contacts a calendar, even with a queue stored under its id.
  await app.db.putSetting(timestampsKey('child-profile'), JSON.stringify({ v: 1, on: clock.now, seen: {}, items: [] }));
  const childStamper = start({ id: 'child-profile', role: 'child' });
  await childStamper.enable();
  await childStamper.run();
  expect(cals.seen.length).toBe(afterOff);
}, 60_000);

it('B1: a written timestamp fact does not make a batch due, and a batch covering only timestamps and batches is never stamped', async () => {
  const { w, app, row, session, device } = await dadApp();
  const dad = w.s.fx.people.dad.pubkey, core = session.fathom();
  const cals = fakeCalendars(), inits: RequestInit[] = [];
  const clock = { now: AUDIENCE_NOW, nowSeconds: () => clock.now };
  const stamper = createStamper(row, sessionView(session, () => [], insecureSeededRng('stamp-nonce')), {
    settings: app.db, fetch: calendarFetch(pageFetch(cals, inits)) as CalendarFetch, clock, rng: insecureSeededRng('stamp-nonce'), timers: { schedule: () => () => undefined },
  });
  cleanup.push(() => stamper.stop());
  const chain = () => core.snapshot()!.ledger.chainFor(device.pubkey, dad);
  const stamps = () => (liveItems(core.snapshot()!).get('timestamp') ?? []).filter((i) => i.owner === dad);
  const queue = async () => JSON.parse((await app.db.setting(timestampsKey(row.id)))!) as { items: { batch: string }[]; seen: Record<string, number> };

  // On, every confirmed batch stamped and its timestamp fact written (by this device, in Dad's vault).
  await stamper.enable();
  await stamper.run();
  cals.mined = 981_000; // just after the batch was submitted at AUDIENCE_NOW: the chain was near 980,800 then (M3 residual)
  clock.now += 2 * 3600;
  await stamper.run();
  const stamped = chain().length;
  await until(() => stamps().length === stamped, 'every batch has its timestamp fact');
  expect(stamps().every((i) => i.facts[0]!.author === device.pubkey)).toBe(true);
  expect((await queue()).items).toHaveLength(0);

  // A day and more later, with nothing else written: no batch is due, a scheduler round asks for none, and nothing is queued or sent.
  clock.now += 25 * 3600;
  vi.spyOn(Date, 'now').mockReturnValue(clock.now * 1000);
  expect(await core.batchDue(), 'the timestamp facts alone do not make a batch due').toBe(false);
  const asked = cals.seen.length;
  session.recheckPending('batch');
  await new Promise((next) => setTimeout(next, 300));
  await stamper.run();
  expect(chain()).toHaveLength(stamped);
  expect((await queue()).items).toHaveLength(0);
  expect(cals.seen.length).toBe(asked);

  // Even a batch that does get signed over them (here asked for directly) covers no work of Dad's: it is passed over, its chain mark moves, and nothing is sent.
  await until(async () => (await core.requestBatch(), chain().length > stamped), 'a batch over the timestamps is signed');
  const over = chain().at(-1)!;
  await stamper.run();
  expect((await queue()).items).toHaveLength(0);
  expect((await queue()).seen[`${device.pubkey}|${dad}`]).toBe(over.n);
  expect(cals.seen.length).toBe(asked);
  // And an entry written afterwards is stamped as usual.
  await core.save({ vaultOwner: dad, tierName: 'private', content: { type: 'entry', item: '5d'.repeat(16), op: 'create', set: { date: '2027-01-18', mode: 'write', text: 'Fourth' } } });
  await until(async () => (await core.requestBatch(), chain().length > over.n), 'a batch of real work is signed');
  await stamper.run();
  expect((await queue()).items.map((i) => i.batch)).toEqual([chain().at(-1)!.eventId]);
  expect(cals.seen.length).toBeGreaterThan(asked);
}, 60_000);
