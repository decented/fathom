import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { fromHex, toHex } from '../src/lib/core/bytes';
import type { VerifiedEvent } from '../src/lib/core/events/event';
import { newDeviceKey, readFactTags } from '../src/lib/core/events/fact-event';
import { wireJson } from '../src/lib/core/events/wire';
import { rootKeyName } from '../src/lib/core/keys/keyring';
import { buildRootLock } from '../src/lib/core/keys/root-lock';
import { rootFingerprint } from '../src/lib/core/keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, type KeyStore, memoryKeyStore } from '../src/lib/core/ports';
import { openFathom } from '../src/lib/core/session';
import { memoryStore } from '../src/lib/core/store/memory';
import { dbName, type EventRow, META, type Store, type Write } from '../src/lib/core/store/store';
import { openIdbStore } from '../src/lib/platform/idb/idb-store';
import { signDeterministic } from './deterministic-sign';
import { fakeSigner } from './fake-signer';
import { scenario } from './fixtures/scenario';

// Spec 05 §4 "Decrypt into memory": plaintext is never written to disk, family data kept outside facts included. This runs a whole
// family through a writer session, then reads back EVERY row of EVERY store (memory store, and the IndexedDB store's raw object
// stores) and looks for what must not be there: names, entry text, the family id, vault ids, roots and member (identity) pubkeys.
//
// What may sit in clear, and why (each is an exception to the scan below, nothing else is):
//  E1  events / parked and their derived fact-meta rows: the signed public tier id (`v` / `tierId`), used to select keys (05 §4, 06 §2). The `c` counter stays in the scan.
//  E2  device pubkeys: row `author` (including derived fact-meta), the wire's `pubkey`, and the `from` of the meta lock. They are keys of devices, not of people (05 §4, 04 §3).
//  E3  gift-wrap (kind 1059) rows: the `p` tag, the recipient identity (a root lock is stored as it came, 05 §9, 06 §5).
//  E4  outbox relay URLs and blob `servers` (media server URLs): they name no person (the reviewer's L4).
//  E5  the database name `fathom-<device pubkey prefix>` (05 §4).
// Ciphertext (event `content`, the `m1:` sealed values, the meta lock's `ct`, blob bytes) is scanned like everything else.

const NOW = 1_800_000_000;
const DIARY = 'Mum private diary: the dentist on Thursday, then the surprise party for Dad';
const DAD_NOTE = 'Dad family note: remember the plumber comes at nine';
const SAM_NOTE = 'Sam own note: my secret hideout is behind the shed';
const FAMILY_NOTE = 'Family shared note: holiday cottage booked for August';
const item = (n: number): string => n.toString(16).padStart(32, '0');

type Dumped = { store: string; key: string; text: string }[];

const stringify = (x: unknown): string => JSON.stringify(x, (_k, v) => (v instanceof Uint8Array ? `bytes:${toHex(v)}|${new TextDecoder('latin1').decode(v)}` : v));

/** A row as a string for scanning, with the excepted fields (E1-E4) taken out. */
function scannable(store: string, row: unknown): string {
  if (store === 'fact-meta') {
    const r = { ...(row as Record<string, unknown>) };
    delete r['tierId']; // E1, derived only from the original signed outer v tag.
    delete r['author']; // E2, derived only from the signed device pubkey.
    return stringify(r);
  }
  if (store === 'events' || store === 'parked') {
    const r = { ...(row as EventRow) } as Record<string, unknown>;
    delete r['v']; // E1
    delete r['author']; // E2
    const wire = JSON.parse(r['wire'] as string) as Record<string, unknown>;
    // E1: the tier id is the `v` tag. E3: a gift wrap's `p` tag. Every other tag stays in the scan, so a tag that ever carries a name or a pubkey is caught.
    wire['tags'] = (wire['tags'] as string[][]).filter((t) => !(t[0] === 'v' || (wire['kind'] === 1059 && t[0] === 'p')));
    delete wire['pubkey']; // E2
    r['wire'] = JSON.stringify(wire);
    return stringify(r);
  }
  if (store === 'deleted') {
    const r = { ...(row as Record<string, unknown>) };
    delete r['author']; // E2
    return stringify(r);
  }
  if (store === 'outbox') {
    const r = { ...(row as Record<string, unknown>) };
    delete r['relays']; // E4
    return stringify(r);
  }
  if (store === 'blobs') {
    const r = { ...(row as Record<string, unknown>) };
    delete r['servers']; // E4
    return stringify(r);
  }
  return stringify(row);
}

