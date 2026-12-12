import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adultAudienceWorld, adultDevice, adultStoreMeta, AUDIENCE_NOW, audienceRow, putKey, seedAdultKeys } from '../../../../test/fixtures/adult-audience';
import { fakeCalendars, type FakeCalendars } from '../../../../test/fixtures/fake-calendars';
import { fakeSigner } from '../../../../test/fake-signer';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME, writeDeviceKey } from '../../app/key-names';
import { createProfile } from '../../app/profiles';
import { SIGNER_RELAYS } from '../../app/signer-relays';
import { timestampsKey } from '../../app/device-db';
import { createStamper, sessionView, type CalendarFetch } from '../../app/stamp';
import { fromHex, utf8 } from '../../core/bytes';
import { inProcessLocks, insecureSeededRng } from '../../core/ports';
import { rootFingerprint } from '../../core/keys/vault';
import { rootKeyName, rootsIndexName } from '../../core/keys/keyring';
import { calendarFetch } from '../../platform/browser/calendar-fetch';
import { openIdbStore } from '../../platform/idb/idb-store';
import { liveItems } from '../../views/shared';
import { timeline } from '../../views/timeline';
import { loadAnchors, withAnchors } from '../../views/anchors';
import { confirmationWords } from '../timeline/confirmation';
import { createApp } from '../shell/root';

// Review Minor 9, through the real app composition (`createApp`): Dad's timestamp service stamps the child batches he signed (spec 15 §3, D5) for a child
// profile hosted on his device, and writes the fact in the child's vault. The world is stamp-app.test.ts's (Dad's composed guardian session, the runtime's
// `reconnectSigner` port the only stand-in, stand-in calendars behind the page's own request adapter), with Sam's vault added to the seeded events: two
// facts of Sam's tablet in his `own` tier, closed by a batch signed by Dad (the child pass of a guardian's device) and then one signed by Mum. A child-role
// profile row for Sam stands in the app database and `hosted` answers as ui/stamp/host.svelte.ts builds it from the shell's child profiles. No live server is contacted.

const boundary = vi.hoisted(() => ({ signer: null as unknown as { pubkey: string } }));
vi.mock('../setup/signers', async (original) => ({ ...(await original<object>()), reconnectSigner: async () => boundary.signer }));

const cleanup: (() => void | Promise<void>)[] = [];
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
beforeEach(() => { vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('indexedDB', new IDBFactory()); vi.stubGlobal('BroadcastChannel', Channel); vi.stubGlobal('__SYNC_BUILD__', 'test'); });
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const until = async (cond: () => boolean | Promise<boolean>, what: string) => { for (let i = 0; i < 600; i++) { if (await cond()) return; await new Promise((next) => setTimeout(next, 10)); } throw Error('never became true: ' + what); };

/** The page's `fetch` as the adapter calls it, answered by the stand-in calendars. */
function pageFetch(cals: FakeCalendars): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const body = await cals.fetch({ url, body: init.body as Uint8Array | undefined, accept: (init.headers as Record<string, string>).Accept!, maxBytes: 16_384, timeoutMs: 20_000 }, init.signal!);
    return new Response(body as Uint8Array<ArrayBuffer>, { status: 200 });
  }) as unknown as typeof fetch;
}

const ENTRY_A = '5a'.repeat(16), ENTRY_B = '5b'.repeat(16);