/** Every row of every store of a memory store; its `meta` keys are the ones its commits wrote (the interface has no listing). */
async function dumpMemory(store: Store, metaKeys: ReadonlySet<string>): Promise<Dumped> {
  const out: Dumped = [];
  const all = await store.readAll();
  for (const r of all.events) out.push({ store: 'events', key: r.id, text: scannable('events', r) });
  for (const r of all.parked) out.push({ store: 'parked', key: r.id, text: scannable('parked', r) });
  for (const r of all.outbox) out.push({ store: 'outbox', key: r.id, text: scannable('outbox', r) });
  for (const h of all.blobHashes) out.push({ store: 'blobs', key: h, text: scannable('blobs', await store.blob(h)) });
  for (const r of await store.deletedRows()) out.push({ store: 'deleted', key: r.id, text: scannable('deleted', r) });
  for (const r of await store.drafts()) out.push({ store: 'drafts', key: r.id, text: scannable('drafts', r) });
  let factCursor: { source: 'events' | 'parked'; id: string } | undefined;
  for (;;) {
    const page = await store.factMetadataPage(factCursor ? { after: factCursor } : {});
    for (const row of page.rows) out.push({ store: 'fact-meta', key: `${row.source}:${row.id}`, text: scannable('fact-meta', row) });
    if (page.after === null) break;
    factCursor = page.after;
  }
  for (const k of [...metaKeys].sort()) {
    const v = await store.meta(k);
    if (v !== null) out.push({ store: 'meta', key: k, text: stringify({ k, v }) });
  }
  return out;
}

/** Every row of every object store of the database, read through the raw IndexedDB API. */
async function dumpIdb(factory: IDBFactory, devicePubkey: string): Promise<Dumped> {
  const db = await new Promise<IDBDatabase>((res, rej) => {
    const r = factory.open(dbName(devicePubkey));
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const done = <T>(r: IDBRequest<T>): Promise<T> => new Promise((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))));
  const out: Dumped = [];
  const names = [...db.objectStoreNames];
  for (const name of names) {
    const os = db.transaction(name, 'readonly').objectStore(name);
    const [rows, keys] = await Promise.all([done(os.getAll()), done(os.getAllKeys())]);
    rows.forEach((row, i) => out.push({ store: name, key: String(keys[i]), text: name === 'meta' ? stringify({ k: keys[i], v: row }) : scannable(name, row) }));
  }
  db.close();
  return out;
}

const recordV3 = (s: ReturnType<typeof scenario>): VerifiedEvent => signDeterministic({ kind: 4464, created_at: 1_700_000_001, tags: [], content: JSON.stringify({ ...JSON.parse(s.fx.recordEvents[1]!.content), version: 3 }) }, s.fx.people.mum.key.secretKey);