async function dadHostingSam() {
  const w = adultAudienceWorld();
  const { s } = w, fx = s.fx, dad = fx.people.dad.pubkey, sam = fx.people.sam.pubkey;
  // Sam's tablet writes in his `own` tier; its batches are signed by Dad, then by Mum (a batch's carrier is the tablet, the signer a guardian).
  s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: ENTRY_A, op: 'create', set: { date: '2027-01-15', mode: 'write', text: 'Swimming badge' } });
  s.batch('tabletSam', 'dad');
  s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: ENTRY_B, op: 'create', set: { date: '2027-01-16', mode: 'write', text: 'Second length' } });
  s.batch('tabletSam', 'mum');
  const samDevice = fx.devices.tabletSam;

  const inner = inProcessLocks();
  const locks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return inner.withLock(name, () => run(lock));
    return (async () => { const held = await inner.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const values = new Map<string, string>();
  const localStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const win = Object.assign(new EventTarget(), { indexedDB, localStorage, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks, onLine: true, userAgent: 'stamp-child-app', storage: { persist: async () => false } },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  vi.spyOn(Date, 'now').mockReturnValue(AUDIENCE_NOW * 1000);
  const signer = Object.assign(fakeSigner({ key: fx.people.dad.key }), { close() {} });
  boundary.signer = signer;
  const app = await createApp(win, { liveSync: false });
  cleanup.push(async () => { app.controller.stop(); await app.dispose().catch(() => {}); });
  const device = adultDevice(w, 'dad');
  const row = await createProfile(app.db, { rng: insecureSeededRng('stamp-child-app'), clock: { nowSeconds: () => AUDIENCE_NOW } },
    { person: dad, device: device.pubkey, role: 'guardian', name: 'Dad', colour: 'blue', familyId: fx.familyId, anchor: fx.people.mum.pubkey });
  // Sam's profile on this device: the child-role row the shell lists (its device key is in the child's own key store, never needed here).
  const childRow = await createProfile(app.db, { rng: insecureSeededRng('stamp-child-app-sam'), clock: { nowSeconds: () => AUDIENCE_NOW } },
    { person: sam, device: samDevice.pubkey, role: 'child', name: 'Sam', colour: 'teal', familyId: fx.familyId, anchor: fx.people.mum.pubkey });
  const keys = app.keyStore(row.id); if (!(await keys.unlockGrace())) throw Error('grace profile');
  await seedAdultKeys(w, 'dad', keys); await writeDeviceKey(keys, device);
  // A guardian holds the child's vault root (as the child pass hands it over), so Dad's session reads and writes Sam's `own` tier.
  const samRoot = fx.vaults.sam.root;
  await putKey(keys, rootKeyName(fx.vaults.sam.vaultId, rootFingerprint(samRoot)), fromHex(samRoot, 32));
  await putKey(keys, rootsIndexName(fx.vaults.sam.vaultId), utf8(JSON.stringify([rootFingerprint(samRoot)])));
  await keys.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=' + encodeURIComponent(SIGNER_RELAYS[0]!))); await keys.put(SESSION_KEY_NAME, utf8('7a'.repeat(32)));
  const seed = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
  try { await seed.commit({ events: { put: s.events.map((event) => audienceRow(event)) }, meta: await adultStoreMeta(w, 'dad', keys) }); }
  finally { await seed.close(); keys.lock(); }
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('open: ' + opened.reason);
  await opened.session.ready();
  return { w, app, row, childRow, session: opened.session, samDevice };
}

it('a guardian\'s stamper stamps the child batches it signed for a hosted child profile, not the other guardian\'s, and the fact lands in the child\'s vault', async () => {
  const { w, app, row, childRow, session, samDevice } = await dadHostingSam();
  const dad = w.s.fx.people.dad.pubkey, mum = w.s.fx.people.mum.pubkey, sam = w.s.fx.people.sam.pubkey, core = session.fathom();
  expect(childRow.role).toBe('child');
  const cals = fakeCalendars();
  const clock = { now: AUDIENCE_NOW, nowSeconds: () => clock.now };
  // As ui/stamp/host.svelte.ts builds it: the shell's child profiles, by person and device.
  const hosted = () => [{ person: childRow.person, device: childRow.device }];
  const stamper = createStamper(row, sessionView(session, hosted, insecureSeededRng('stamp-nonce')), {
    settings: app.db, fetch: calendarFetch(pageFetch(cals)) as CalendarFetch, clock, rng: insecureSeededRng('stamp-nonce'), timers: { schedule: () => () => undefined },
  });
  cleanup.push(() => stamper.stop());
  expect(childRow.device).toBe(samDevice.pubkey);

  // Dad's session sees Sam's chain: one batch he signed and one Mum signed.
  const chain = () => core.snapshot()!.ledger.chainFor(samDevice.pubkey, sam);
  expect(chain().map((b) => b.signer)).toEqual([dad, mum]);
  const [dadBatch, mumBatch] = chain().map((b) => b.eventId) as [string, string];
  expect(core.snapshot()!.ledger.record.children.some((c) => c.pubkey === sam)).toBe(true);
  const queue = async () => JSON.parse((await app.db.setting(timestampsKey(row.id)))!) as { items: { batch: string; owner: string }[] };
  const stamps = () => (liveItems(core.snapshot()!).get('timestamp') ?? []).filter((i) => i.owner === sam);

  // On: Dad's child-pass batch is queued, in the child's name; Mum's is not.
  await stamper.enable();
  await stamper.run();
  const items = (await queue()).items;
  expect(items.filter((i) => i.owner === sam).map((i) => i.batch)).toEqual([dadBatch]);
  expect(items.some((i) => i.batch === mumBatch)).toBe(false);
  expect(items.filter((i) => i.owner === dad).length, 'Dad\'s own chain is queued as well').toBeGreaterThan(0);
  expect(stamps()).toHaveLength(0);

  // Two hours on, the calendars name a block: the `timestamp` fact is written into Sam's vault, tier `own`, by Dad's device, and accepted.
  cals.mined = 981_000; // just after the batch was submitted at AUDIENCE_NOW: the chain was near 980,800 then (M3 residual)
  clock.now += 2 * 3600;
  await stamper.run();
  await until(() => stamps().length === 1, 'the child\'s timestamp fact is written');
  const [stamp] = stamps();
  const snap = core.snapshot()!;
  expect(stamp!.owner).toBe(sam);
  expect(stamp!.fields.batch).toBe(dadBatch);
  expect(stamp!.facts).toHaveLength(1);
  const fact = stamp!.facts[0]!;
  expect(fact.tierName).toBe('own');
  expect(fact.author).toBe(w.s.fx.devices.dadPhone.pubkey);
  expect(snap.ledger.facts.has(fact.id), 'accepted by the ledger, not refused or parked').toBe(true);
  expect(snap.ledger.facts.get(fact.id)!.author).toBe(w.s.fx.devices.dadPhone.pubkey);
  expect((await queue()).items.filter((i) => i.owner === sam)).toHaveLength(0);
  expect(stamps().filter((i) => i.fields.batch === mumBatch)).toHaveLength(0);
  // Nothing more is written for the child on a later round (Mum's batch stays unstamped by this device).
  clock.now += 7 * 3600;
  await stamper.run();
  expect(stamps()).toHaveLength(1);

  // The child's timeline reads the entry the batch covers as anchored.
  const months = timeline(snap, sam);
  const anchored = withAnchors(snap, months, await loadAnchors(snap, months));
  const entries = anchored.flatMap((m) => m.items).filter((i) => i.kind === 'entry');
  expect(entries.map((i) => i.id).sort()).toEqual([ENTRY_A, ENTRY_B].sort());
  const covered = entries.find((i) => i.id === ENTRY_A)!;
  expect(confirmationWords(covered.confirmation)).toBe('Anchored in Bitcoin block 981000');
  // The entry under Mum's batch is confirmed, not anchored: this device did not stamp it.
  expect(confirmationWords(entries.find((i) => i.id === ENTRY_B)!.confirmation)).toBe('Confirmed');
}, 60_000);