/** What must not be readable anywhere (each entry is a label and a pattern). */
function needlesOf(s: ReturnType<typeof scenario>): { label: string; re: RegExp }[] {
  const { people, vaults, familyId } = s.fx;
  const word = (w: string): RegExp => new RegExp(`(?<![A-Za-z0-9])${w}(?![A-Za-z0-9])`);
  const lit = (x: string): RegExp => new RegExp(x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const out: { label: string; re: RegExp }[] = [];
  for (const [n, re] of [['Mum', word('Mum')], ['Dad', word('Dad')], ['Sam', word('Sam')], ['Ada', word('Ada')]] as const) out.push({ label: `name ${n}`, re });
  for (const t of [DIARY, DAD_NOTE, SAM_NOTE, FAMILY_NOTE]) out.push({ label: `entry text ${t.slice(0, 12)}`, re: lit(t) });
  for (const w of ['dentist', 'plumber', 'hideout', 'cottage']) out.push({ label: `entry word ${w}`, re: lit(w) });
  out.push({ label: 'family id', re: lit(familyId) });
  for (const [n, p] of Object.entries(people)) out.push({ label: `identity pubkey of ${n}`, re: lit(p.pubkey) });
  for (const [n, v] of Object.entries(vaults)) {
    out.push({ label: `vault id of ${n}`, re: lit(v.vaultId) }, { label: `root of ${n}`, re: lit(v.root) }, { label: `root fingerprint of ${n}`, re: lit(rootFingerprint(v.root)) });
  }
  return out;
}

/** Tier ids may be in clear only in the signed outer fields and exact derived metadata (E1). */
function tierNeedles(s: ReturnType<typeof scenario>): { label: string; re: RegExp }[] {
  return Object.entries(s.fx.vaults).flatMap(([n, v]) => Object.entries(v.tiers).map(([t, id]) => ({ label: `tier id ${n}/${t}`, re: new RegExp(id) })));
}

function expectNoPlaintext(dump: Dumped, s: ReturnType<typeof scenario>, what: string): void {
  const hits: string[] = [];
  const needles = needlesOf(s);
  const tiers = tierNeedles(s);
  for (const row of dump) {
    for (const n of needles) if (n.re.test(row.text)) hits.push(`${what} ${row.store}/${row.key.slice(0, 16)}: ${n.label}`);
    // E1: the tier id sits in the event rows' own fields (taken out above), and nowhere else.
    for (const n of tiers) if (n.re.test(row.text)) hits.push(`${what} ${row.store}/${row.key.slice(0, 16)}: ${n.label}`);
  }
  expect(hits).toEqual([]);
}

/** Wraps a store so the `meta` keys its commits write are known (the Store interface cannot list them). */
function tracking(inner: Store): { store: Store; metaKeys: Set<string> } {
  const metaKeys = new Set<string>();
  const store = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'commit') {
        return (w: Write) => {
          for (const k of Object.keys(w.meta ?? {})) metaKeys.add(k);
          return target.commit(w);
        };
      }
      const v: unknown = Reflect.get(target, prop);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { store, metaKeys };
}

const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
  const t = readFactTags(ev)!;
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t.tierId, c: t.counter, authored, storedAt: 0 };
};

/**
 * The family on mum's phone: a second guardian (Dad), a child (Sam), entries in every tier, records v1 to v3, a root lock addressed to
 * mum, a batch refused by the signer (so the sign queue holds a template), and a draft.
 */
async function runMumsPhone(inner: Store, ks: KeyStore, s: ReturnType<typeof scenario>): Promise<{ metaKeys: Set<string> }> {
  const { store, metaKeys } = tracking(inner);
  const { mum } = s.fx.people;
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: item(1), op: 'create', set: { record: s.fx.recordEvents[0] } });
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: item(1), op: 'edit', set: { record: s.fx.recordEvents[1] } });
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: item(1), op: 'edit', set: { record: recordV3(s) } });
  s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: item(2), op: 'create', set: { date: '2026-01-01', mode: 'write', text: FAMILY_NOTE } });
  s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: item(3), op: 'create', set: { date: '2026-01-01', mode: 'write', text: DAD_NOTE } });
  s.fact('samPhone', 'sam', 'own', { type: 'entry', item: item(4), op: 'create', set: { date: '2026-01-01', mode: 'write', text: SAM_NOTE } });
  for (const v of Object.values(s.fx.vaults)) await ks.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  await inner.commit({ events: { put: s.events.map((e) => rowOf(e, e.pubkey === s.fx.devices.mumPhone.pubkey)) } });

  const signer = fakeSigner({ key: mum.key, approve: () => false });
  const f = await openFathom({ store, keyStore: ks, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('plain-mum'), device: s.fx.devices.mumPhone, person: mum.pubkey, signer });
  await f.setFamily({ anchor: mum.pubkey, familyId: s.fx.familyId, records: [...s.fx.recordEvents, recordV3(s)] });
  expect(f.snapshot()!.records.map((r) => r.version)).toEqual([1, 2, 3]);
  expect((await f.save({ vaultOwner: mum.pubkey, tierName: 'private', content: { type: 'entry', item: item(5), op: 'create', set: { date: '2026-01-02', mode: 'write', text: DIARY } } })).ok).toBe(true);
  // A root lock addressed to mum, kept as received (E3).
  const lock = buildRootLock({ device: s.fx.devices.dadPhone, recipient: mum.pubkey, vaultId: s.fx.vaults.dad.vaultId, root: s.fx.vaults.dad.root, rng: insecureSeededRng('plain-lock'), clock: fixedClock(NOW) });
  expect((await f.receive([JSON.parse(wireJson(lock))])).stored).toContain(lock.id);
  // A refused batch leaves its template in the sign queue (03 §3).
  expect((await f.requestBatch())?.state).toBe('rejected');
  await store.putDraft({ id: 'd1', iv: Uint8Array.of(1, 2, 3), data: Uint8Array.of(4, 5, 6), updatedAt: NOW });
  await f.close();
  // Rows of the other stores, so the scan covers all of them: a parked event, a barrier row, an outbox row (relay URL, E4) and a blob with its media server (E4).
  const parkedFrom = s.events.find((e) => e.pubkey === s.fx.devices.dadPhone.pubkey)!;
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 255);
  await inner.commit({
    parked: { put: [{ id: 'aa'.repeat(32), wire: wireJson(parkedFrom), author: parkedFrom.pubkey, reason: 'unknown-device', since: NOW, nextRetry: null }] },
    deleted: { put: [{ id: 'bb'.repeat(32), type: 'event', author: s.fx.devices.dadPhone.pubkey, c: 9, l: '9', cause: null, at: NOW }] },
    outbox: { put: [{ id: 'cc'.repeat(32), type: 'event', ref: 'cc'.repeat(32), relays: { 'wss://relay.example': { state: 'pending', attempts: 0, nextAt: null } }, createdAt: NOW }] },
    blobs: { put: [{ sha256: 'dd'.repeat(32), bytes, servers: { 'https://media.example': 'pending' } }] },
  });
  return { metaKeys };
}

/** A new device of mum's, not yet bound, whose self-binding waits for a sleeping signer: that leaves `recovery` (and a queued request) in `meta`. */
async function runNewPhone(inner: Store, ks: KeyStore, s: ReturnType<typeof scenario>, device = newDeviceKey(insecureSeededRng('plain-new-phone'))): Promise<{ metaKeys: Set<string> }> {
  const { store, metaKeys } = tracking(inner);
  const { mum } = s.fx.people;
  for (const v of Object.values(s.fx.vaults)) await ks.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); // what a restore has stored by now
  const signer = fakeSigner({ key: mum.key, available: () => false });
  const f = await openFathom({ store, keyStore: ks, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('plain-new'), device, person: mum.pubkey, signer });
  await f.setFamily({ anchor: mum.pubkey, familyId: s.fx.familyId, records: [...s.fx.recordEvents, recordV3(s)] });
  await f.save({ vaultOwner: mum.pubkey, tierName: 'private', content: { type: 'entry', item: item(6), op: 'create', set: { date: '2026-01-03', mode: 'write', text: DIARY } } });
  expect(await f.selfBind({ label: 'New phone', platform: 'web' })).toEqual({ ok: false, reason: 'waiting-for-signer' });
  await f.close();
  return { metaKeys };
}

const family = () => {
  const s = scenario();
  s.standardFamily();
  return s;
};

describe('no plaintext at rest (spec 05 §4 "Decrypt into memory")', () => {
  it('the memory store holds no name, entry text, family id, vault id, root or member pubkey in clear after a whole family has run', async () => {
    const s = family();
    const store = memoryStore();
    const ks = memoryKeyStore();
    const { metaKeys } = await runMumsPhone(store, ks, s);
    const dump = await dumpMemory(store, metaKeys);
    // The scan is not vacuous: every sealed key is there, sealed, and the sign queue holds a template.
    for (const k of [META.anchor, META.familyId, META.records, META.signQueue]) expect((await store.meta(k))?.startsWith('m1:'), k).toBe(true);
    expect(dump.some((r) => r.store === 'events' && r.text.includes('"kind":1059'))).toBe(true);
    expect(metaKeys.has(META.metaLock)).toBe(true);
    expectNoPlaintext(dump, s, 'memory');
  });

  it('the new device\'s pending self-binding is sealed too (recovery and the queued request)', async () => {
    const s = family();
    const store = memoryStore();
    const ks = memoryKeyStore();
    const { metaKeys } = await runNewPhone(store, ks, s);
    for (const k of [META.recovery, META.signQueue]) expect((await store.meta(k))?.startsWith('m1:'), k).toBe(true);
    expectNoPlaintext(await dumpMemory(store, metaKeys), s, 'memory (new phone)');
  });

  it('the IndexedDB store holds none either, read back through the raw object stores', async () => {
    const s = family();
    const factory = new IDBFactory();
    const ks = memoryKeyStore();
    const idb = await openIdbStore({ factory, devicePubkey: s.fx.devices.mumPhone.pubkey });
    await runMumsPhone(idb, ks, s);
    await idb.close();
    const dump = await dumpIdb(factory, s.fx.devices.mumPhone.pubkey);
    for (const name of ['events', 'meta', 'blobs', 'deleted', 'drafts', 'outbox', 'parked']) expect(dump.some((r) => r.store === name), `${name} has a row`).toBe(true);
    expect(dump.filter((r) => r.store === 'meta').map((r) => r.key)).toEqual(expect.arrayContaining([META.anchor, META.familyId, META.records, META.signQueue, META.metaLock]));
    expectNoPlaintext(dump, s, 'indexedDB');

    const s2 = family();
    const factory2 = new IDBFactory();
    const device = newDeviceKey(insecureSeededRng('plain-new-phone-idb'));
    const idb2 = await openIdbStore({ factory: factory2, devicePubkey: device.pubkey });
    await runNewPhone(idb2, memoryKeyStore(), s2, device);
    await idb2.close();
    const dump2 = await dumpIdb(factory2, device.pubkey);
    expect(dump2.filter((r) => r.store === 'meta').map((r) => r.key)).toEqual(expect.arrayContaining([META.recovery, META.signQueue]));
    expectNoPlaintext(dump2, s2, 'indexedDB (new phone)');
  });

  it('the scan can fail: a sealed slot written in clear is caught (guards against a vacuous test)', async () => {
    const s = family();
    const store = memoryStore();
    const { metaKeys } = await runMumsPhone(store, memoryKeyStore(), s);
    await store.commit({ meta: { future: JSON.stringify({ guardian: 'Mum', family: s.fx.familyId }) } });
    metaKeys.add('future');
    const dump = await dumpMemory(store, metaKeys);
    expect(() => expectNoPlaintext(dump, s, 'memory')).toThrow();
  });
});

describe('every meta key is accounted for (spec 05 §4)', () => {
  it('after a full run, each `meta` key is sealed, a counter or clock, the schema version or the meta lock: nothing else', async () => {
    const s = family();
    const store = memoryStore();
    const { metaKeys } = await runMumsPhone(store, memoryKeyStore(), s);
    const plain = new Set<string>([META.counter, META.highWater, META.mode, META.latestRelaySec, META.lastBatchAt, META.schema, META.metaLock, 'restore']);
    const sealed = new Set<string>([META.anchor, META.familyId, META.records, META.recovery, META.signQueue]);
    for (const k of metaKeys) {
      const v = await store.meta(k);
      if (v === null) continue;
      expect(sealed.has(k) ? v.startsWith('m1:') : plain.has(k), k).toBe(true);
    }
  });
});
