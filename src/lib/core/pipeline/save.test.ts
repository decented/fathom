import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import type { DeviceName } from '../../../../test/fixtures/family';
import { toHex } from '../bytes';
import { trustStored, type VerifiedEvent } from '../events/event';
import { type DeviceKey, newDeviceKey, readFactTags } from '../events/fact-event';
import { buildBatchTemplate } from '../batches/batch';
import { deviceItemId } from '../facts/fields';
import { parseWire, wireJson } from '../events/wire';
import type { TierName } from '../facts/authority';
import { epochId } from '../keys/vault';
import { fixedClock, insecureSeededRng, type Clock } from '../ports';
import { memoryStore } from '../store/memory';
import { planOutboxV2 } from '../store/outbox-migration';
import { type EventRow, META, type Store } from '../store/store';
import { openFact, type OpenResult } from '../events/seal';
import { rebuild, type Snapshot } from './rebuild';
import { isFactTooLarge, prepareSaveMany, save, saveMany, type SaveRequest, sealMany, type SessionInternals } from './save';
import { save as lazySave } from './save-entry';
import { isFactTooLarge as lightIsFactTooLarge } from './save-errors';
import { admit } from './receive';
import type { VerifyCache } from '../events/event';
import { MAX_CONTENT_CHARS } from '../facts/content';
import { buildLedger } from '../model/ledger';
import { MAX_JUMP } from '../facts/order';
import type { ErasedFact } from '../model/ledger';

type Scenario = ReturnType<typeof scenario>;

const NOW = 1_800_000_000;
const ITEM = '0a'.repeat(16);

interface Harness {
  s: Scenario;
  store: Store & { hooks: { beforeComplete?: (w: unknown) => void } };
  session: SessionInternals & { snap: Snapshot | null; refresh(): Promise<void>; modeValue: 1 | 2 | 3; clockValue: Clock; noKey: boolean; deletedC: number[]; erased: ErasedFact[] };
}

/**
 * A SessionInternals over a memory store: stored rows become events through `trustStored`, and `candidate` / `refresh`
 * are `rebuild` over those rows (plus the extra event). The scenario's events are seeded as the device's store.
 */
async function harness(opts: { device?: DeviceName; key?: DeviceKey; bare?: boolean; mode?: 1 | 2 | 3; clock?: Clock; seed?: (s: Scenario) => void } = {}): Promise<Harness> {
  const s = scenario();
  if (!opts.bare) s.standardFamily();
  opts.seed?.(s);
  const deviceName = opts.device ?? 'mumPhone';
  const device = opts.key ?? s.fx.devices[deviceName];
  const store = memoryStore();
  const rows: EventRow[] = s.events.map((ev) => {
    const tags = readFactTags(ev)!;
    return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: tags.tierId, c: tags.counter, authored: ev.pubkey === device.pubkey, storedAt: 0 };
  });
  const own = rows.filter((r) => r.author === device.pubkey).map((r) => r.c ?? 0);
  await store.commit({ events: { put: rows }, meta: own.length > 0 ? { [META.counter]: String(Math.max(...own)) } : {} });

  const caches = { verify: new Set<string>(), open: new Map<string, OpenResult>() };
  const build = async (extra?: readonly VerifiedEvent[]): Promise<Snapshot | null> => {
    const stored = (await store.events()).map((r) => trustStored(parseWire(r.wire))!);
    return rebuild({ removals: [],
      events: extra ? [...stored, ...extra] : stored,
      seedRecords: s.fx.recordEvents,
      anchor: s.fx.people.mum.pubkey,
      familyId: s.fx.familyId,
      keys: async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex }),
      caches,
      erased: session.erased,
    });
  };
  const session: Harness['session'] = {
    store,
    device,
    get clock() {
      return session.clockValue;
    },
    rng: insecureSeededRng('save-test'),
    mode: () => session.modeValue,
    snapshot: () => session.snap,
    writeTier(vaultOwner: string, tierName: TierName) {
      if (session.noKey) return null;
      const vault = Object.values(s.fx.vaults).find((v) => v.owner === vaultOwner);
      const tierId = vault?.tiers[tierName];
      if (!vault || !tierId) return null;
      const epoch = epochId(1, vault.root);
      const key = s.fx.keyFor(tierId, epoch);
      return key ? { tierId, epochId: epoch, key } : null;
    },
    candidate: (extra) => build(extra),
    ownDeletedCounters: async () => session.deletedC,
    deletedC: [],
    erased: [],
    writable: true,
    snap: null,
    modeValue: opts.mode ?? 1,
    clockValue: opts.clock ?? fixedClock(NOW),
    noKey: false,
    async refresh() {
      session.snap = await build();
    },
  };
  await session.refresh();
  return { s, store: store as Harness['store'], session };
}

const entry = (h: Harness, text = 'hello', over: Partial<SaveRequest> = {}): SaveRequest => ({
  vaultOwner: h.s.fx.people.mum.pubkey,
  tierName: 'private',
  content: { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text } },
  ...over,
});

/** This device's own previous fact is at the 78-digit ceiling, the one thing that leaves no `l` for the next (spec 05 §3). */
const atCeiling = (h: Harness): void => { const snap = h.session.snap!; h.session.snap = { ...snap, ledger: { ...snap.ledger, sequenceTail: () => '9'.repeat(78) } }; };

const blob = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  return { sha256: toHex(sha256(bytes)), bytes };
};

/** Everything the store holds, for before/after comparison. */
async function dump(store: Store) {
  const all = await store.readAll();
  const meta: Record<string, string | null> = {};
  for (const k of Object.values(META)) meta[k] = await store.meta(k);
  const blobs = await Promise.all(all.blobHashes.map((hash) => store.blob(hash)));
  return { ...all, meta, blobs };
}

describe('save pipeline (spec 03 §2, 05 §3-5; M1c decision 3)', () => {
  it('preserves the standalone lazy save result and shared lightweight error discriminator', async () => {
    const h = await harness(), result = await lazySave(entry(h), h.session);
    expect(result.ok).toBe(true); if (!result.ok) return;
    expect(result.snapshot.model.acceptedFactIds.has(result.event.id)).toBe(true);
    expect((await h.store.events()).some(row => row.id === result.event.id)).toBe(true);
    expect(lightIsFactTooLarge).toBe(isFactTooLarge);
  });

  it('prepares the real ordinary candidate without writing, then commits added local metadata atomically with every save effect', async () => {
    const h = await harness({ mode: 2 }), before = await dump(h.store);
    const prepared = await prepareSaveMany([entry(h)], h.session);
    expect(prepared.ok).toBe(true); if (!prepared.ok) return;
    expect(await dump(h.store)).toEqual(before);
    expect(prepared.snapshot.model.acceptedFactIds.has(prepared.events[0]!.id)).toBe(true);
    const write = { ...prepared.write, meta: { ...prepared.write.meta, 'prepared-save-test': 'opaque sealed journal stand-in' } };
    h.store.hooks.beforeComplete = () => { throw Error('atomic abort'); };
    await expect(h.store.commit(write)).rejects.toThrow('atomic abort');
    expect(await dump(h.store)).toEqual(before); expect(await h.store.meta('prepared-save-test')).toBeNull();
    h.store.hooks.beforeComplete = undefined;
    await h.store.commit(write);
    expect(await h.store.meta('prepared-save-test')).toBe('opaque sealed journal stand-in');
    expect((await h.store.events()).some(row => row.id === prepared.events[0]!.id)).toBe(true);
    expect((await h.store.outbox()).some(row => row.ref === prepared.events[0]!.id)).toBe(true);
    expect(await h.store.meta(META.counter)).toBe(prepared.write.meta![META.counter]);
  });

  it('stores the event, counter and high-water mark, and returns the new snapshot', async () => {
    const h = await harness();
    const before = Number(await h.store.meta(META.counter));
    const r = await save(entry(h), h.session);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const row = (await h.store.events()).find((e) => e.id === r.event.id)!;
    expect(row).toMatchObject({ authored: true, kind: 4460, author: h.session.device.pubkey, c: before + 1 });
    expect(row.v).toBe(h.s.fx.vaults.mum.tiers.private);
    expect(await h.store.meta(META.counter)).toBe(String(before + 1));
    const l = r.snapshot.ledger.facts.get(r.event.id)!.l;
    expect(await h.store.meta(META.highWater)).toBe(l);
    expect(r.snapshot.ledger.status.get(r.event.id)).toEqual({ kind: 'accepted' });
    expect(r.snapshot.model.items.size).toBeGreaterThan(h.session.snap!.model.items.size);
    expect(r.event.created_at).toBe(NOW);
  });

  it('counters are strictly sequential across saves, and meta keeps pace', async () => {
    const h = await harness();
    const first = Number(await h.store.meta(META.counter));
    const counters: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await save(entry(h, `n${i}`, { content: { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: `n${i}` } } }), h.session);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      counters.push(readFactTags(r.event)!.counter);
      expect(await h.store.meta(META.counter)).toBe(String(first + i + 1));
      await h.session.refresh();
    }
    expect(counters).toEqual([first + 1, first + 2, first + 3, first + 4]);
  });

  it('l exceeds every l held, received facts and the stored high-water mark included', async () => {
    const h = await harness({
      seed: (s) => {
        s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'received' } });
      },
    });
    const held = [...h.session.snap!.ledger.facts.values()].map((f) => BigInt(f.l));
    const r = await save(entry(h), h.session);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const l = BigInt(r.snapshot.ledger.facts.get(r.event.id)!.l);
    expect(l).toBe(held.reduce((a, b) => (a > b ? a : b)) + 1n);
    // A stored high-water mark above everything folded wins too.
    await h.store.commit({ meta: { [META.highWater]: '500' } });
    await h.session.refresh();
    const r2 = await save(entry(h, 'again'), h.session);
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.snapshot.ledger.facts.get(r2.event.id)!.l).toBe('501');
  });

  it('l exceeds parked facts too, every opened fact whatever its status (spec 05 §3 "Choosing `l` when saving")', async () => {
    const stranger = newDeviceKey(insecureSeededRng('save-stranger'));
    const h = await harness({ seed: (s) => void s.fact(stranger, 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'parked' } }) });
    const snap = h.session.snap!;
    const parked = [...snap.ledger.status.entries()].find(([, st]) => st.kind === 'parked')!;
    expect(parked[1]).toEqual({ kind: 'parked', reason: 'unknown-device' });
    expect(BigInt(snap.ledger.openedHighWater)).toBeGreaterThan(BigInt(snap.highWater));
    const r = await save(entry(h), h.session);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.snapshot.ledger.facts.get(r.event.id)!.l).toBe((BigInt(snap.ledger.openedHighWater) + 1n).toString());
  });

  describe('two roots that are alike: the current epoch has the id of an older one (spec 04 §6 "Roots that are alike")', () => {
    it('what every reader needs to place what was written goes under the key they have; all else under the current root\'s own', async () => {
      const h = await harness(), { fx } = h.s, mum = fx.people.mum.pubkey, write = h.session.writeTier.bind(h.session), theirs = new Uint8Array(32).fill(7), at = write(mum, 'family')!;
      h.session.writeTier = (...args) => { const t = write(...args); if (t) t.key.set(theirs); return t; }; h.session.epochKey = fx.keyFor;
      const under = (event: VerifiedEvent): string[] => ([['older', at.key], ['current', theirs]] as const).filter(([, key]) => openFact(event, () => key.slice()).ok).map(([name]) => name);
      const target = fx.devices.dadPhone.pubkey, event = JSON.parse(wireJson(fx.signAs('mum', { kind: 4469, created_at: NOW, tags: [['p', target], ['cut', '0'], ['app', 'fathom']], content: '' }))) as unknown, removal = { type: 'device', item: deviceItemId(target), op: 'edit', set: { removal: { by: 'identity', cut: '0', event } } } as const;
      const batch = { type: 'batch', item: ITEM, op: 'create', set: { batch: event } } as const, me = h.session.device.pubkey, mine = { type: 'device', item: deviceItemId(me), op: 'create', set: { device: me, label: 'Phone', platform: 'web' } } as const;
      const r = await sealMany([entry(h, 'words', { tierName: 'family' }), ...[removal, batch].map((content) => ({ vaultOwner: mum, tierName: 'family' as const, content })), { vaultOwner: mum, tierName: 'family', epochId: at.epochId, content: mine }], h.session);
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.sealed.map((x) => under(x.event))).toEqual([['current'], ['older'], ['older'], ['older']]);
      // Without a key for the older one it goes where all else goes.
      h.session.epochKey = () => null; const alone = await sealMany([{ vaultOwner: mum, tierName: 'family', content: batch }], h.session); expect(alone.ok && under(alone.sealed[0]!.event)).toEqual(['current']);
    });
  });

  describe('what an `l` that nothing accepted bears out does to a save (spec 05 §3 "Choosing `l` when saving")', () => {
    const TOP = '9'.repeat(78), stranger = newDeviceKey(insecureSeededRng('save-far-stranger'));
    const text = (n: string) => ({ type: 'entry' as const, item: n.repeat(16), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: 'far' } });
    const highest = (snap: Snapshot): bigint => [...snap.ledger.facts.values()].reduce((a, f) => (BigInt(f.l) > a ? BigInt(f.l) : a), 0n);
    const next = async (h: Harness, was: bigint): Promise<void> => {
      for (let i = 1n; i <= 2n; i++) {
        const r = await save(entry(h, `after ${i}`, { content: { ...entry(h).content, item: `c${i}`.repeat(16) } }), h.session);
        expect(r.ok, JSON.stringify(r)).toBe(true); if (!r.ok) return;
        expect(r.snapshot.ledger.facts.get(r.event.id)!.l).toBe((was + i).toString()); expect(await h.store.meta(META.highWater)).toBe((was + i).toString());
        await h.session.refresh();
      }
    };

    it.each([['parked', () => stranger, { kind: 'parked', reason: 'unknown-device' }], ['refused', (s: Scenario) => s.fx.devices.dadPhone, { kind: 'refused', reason: 'sequence:jump-too-large' }]] as const)('a %s fact with the highest `l` there can be stops no save, and moves none on', async (_how, by, status) => {
      const h = await harness({ seed: (s) => void s.fact(by(s), 'mum', 'family', text('0b'), TOP) }), snap = h.session.snap!;
      expect(snap.ledger.status.get(h.s.events.at(-1)!.id)).toEqual(status);
      await next(h, highest(snap));
    });

    it('a stored mark that high goes down again to what is accepted', async () => {
      const h = await harness(), was = highest(h.session.snap!);
      await h.store.commit({ meta: { [META.highWater]: TOP } });
      await next(h, was);
    });

    it('a parked fact and the stored mark count up to 2^32 above the highest accepted one, and not from there on', async () => {
      const plain = await harness(), was = highest(plain.session.snap!);
      const within = await harness({ seed: (s) => void s.fact(stranger, 'mum', 'family', text('0b'), (was + MAX_JUMP - 100n).toString()) });
      await next(within, was + MAX_JUMP - 100n);
      const past = await harness({ seed: (s) => void s.fact(stranger, 'mum', 'family', text('0b'), (was + 2n * MAX_JUMP).toString()) });
      await next(past, was);
      const mark = await harness(); await mark.store.commit({ meta: { [META.highWater]: (was + MAX_JUMP - 100n).toString() } });
      await next(mark, was + MAX_JUMP - 100n);
      const markPast = await harness(); await markPast.store.commit({ meta: { [META.highWater]: (was + 2n * MAX_JUMP).toString() } });
      await next(markPast, was);
    });

    it('one refused for its own `l` counts for nothing, however near it is', async () => {
      const h = await harness({ seed: (s) => { const l = BigInt(s.fact('dadPhone', 'dad', 'family', text('0c')).id ? s.events.length : 0); s.fact('mumPhone', 'mum', 'family', text('0d'), (l + 1000n).toString()); s.fact('dadPhone', 'dad', 'family', text('0b'), (l + MAX_JUMP + 500n).toString()); } });
      const snap = h.session.snap!, was = highest(snap), last = h.s.events.at(-1)!;
      expect(snap.ledger.status.get(last.id)).toEqual({ kind: 'refused', reason: 'sequence:jump-too-large' });
      const l = BigInt(snap.ledger.openedContent.get(last.id)!.l); expect(l > was && l <= was + MAX_JUMP).toBe(true);
      await next(h, was);
    });

    it('its own erased fact is still followed where nothing accepted is as high', async () => {
      const h = await harness(), snap = h.session.snap!, was = highest(snap), me = h.session.device.pubkey, counter = Number(await h.store.meta(META.counter)) + 1, l = (was + MAX_JUMP).toString();
      h.session.erased = [{ id: 'fe'.repeat(32), author: me, c: counter, l }]; h.session.deletedC = [counter]; await h.session.refresh();
      expect(h.session.snap!.ledger.sequenceTail(me)).toBe(l);
      const r = await save(entry(h), h.session); expect(r.ok, JSON.stringify(r)).toBe(true);
      if (r.ok) expect(BigInt(r.snapshot.ledger.facts.get(r.event.id)!.l)).toBe(was + MAX_JUMP + 1n);
    });
  });

  it('a save that only carries an identity removal is valid without the create, exactly when the ledger counts it (spec 05 §3)', async () => {
    const h = await harness();
    const target = newDeviceKey(insecureSeededRng('save-removed')).pubkey;
    const removal = (signer: 'mum' | 'dad', extra: Record<string, unknown> = {}): SaveRequest => {
      const event = h.s.fx.signAs(signer, { kind: 4469, created_at: NOW, tags: [['p', target], ['cut', '0'], ['app', 'fathom']], content: '' });
      return { vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'family', content: { type: 'device', item: deviceItemId(target), op: 'edit', set: { removal: { by: 'identity', cut: '0', event }, ...extra } } };
    };
    // Signed by someone not entitled to act for mum: the ledger doesn't count it, so the edit is held as before.
    expect(await save(removal('dad'), h.session)).toEqual({ ok: false, reason: 'refused', detail: 'held:no-create' });
    // Anything besides the removal is more than carrying it.
    expect(await save(removal('mum', { label: 'x' }), h.session)).toEqual({ ok: false, reason: 'refused', detail: 'held:no-create' });
    const r = await save(removal('mum'), h.session);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.snapshot.ledger.identityCuts(target, h.s.fx.people.mum.pubkey)).toEqual(['0']);
  });

  it('a guardian-only fact from a child device is refused and nothing is stored', async () => {
    const h = await harness({ device: 'samPhone' });
    const before = await dump(h.store);
    const req: SaveRequest = {
      vaultOwner: h.s.fx.people.sam.pubkey,
      tierName: 'own',
      content: { type: 'child.policy', item: ITEM, op: 'create', set: { rule: 'x' } },
    };
    const r = await save(req, h.session);
    expect(r).toEqual({ ok: false, reason: 'refused', detail: 'fold:not-authorised:create' });
    expect(await dump(h.store)).toEqual(before);
    // The counter was not taken: a permitted save by the same device gets counter 1.
    const ok = await save({ ...req, content: { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mine' } } }, h.session);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(readFactTags(ok.event)!.counter).toBe(1);
  });

  it('a fact the fold would hold or ignore is refused too: an edit with no create, any write to a tombstoned item', async () => {
    const h = await harness();
    const before = await dump(h.store);
    const edit: SaveRequest = entry(h, 'x', { content: { type: 'entry', item: ITEM, op: 'edit', set: { text: 'x' } } });
    expect(await save(edit, h.session)).toEqual({ ok: false, reason: 'refused', detail: 'held:no-create' });
    expect(await dump(h.store)).toEqual(before);

    expect((await save(entry(h), h.session)).ok).toBe(true);
    await h.session.refresh();
    expect((await save(entry(h, 'gone', { content: { type: 'entry', item: ITEM, op: 'tombstone' } }), h.session)).ok).toBe(true);
    await h.session.refresh();
    expect(await save(edit, h.session)).toEqual({ ok: false, reason: 'refused', detail: 'deleted' });
  });

  it('mode 1 writes no outbox rows; mode 2 writes them, blobs first', async () => {
    const withBlobs = (h: Harness) => entry(h, 'photo', { blobs: [blob('one'), blob('two')] });
    const one = await harness({ mode: 1 });
    const r1 = await save(withBlobs(one), one.session);
    expect(r1.ok).toBe(true);
    expect(await one.store.outbox()).toEqual([]);
    expect((await one.store.blobHashes()).length).toBe(2);

    const two = await harness({ mode: 2 });
    const r2 = await save(withBlobs(two), two.session);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    const rows = await two.store.outbox();
    expect(rows.length).toBe(3);
    const ev = rows.find((r) => r.type === 'event')!;
    expect(ev).toMatchObject({ id: `event:${r2.event.id}`, ref: r2.event.id, relays: {} });
    const blobsOut = rows.filter((r) => r.type === 'blob');
    expect(blobsOut.map((b) => b.ref).sort()).toEqual([blob('one').sha256, blob('two').sha256].sort());
    // Rows carry real times, and the event row lists the blobs it needs (spec 05 §5).
    for (const row of rows) expect(row.createdAt).toBe(NOW);
    expect(ev.needs).toEqual([blob('one').sha256, blob('two').sha256].sort());
    for (const b of blobsOut) expect(b.needs).toBeUndefined();
    // Mode 3 behaves like mode 2.
    const three = await harness({ mode: 3 });
    expect((await save(entry(three), three.session)).ok).toBe(true);
    expect((await three.store.outbox()).length).toBe(1);
  });

  it('the stored wire text is wireJson(event), and an outbox resend reads exactly that text', async () => {
    const h = await harness({ mode: 2 });
    const r = await save(entry(h), h.session);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [out] = await h.store.outbox();
    const stored = (await h.store.events()).find((e) => e.id === out!.ref)!;
    expect(stored.wire).toBe(wireJson(r.event));
    expect(Object.keys(JSON.parse(stored.wire) as object)).toEqual(['id', 'pubkey', 'created_at', 'kind', 'tags', 'content', 'sig']);
    expect(trustStored(parseWire(stored.wire))!.id).toBe(r.event.id);
  });

  it('dates no more than 16 facts of one save in one second, the last ones with its own time', async () => {
    const h = await harness(), made = await saveMany(Array.from({ length: 40 }, (_, n) => ({ ...entry(h), content: { ...entry(h).content, item: (n + 1).toString(16).padStart(32, '0') } })), h.session);
    if (!made.ok) throw Error(JSON.stringify(made));
    expect(made.events.map((e) => NOW - e.created_at)).toEqual([...Array<number>(8).fill(2), ...Array<number>(16).fill(1), ...Array<number>(16).fill(0)]);
    expect(made.events.map((e) => readFactTags(e)!.counter)).toEqual(made.events.map((_, n) => readFactTags(made.events[0]!)!.counter + n));
  });
  it('clamps created_at to the latest relay time plus 5 minutes when a clock runs years ahead, and still saves', async () => {
    const h = await harness({ clock: fixedClock(NOW + 3 * 365 * 86_400) });
    await h.store.commit({ meta: { [META.latestRelaySec]: String(NOW) } });
    const r = await save(entry(h), h.session);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.event.created_at).toBe(NOW + 300);
    // With no relay time seen there is no clamp.
    const free = await harness({ clock: fixedClock(NOW + 3 * 365 * 86_400) });
    const f = await save(entry(free), free.session);
    expect(f.ok).toBe(true);
    if (f.ok) expect(f.event.created_at).toBe(NOW + 3 * 365 * 86_400);
  });

  it("clamps a tick's `at` to created_at when sealing, so a moved tick from a faster clock still saves (spec 06 §3)", async () => {
    const TODO = '0b'.repeat(16);
    const mum = (h: Harness) => h.s.fx.people.mum.pubkey;
    const h = await harness({
      clock: fixedClock(NOW),
      seed: (s) => void s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: TODO, op: 'create', set: { title: 'Glue', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' } } }),
    });
    const req = (at: number): SaveRequest => ({ vaultOwner: mum(h), tierName: 'private', content: { type: 'todo', item: TODO, op: 'tick', at } });
    const late = await save(req(NOW + 5_000), h.session);
    expect(late.ok, JSON.stringify(late)).toBe(true);
    if (late.ok) expect(late.snapshot.ledger.facts.get(late.event.id)!.content.at).toBe(late.event.created_at);
    // An `at` that is already in the past is left alone.
    const past = await save(req(NOW - 5_000), h.session);
    expect(past.ok).toBe(true);
    if (past.ok) expect(past.snapshot.ledger.facts.get(past.event.id)!.content.at).toBe(NOW - 5_000);
    // Zero is still refused (spec 06 §3: positive); the clamp never turns a bad value into a good one.
    expect(await save(req(0), h.session)).toMatchObject({ ok: false, reason: 'refused' });
  });

  it('an injected failure at commit leaves events, meta, blobs and outbox unchanged, and the next save reuses the counter', async () => {
    const h = await harness({ mode: 2 });
    const before = await dump(h.store);
    let attempted: string | null | undefined;
    h.store.hooks.beforeComplete = (w) => {
      attempted = (w as { meta?: Record<string, string | null> }).meta?.[META.counter];
      throw new Error('injected');
    };
    await expect(save(entry(h, 'photo', { blobs: [blob('pic')] }), h.session)).rejects.toThrow('injected');
    expect(attempted).toBe(String(Number(before.meta[META.counter]) + 1));
    expect(await dump(h.store)).toEqual(before);

    h.store.hooks.beforeComplete = undefined;
    await h.session.refresh();
    const r = await save(entry(h, 'photo', { blobs: [blob('pic')] }), h.session);
    expect(r.ok).toBe(true);
    if (r.ok) expect(String(readFactTags(r.event)!.counter)).toBe(attempted);
    expect((await h.store.outbox()).length).toBe(2);
  });

  it('refuses before touching the store: not-writer, no-family, no-key, lamport-ceiling', async () => {
    const h = await harness();
    const before = await dump(h.store);

    h.session.writable = false;
    expect(await save(entry(h), h.session)).toEqual({ ok: false, reason: 'not-writer' });
    h.session.writable = true;

    const snap = h.session.snap;
    h.session.snap = null;
    expect(await save(entry(h), h.session)).toEqual({ ok: false, reason: 'no-family' });
    h.session.snap = snap;

    h.session.noKey = true;
    expect(await save(entry(h), h.session)).toEqual({ ok: false, reason: 'no-key', waits: { name: 'Mum', own: true, newPhone: null } });
    h.session.noKey = false;

    atCeiling(h);
    expect(await save(entry(h), h.session)).toEqual({ ok: false, reason: 'lamport-ceiling' });
    expect(await saveMany([entry(h)], h.session)).toEqual({ ok: false, reason: 'lamport-ceiling' });
    expect(await dump(h.store)).toEqual(before);
  });

  it('zeroes every write-key copy it was given, after a save and after a refused one (spec 15 §3-§4)', async () => {
    const h = await harness();
    const given: Uint8Array[] = [];
    const real = h.session.writeTier.bind(h.session);
    h.session.writeTier = (owner, tier) => {
      const t = real(owner, tier);
      if (t) given.push(t.key);
      return t;
    };
    expect((await save(entry(h), h.session)).ok).toBe(true);
    expect(given.length).toBeGreaterThan(0);
    expect(given.every((k) => k.every((b) => b === 0))).toBe(true);
    // A seal that is refused (the Lamport ceiling) lets go of its copy too.
    given.length = 0;
    atCeiling(h);
    expect(await save(entry(h), h.session)).toEqual({ ok: false, reason: 'lamport-ceiling' });
    expect(given.length).toBeGreaterThan(0);
    expect(given.every((k) => k.every((b) => b === 0))).toBe(true);
  });

  it.each(['save', 'seal-only', 'lamport', 'too-large', 'sealer-throws', 'key-lost', 'batch-no-key'] as const)('routes explicit tier ids and zeroes copies on %s', async (path) => {
    const h = await harness();
    const tierId = h.s.fx.vaults.mum.tiers.private!;
    const given: Uint8Array[] = [];
    const selectedIds: (string | undefined)[] = [];
    const real = h.session.writeTier.bind(h.session);
    h.session.writeTier = (owner, name, selectedId) => {
      selectedIds.push(selectedId);
      if (selectedId !== tierId || (path === 'key-lost' && selectedIds.length > 1)) return null;
      const tier = real(owner, name);
      if (tier) given.push(tier.key);
      return tier;
    };
    if (path === 'lamport') atCeiling(h);
    if (path === 'sealer-throws') h.session.rng = { bytes: () => { throw new Error('rng unavailable'); } };
    const req = entry(h, path === 'too-large' ? '字'.repeat(100_000) : 'explicit', { tierId });
    const before = await dump(h.store);
    const result = path === 'seal-only' ? await sealMany([req], h.session)
      : path === 'batch-no-key' ? await saveMany([req, { ...req, tierId: 'ff'.repeat(16) }], h.session)
      : await save(req, h.session);
    expect(result.ok).toBe(path === 'save' || path === 'seal-only');
    if (!result.ok) expect(result.reason).toBe(path === 'lamport' ? 'lamport-ceiling' : path === 'too-large' ? 'fact-too-large' : path === 'sealer-throws' ? 'refused' : 'no-key');
    expect(selectedIds[0]).toBe(tierId);
    if (path !== 'seal-only' && path !== 'batch-no-key') expect(selectedIds).toEqual([tierId, tierId]);
    expect(given.length).toBeGreaterThan(0);
    expect(given.every((key) => key.every((byte) => byte === 0))).toBe(true);
    if (path !== 'save') expect(await dump(h.store)).toEqual(before);
  });

  it('a blob whose bytes do not match its sha256 is refused and nothing is stored', async () => {
    const h = await harness({ mode: 2 });
    const before = await dump(h.store);
    const good = blob('good');
    const bad = { sha256: blob('other').sha256, bytes: good.bytes };
    const r = await save(entry(h, 'x', { blobs: [good, bad] }), h.session);
    expect(r).toMatchObject({ ok: false, reason: 'blob-hash' });
    expect(await dump(h.store)).toEqual(before);
    // An uppercase or malformed hash is no match either.
    const upper = { sha256: good.sha256.toUpperCase(), bytes: good.bytes };
    expect(await save(entry(h, 'x', { blobs: [upper] }), h.session)).toMatchObject({ ok: false, reason: 'blob-hash' });
  });

  it('a blob already held, or repeated in the request, is stored and queued once', async () => {
    const h = await harness({ mode: 2 });
    const pic = blob('pic');
    const first = await save(entry(h, 'a', { blobs: [pic, pic] }), h.session);
    expect(first.ok).toBe(true);
    expect((await h.store.outbox()).filter((o) => o.type === 'blob').length).toBe(1);
    // The held blob's outbox state is not reset by a second fact that refers to it.
    await h.store.commit({ outbox: { put: [{ id: `blob:${pic.sha256}`, type: 'blob', ref: pic.sha256, relays: { 'wss://r': { state: 'ok', attempts: 1, nextAt: null } }, createdAt: 1 }] } });
    await h.session.refresh();
    const second = await save(entry(h, 'b', { content: { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'b' } }, blobs: [pic] }), h.session);
    expect(second.ok).toBe(true);
    const blobRow = (await h.store.outbox()).find((o) => o.id === `blob:${pic.sha256}`)!;
    expect(blobRow.relays['wss://r']?.state).toBe('ok');
  });

  it('queues held media for a reissued shared entry when no blob outbox row exists', async () => {
    const h = await harness();
    const pic = blob('held ciphertext');
    const content = { type: 'entry' as const, item: ITEM, op: 'create' as const, set: {
      date: '2026-01-01', mode: 'write', text: 'a photo',
      media: [{ media_id: 'ab'.repeat(16), type: 'photo', mime: 'image/jpeg', sha256: pic.sha256, key: 'cd'.repeat(32), size: pic.bytes.length }],
    } };
    const first = await save(entry(h, 'photo', { content, blobs: [pic] }), h.session);
    expect(first.ok).toBe(true); if (!first.ok) return;
    await h.session.refresh();
    expect(await h.store.outbox()).toEqual([]);
    await h.store.commit({ blobs: { put: [{ ...pic, servers: { 'https://media.example': 'ok' } }] } });
    h.session.modeValue = 2;
    const result = await saveMany([
      entry(h, 'photo', { tierName: 'family', content }),
      entry(h, '', { tierName: 'family', content: { type: 'purge', item: 'bc'.repeat(16), op: 'create', set: { item: ITEM, ids: [first.event.id] } } }),
    ], h.session);
    expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
    const outbox = await h.store.outbox();
    expect(outbox.find(row => row.type === 'blob')).toMatchObject({
      ref: pic.sha256, relays: { 'https://media.example': { state: 'ok', attempts: 0, nextAt: null } },
    });
    expect(outbox.find(row => row.ref === result.events[0]!.id)?.needs).toEqual([pic.sha256]);
    expect((await h.store.blob(pic.sha256))?.bytes).toEqual(pic.bytes);
  });

  it.each(['unexpected hash', 'barred hash', 'bad receipt'])('refuses invalid reused media metadata (%s) without saving', async (problem) => {
    const h = await harness({ mode: 2 }), pic = blob('already held');
    await h.store.commit({ blobs: { put: [{ ...pic, servers: {} }] } });
    if (problem === 'barred hash') h.store.deletedBlobHashes = async () => new Set([pic.sha256]);
    h.store.blobMetadata = async () => [{
      sha256: problem === 'unexpected hash' ? blob('unexpected').sha256 : pic.sha256,
      size: pic.bytes.length,
      servers: { 'https://media.example': (problem === 'bad receipt' ? 'invalid' : 'ok') as 'ok' },
    }];
    const before = await dump(h.store);

    await expect(save(entry(h, 'photo', { blobs: [pic] }), h.session)).rejects.toThrow('invalid blob metadata');
    expect(await dump(h.store)).toEqual(before);
  });

  describe('Lamport clamp (spec 05 §3)', () => {
    /** A bound device (Dad's phone) posting `count` facts, each exactly 2^32 above the last. */
    function jumpers(s: Scenario, count: number): void {
      const dad = s.fx.devices.dadPhone;
      const own = s.events.filter((e) => e.pubkey === dad.pubkey);
      let c = Math.max(...own.map((e) => readFactTags(e)!.counter));
      let l = own.map((e) => BigInt(openL(s, e))).reduce((a, b) => (a > b ? a : b));
      for (let i = 0; i < count; i++) {
        c += 1;
        l += MAX_JUMP;
        s.events.push(s.fx.sealWith(dad, 'dad', 'family', { type: 'entry', item: (0x10 + i).toString(16).repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'far' }, l: l.toString() }, c));
      }
    }
    const openL = (s: Scenario, e: VerifiedEvent): string => {
      const r = openFact(e, s.fx.keyFor);
      if (!r.ok) throw new Error('test: cannot open fact');
      return r.fact.content.l;
    };

    it('an honest device keeps saving, each l within 2^32 of its previous, when a bound device races ahead', async () => {
      const h = await harness({ seed: (s) => jumpers(s, 3) });
      const far = BigInt(h.session.snap!.highWater);
      expect(far).toBeGreaterThan(3n * MAX_JUMP);
      let prev = BigInt(Math.max(...[...h.session.snap!.ledger.facts.values()].filter((f) => f.author === h.session.device.pubkey).map((f) => Number(f.l))));
      for (let i = 0; i < 3; i++) {
        const r = await save(entry(h, `n${i}`, { content: { type: 'entry', item: ITEM, op: i === 0 ? 'create' : 'edit', set: i === 0 ? { date: '2026-01-01', mode: 'write', text: `n${i}` } : { text: `n${i}` } } }), h.session);
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        const l = BigInt(r.snapshot.ledger.facts.get(r.event.id)!.l);
        expect(l).toBeGreaterThan(prev);
        expect(l).toBeLessThanOrEqual(prev + MAX_JUMP);
        prev = l;
        await h.session.refresh();
      }
      // The stored high-water mark never goes down: it still holds the far value.
      expect(BigInt((await h.store.meta(META.highWater))!)).toBeGreaterThanOrEqual(far);
    });

    it('a first fact is capped against the device binding', async () => {
      const h = await harness({ device: 'samPhone', seed: (s) => jumpers(s, 2) });
      const binding = BigInt(h.session.snap!.ledger.devices.get(h.session.device.pubkey)!.bindingL);
      expect(BigInt(h.session.snap!.highWater)).toBeGreaterThan(binding + MAX_JUMP);
      const r = await save({ vaultOwner: h.s.fx.people.sam.pubkey, tierName: 'own', content: { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'first' } } }, h.session);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (r.ok) expect(BigInt(r.snapshot.ledger.facts.get(r.event.id)!.l)).toBe(binding + MAX_JUMP);
    });

    it('after its own capped fact is erased, the next save still follows it (spec 05 §7: erased facts stay predecessors)', async () => {
      const h = await harness({ seed: (s) => jumpers(s, 3) });
      const r1 = await save(entry(h, 'capped'), h.session);
      expect(r1.ok, JSON.stringify(r1)).toBe(true);
      if (!r1.ok) return;
      const x = r1.snapshot.ledger.facts.get(r1.event.id)!.l;
      // The item is deleted elsewhere and erased here: the row goes, its barrier row keeps c and l.
      await h.store.commit({ events: { del: [r1.event.id] } });
      h.session.erased = [{ id: r1.event.id, author: h.session.device.pubkey, c: readFactTags(r1.event)!.counter, l: x }];
      h.session.deletedC = [readFactTags(r1.event)!.counter];
      await h.session.refresh();
      const r2 = await save(entry(h, 'next', { content: { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'next' } } }), h.session);
      expect(r2.ok, JSON.stringify(r2)).toBe(true);
      if (!r2.ok) return;
      const l2 = BigInt(r2.snapshot.ledger.facts.get(r2.event.id)!.l);
      expect(l2).toBeGreaterThan(BigInt(x));
      expect(l2).toBeLessThanOrEqual(BigInt(x) + MAX_JUMP);
    });
  });

  describe('counter (spec 03 §2, 05 §3)', () => {
    const ownMax = async (h: Harness) => Math.max(...(await h.store.events()).filter((r) => r.author === h.session.device.pubkey).map((r) => r.c ?? 0));

    it('continues from the own rows in events when meta is cleared', async () => {
      const h = await harness();
      const top = await ownMax(h);
      await h.store.commit({ meta: { [META.counter]: null } });
      const r = await save(entry(h), h.session);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (r.ok) expect(readFactTags(r.event)!.counter).toBe(top + 1);
    });

    it('also counts own parked rows and own deleted facts', async () => {
      const h = await harness();
      const top = await ownMax(h);
      const mine = (await h.store.events()).find((r) => r.author === h.session.device.pubkey && r.c === top)!;
      // The newest own fact now sits in `parked`, and meta is cleared.
      await h.store.commit({ events: { del: [mine.id] }, parked: { put: [{ id: mine.id, wire: mine.wire, author: mine.author, reason: 'parked:no-key', since: 0, nextRetry: null }] }, meta: { [META.counter]: null } });
      await h.session.refresh();
      const a = await save(entry(h), h.session);
      expect(a.ok, JSON.stringify(a)).toBe(true);
      if (a.ok) expect(readFactTags(a.event)!.counter).toBe(top + 1);
      // A deleted own fact with a higher counter still holds its slot.
      h.session.deletedC = [top + 40];
      await h.store.commit({ meta: { [META.counter]: null } });
      await h.session.refresh();
      const b = await save(entry(h, 'later', { content: { type: 'entry', item: '0d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } } }), h.session);
      expect(b.ok, JSON.stringify(b)).toBe(true);
      if (b.ok) expect(readFactTags(b.event)!.counter).toBe(top + 41);
    });
  });

  it('refuses a save after which an own accepted fact would no longer be accepted, and writes nothing', async () => {
    const h = await harness();
    expect((await save(entry(h), h.session)).ok).toBe(true);
    await h.session.refresh();
    const own = [...h.session.snap!.ledger.facts.values()].filter((f) => f.author === h.session.device.pubkey);
    const victim = own[own.length - 1]!;
    const before = await dump(h.store);
    const real = h.session.candidate;
    // A candidate in which the victim fact is no longer accepted by the ledger.
    h.session.candidate = async (extra) => {
      const snap = (await real(extra))!;
      const status = new Map(snap.ledger.status);
      status.set(victim.id, { kind: 'beyond-cut' });
      return { ...snap, ledger: { ...snap.ledger, status } };
    };
    const r = await save(entry(h, 'x', { content: { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } } }), h.session);
    expect(r).toEqual({ ok: false, reason: 'refused', detail: `would-unaccept-own:${victim.id}` });
    expect(await dump(h.store)).toEqual(before);
    // Without the doctored candidate the same save goes through.
    h.session.candidate = real;
    expect((await save(entry(h, 'x', { content: { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } } }), h.session)).ok).toBe(true);
  });

  it('refuses a save that would refuse an own deleted fact the device still holds (spec 05 §3, §7: only an erased fact takes no status)', async () => {
    const h = await harness();
    const created = await save(entry(h), h.session);
    expect(created.ok).toBe(true);
    await h.session.refresh();
    // Deleted but not erased: the tombstone is unconfirmed, so the create stays stored and accepted.
    expect((await save(entry(h, '', { content: { type: 'entry', item: ITEM, op: 'tombstone' } }), h.session)).ok).toBe(true);
    await h.session.refresh();
    if (!created.ok) return;
    const victim = created.event.id;
    expect(h.session.snap!.model.deleted.has(victim)).toBe(true);
    expect(h.session.snap!.ledger.facts.has(victim)).toBe(true);
    const before = await dump(h.store);
    const real = h.session.candidate;
    // A candidate in which that stored fact is refused (so it is out of `ledger.facts` but still has a status).
    h.session.candidate = async (extra) => {
      const snap = (await real(extra))!;
      const facts = new Map(snap.ledger.facts); facts.delete(victim);
      const status = new Map(snap.ledger.status); status.set(victim, { kind: 'refused', reason: 'duplicate-counter' });
      return { ...snap, ledger: { ...snap.ledger, facts, status } };
    };
    const r = await save(entry(h, 'x', { content: { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } } }), h.session);
    expect(r).toEqual({ ok: false, reason: 'refused', detail: `would-unaccept-own:${victim}` });
    expect(await dump(h.store)).toEqual(before);
    // Erased (no status at all in the candidate), the same fact does not hold the save back.
    h.session.candidate = async (extra) => {
      const snap = (await real(extra))!;
      const facts = new Map(snap.ledger.facts); facts.delete(victim);
      const status = new Map(snap.ledger.status); status.delete(victim);
      return { ...snap, ledger: { ...snap.ledger, facts, status } };
    };
    expect((await save(entry(h, 'x', { content: { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } } }), h.session)).ok).toBe(true);
  });

  describe('a deletion after a move this device made (spec 05 §3, §7)', () => {
    const OTHER = '0b'.repeat(16), PURGE = '0c'.repeat(16);
    const at = (h: Harness, item: string, tierName: TierName, content: Partial<SaveRequest['content']>): SaveRequest => ({ vaultOwner: h.s.fx.people.mum.pubkey, tierName, content: { type: 'entry', item, op: 'create', ...content } as SaveRequest['content'] });
    const set = { date: '2026-01-01', mode: 'write', text: 'hello' };
    /** Two entries, both moved from the private tier to the family's by this device: each old create is dropped by a purge of its own. */
    async function moved() {
      const h = await harness();
      const run = async (reqs: SaveRequest[]): Promise<VerifiedEvent[]> => { const r = await saveMany(reqs, h.session); if (!r.ok) throw Error(JSON.stringify(r)); await h.session.refresh(); return r.events; };
      const [first, second] = await run([at(h, ITEM, 'private', { set }), at(h, OTHER, 'private', { set })]);
      const moves = await run([at(h, ITEM, 'family', { set }), at(h, PURGE, 'family', { type: 'purge', set: { item: ITEM, ids: [first!.id] } }), at(h, OTHER, 'family', { set }), at(h, '0d'.repeat(16), 'family', { type: 'purge', set: { item: OTHER, ids: [second!.id] } })]);
      const purge = moves[1]!.id, otherPurge = moves[3]!.id;
      for (const id of [purge, otherPurge]) expect(h.session.snap!.model.status.get(id)?.kind).toBe('accepted');
      return { h, first: first!.id, purge, otherPurge };
    }
    const tombstone = (h: Harness, item: string) => at(h, item, 'family', { op: 'tombstone' });
    /** The candidate as it is, with one purge refused for `reason`, and with `back` no longer dropped. */
    const doctor = (h: Harness, purge: string, reason: string, back?: string): void => {
      const real = h.session.candidate;
      h.session.candidate = async (extra) => {
        const snap = (await real(extra))!, status = new Map(snap.model.status), deleted = new Set(snap.model.deleted);
        status.set(purge, { kind: 'refused', reason }); if (back) deleted.delete(back);
        return { ...snap, model: { ...snap.model, status, deleted } };
      };
    };

    it('is saved, though it leaves that move\'s purge refused, and leaves the other item\'s purge accepted', async () => {
      const { h, first, purge, otherPurge } = await moved();
      expect(await save(tombstone(h, ITEM), h.session)).toMatchObject({ ok: true });
      await h.session.refresh();
      expect(h.session.snap!.model.status.get(purge)).toEqual({ kind: 'refused', reason: 'purge-target-tombstoned' });
      expect(h.session.snap!.model.status.get(otherPurge)?.kind).toBe('accepted');
      expect(h.session.snap!.model.deleted.has(first)).toBe(true);
    });

    it.each([
      ['a save that deletes nothing', (h: Harness) => at(h, '0e'.repeat(16), 'private', { set })],
      ['a deletion of another item', (h: Harness) => tombstone(h, OTHER)],
    ])('%s that would leave the purge refused as for a deleted item is still refused, and writes nothing', async (_name, req) => {
      const { h, purge } = await moved(), before = await dump(h.store);
      doctor(h, purge, 'purge-target-tombstoned');
      expect(await save(req(h), h.session)).toEqual({ ok: false, reason: 'refused', detail: `would-unaccept-own:${purge}` });
      expect(await dump(h.store)).toEqual(before);
    });

    it('the deletion itself is still refused if a fact the move dropped would come back, or the purge is refused for any other reason', async () => {
      for (const [reason, back] of [['purge-target-tombstoned', true], ['purge-not-allowed', false], ['purge-no-target', false]] as const) {
        const { h, first, purge } = await moved(), before = await dump(h.store);
        doctor(h, purge, reason, back ? first : undefined);
        expect(await save(tombstone(h, ITEM), h.session), reason).toEqual({ ok: false, reason: 'refused', detail: `would-unaccept-own:${purge}` });
        expect(await dump(h.store)).toEqual(before);
      }
    });

    it('someone who may not delete the item is refused as before, whatever moved it', async () => {
      const { h } = await moved(), dad = h.s.fx.people.dad.pubkey, before = await dump(h.store);
      const r = await save({ ...tombstone(h, ITEM), vaultOwner: dad }, h.session);
      expect(r).toMatchObject({ ok: false, reason: 'refused' }); if (!r.ok && r.reason === 'refused') expect(r.detail).not.toMatch(/would-unaccept-own/);
      expect(await dump(h.store)).toEqual(before);
    });
  });

  describe('saveMany', () => {
    it('saves a create and its edit together: consecutive counters, increasing l, one commit', async () => {
      const h = await harness({ mode: 2 });
      const top = Number(await h.store.meta(META.counter));
      let commits = 0;
      h.store.hooks.beforeComplete = () => void commits++;
      const create = entry(h, 'v1', { blobs: [blob('pic')] });
      const edit = entry(h, 'v2', { content: { type: 'entry', item: ITEM, op: 'edit', set: { text: 'v2' } } });
      const r = await saveMany([create, edit], h.session);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect(commits).toBe(1);
      expect(r.events.map((e) => readFactTags(e)!.counter)).toEqual([top + 1, top + 2]);
      const ls = r.events.map((e) => BigInt(r.snapshot.ledger.facts.get(e.id)!.l));
      expect(ls[1]!).toBe(ls[0]! + 1n);
      expect(await h.store.meta(META.counter)).toBe(String(top + 2));
      expect(await h.store.meta(META.highWater)).toBe(String(ls[1]));
      const stored = new Set((await h.store.events()).map((e) => e.id));
      for (const e of r.events) expect(stored.has(e.id)).toBe(true);
      expect(r.snapshot.model.items.size).toBeGreaterThan(h.session.snap!.model.items.size);
      // Outbox: the blob, then one row per event, the first naming the blob it needs.
      const out = await h.store.outbox();
      expect(out.length).toBe(3);
      expect(out.find((o) => o.id === `event:${r.events[0]!.id}`)!.needs).toEqual([blob('pic').sha256]);
      expect(out.find((o) => o.id === `event:${r.events[1]!.id}`)!.needs).toBeUndefined();
    });

    it('a batch with one refused fact writes nothing', async () => {
      const h = await harness({ mode: 2 });
      const before = await dump(h.store);
      // The second request is an edit of an item that was never created.
      const bad = entry(h, 'x', { content: { type: 'entry', item: '0f'.repeat(16), op: 'edit', set: { text: 'x' } } });
      const r = await saveMany([entry(h, 'ok', { blobs: [blob('pic')] }), bad], h.session);
      expect(r).toEqual({ ok: false, reason: 'refused', detail: 'held:no-create' });
      expect(await dump(h.store)).toEqual(before);
      expect(await saveMany([], h.session)).toMatchObject({ ok: false, reason: 'refused' });
    });

    it('save is saveMany of one, with the fact as `event`', async () => {
      const h = await harness();
      const r = await save(entry(h), h.session);
      expect(r.ok).toBe(true);
      if (r.ok) expect(Object.keys(r).sort()).toEqual(['event', 'ok', 'snapshot']);
    });
  });
});

// spec 03 §2: facts sealed earlier (recovery, 02 §2 case 2) are stored unchanged, or not at all.
describe('sealMany and saveMany with sealed facts', () => {
  it('seals without storing, then stores exactly those events first, with the new requests after them', async () => {
    const h = await harness();
    const before = await dump(h.store);
    const sealed = await sealMany([entry(h, 'one')], h.session);
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) return;
    expect(await dump(h.store)).toEqual(before);
    const r = await saveMany([entry(h, 'two', { content: { type: 'entry', item: ITEM, op: 'edit', set: { text: 'two' } } })], h.session, { sealed: sealed.sealed });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.events[0]).toBe(sealed.sealed[0]!.event);
    expect(readFactTags(r.events[1]!)!.counter).toBe(readFactTags(r.events[0]!)!.counter + 1);
    expect((await h.store.events()).some((e) => e.wire === wireJson(sealed.sealed[0]!.event))).toBe(true);
  });

  it('refuses sealed facts whose counter another save has taken since (stale-sealed), and writes nothing', async () => {
    const h = await harness();
    const sealed = await sealMany([entry(h, 'one')], h.session);
    if (!sealed.ok) throw new Error('seal');
    expect((await save(entry(h, 'other', { content: { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'other' } } }), h.session)).ok).toBe(true);
    await h.session.refresh();
    const before = await dump(h.store);
    expect(await saveMany([], h.session, { sealed: sealed.sealed })).toEqual({ ok: false, reason: 'refused', detail: 'stale-sealed' });
    expect(await dump(h.store)).toEqual(before);
  });
});


// spec 05 §3 "Choosing `l` when saving": a self-bound device's first fact is capped at the anchor + 2^32, so a fact far
// ahead from a bad device can't make it break the step rule (selfBind, 02 §2 case 1; recovery, case 2).
describe('a self-bound first fact under a far-ahead fact (spec 05 §3)', () => {
  const FAM = '27'.repeat(16);
  const far = (s: Scenario, by: DeviceKey, from: bigint, counter: number, n: number): void => {
    for (let i = 0; i < n; i++) {
      const item = (0x70 + i).toString(16).repeat(16);
      s.events.push(s.fx.sealWith(by, 'dad', 'family', { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'far' }, l: (from + BigInt(i + 1) * MAX_JUMP).toString() }, counter + i));
    }
  };

  /** The identity batch covering `sealed` (counters from 1), as a batch fact request in Mum's family tier. */
  function coverReq(h: Harness, sealed: readonly { event: VerifiedEvent }[]): SaveRequest {
    const t = buildBatchTemplate({ device: h.session.device.pubkey, n: 1, prev: null, range: [1, sealed.length], factIds: sealed.map((x) => x.event.id), saltHex: '6c'.repeat(16), createdAt: NOW - 100 });
    const signed = h.s.fx.signAs('mum', t);
    return { vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'family', content: { type: 'batch', item: signed.id.slice(0, 32), op: 'create', set: { batch: signed } } };
  }

  const deviceReq = (h: Harness, version: number): SaveRequest => {
    const me = h.session.device.pubkey;
    return { vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'family', content: { type: 'device', item: deviceItemId(me), op: 'create', set: { device: me, label: 'New', platform: 'web', record_version: version } } };
  };

  const anchorOf = (h: Harness, version: number): bigint => {
    const snap = h.session.snap!;
    const anchor = BigInt(snap.ledger.selfBindAnchor(h.s.fx.people.mum.pubkey, version) ?? '0');
    expect(BigInt(snap.ledger.openedHighWater)).toBeGreaterThan(anchor + MAX_JUMP);
    return anchor;
  };

  it("selfBind-style: Mum's first device binds itself past a stranger's far-ahead fact, its device fact at anchor + 2^32", async () => {
    // No device is bound yet; a stranger's fact under Dad's family tier opens, parks, and sits 3 * 2^32 ahead.
    const stranger = newDeviceKey(insecureSeededRng('h4-stranger'));
    const h = await harness({ bare: true, seed: (s) => far(s, stranger, 0n, 1, 3) });
    const anchor = anchorOf(h, 1);
    expect(anchor).toBe(0n);
    const sealed = await sealMany([deviceReq(h, 1)], h.session);
    expect(sealed.ok, JSON.stringify(sealed)).toBe(true);
    if (!sealed.ok) return;
    expect(BigInt(sealed.sealed[0]!.l)).toBe(anchor + MAX_JUMP);
    const r = await saveMany([coverReq(h, sealed.sealed)], h.session, { sealed: sealed.sealed });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    for (const e of r.events) expect(r.snapshot.ledger.status.get(e.id)).toEqual({ kind: 'accepted' });
    expect(r.snapshot.ledger.devices.get(h.session.device.pubkey)).toMatchObject({ person: h.s.fx.people.mum.pubkey, selfBound: true });
  });

  it('recovery-style: the device fact and an identity removal of the old phone, under one identity batch, are accepted', async () => {
    const h = await harness({
      key: newDeviceKey(insecureSeededRng('h4-recover')),
      seed: (s) => {
        // The anchor: Mum's record versions as family facts, confirmed so the removal's cut keeps them.
        s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
        s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
        s.batch('mumPhone');
        // Dad's bound phone races ahead by 2^32 per fact, each accepted: a full step above his one before.
        const dad = s.fx.devices.dadPhone, last = buildLedger(s.input()).sequenceTail(dad.pubkey)!;
        const c = Math.max(...s.events.filter((e) => e.pubkey === dad.pubkey).map((e) => readFactTags(e)!.counter));
        far(s, dad, BigInt(last), c + 1, 3);
      },
    });
    const version = h.s.fx.records[h.s.fx.records.length - 1]!.version;
    const anchor = anchorOf(h, version);
    expect(anchor).toBeGreaterThan(0n);
    const mumPhone = h.s.fx.devices.mumPhone.pubkey;
    const chain = h.session.snap!.ledger.chainFor(mumPhone, h.s.fx.people.mum.pubkey);
    const cut = `${chain.length}:${chain[chain.length - 1]!.eventId}`;
    const rm = h.s.fx.signAs('mum', { kind: 4469, created_at: NOW - 100, tags: [['p', mumPhone], ['cut', cut], ['app', 'fathom']], content: '' });
    const removal: SaveRequest = { vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'family', content: { type: 'device', item: deviceItemId(mumPhone), op: 'edit', set: { removal: { by: 'identity', cut, event: rm } } } };
    const sealed = await sealMany([deviceReq(h, version), removal], h.session);
    expect(sealed.ok, JSON.stringify(sealed)).toBe(true);
    if (!sealed.ok) return;
    expect(BigInt(sealed.sealed[0]!.l)).toBe(anchor + MAX_JUMP);
    // Each later fact stays within 2^32 of the one before.
    expect(BigInt(sealed.sealed[1]!.l)).toBe(anchor + 2n * MAX_JUMP);
    const r = await saveMany([coverReq(h, sealed.sealed)], h.session, { sealed: sealed.sealed });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    for (const e of r.events) expect(r.snapshot.ledger.status.get(e.id)).toEqual({ kind: 'accepted' });
    expect(r.snapshot.ledger.devices.get(mumPhone)).toMatchObject({ by: 'identity', cut });
  });
});

describe('size cap (spec 06 §4: a fact event content is at most MAX_CONTENT_CHARS, as sealed and published)', () => {
  /** An entry of about `n` Latin characters: `text` takes up to its 100,000 limit, `turns` (10,000 each) take the rest. */
  const big = (h: Harness, n: number): SaveRequest => {
    const turns = [];
    for (let left = n - 100_000; left > 0; left -= 10_000) turns.push({ from: 'person', text: 'a'.repeat(Math.min(left, 10_000)) });
    return entry(h, 'a'.repeat(Math.min(n, 100_000)), { content: { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a'.repeat(Math.min(n, 100_000)), turns } } });
  };
  const sizeOf = async (h: Harness, n: number): Promise<number> => {
    const r = await sealMany([big(h, n)], h.session);
    return r.ok ? r.sealed[0]!.event.content.length : isFactTooLarge(r) ? r.size : -1;
  };
  /** The text lengths whose sealed content is exactly the cap, and the first length over it. */
  const calibrate = async (h: Harness): Promise<{ atCap: number; over: number }> => {
    const base = 190_000;
    const s0 = await sizeOf(h, base);
    let n = base + Math.floor(((MAX_CONTENT_CHARS - s0) * 3) / 4) - 6;
    while ((await sizeOf(h, n)) > MAX_CONTENT_CHARS) n--;
    while ((await sizeOf(h, n + 1)) <= MAX_CONTENT_CHARS) n++;
    return { atCap: n, over: n + 1 };
  };
  const refuse = async (h: Harness, req: SaveRequest) => {
    const counter = await h.store.meta(META.counter);
    const stored = (await h.store.events()).length;
    const r = await save(req, h.session);
    expect(isFactTooLarge(r)).toBe(true);
    if (!isFactTooLarge(r)) throw new Error('not refused for size');
    expect(r.cap).toBe(MAX_CONTENT_CHARS);
    expect(r.size).toBeGreaterThan(MAX_CONTENT_CHARS);
    // Nothing is stored and no counter is taken: a counter is taken only by a stored fact (M1c decision 3).
    expect(await h.store.meta(META.counter)).toBe(counter);
    expect((await h.store.events()).length).toBe(stored);
    return r;
  };

  it('an entry of 100,000 CJK characters is refused, with nothing stored and no counter consumed', async () => {
    const h = await harness();
    await refuse(h, entry(h, '字'.repeat(100_000)));
    // The next save takes the counter the refused one would have taken.
    const before = Number(await h.store.meta(META.counter));
    const ok = await save(entry(h, 'small'), h.session);
    expect(ok.ok).toBe(true);
    expect(await h.store.meta(META.counter)).toBe(String(before + 1));
  });

  it('an entry of 100,000 Latin characters saves, and another device admits and accepts it', async () => {
    const h = await harness();
    const r = await save(entry(h, 'a'.repeat(100_000)), h.session);
    expect(r.ok, JSON.stringify(r.ok ? '' : r)).toBe(true);
    if (!r.ok) return;
    const admitted = admit([JSON.parse(wireJson(r.event))], { deleted: new Set(), known: new Set(), addressees: new Set(), verify: new Set() as VerifyCache });
    expect(admitted.result.dropped).toEqual([]);
    expect(admitted.admitted.map((e) => e.id)).toEqual([r.event.id]);
    const ledger = buildLedger(h.s.input([...h.s.events, ...admitted.admitted]));
    expect(ledger.status.get(r.event.id)).toEqual({ kind: 'accepted' });
  });

  it('a fact exactly at the cap saves and is admitted; one character more content is refused', async () => {
    const h = await harness();
    const { atCap, over } = await calibrate(h);
    expect(await sizeOf(h, atCap)).toBe(MAX_CONTENT_CHARS);
    const r = await save(big(h, atCap), h.session);
    expect(r.ok, JSON.stringify(r.ok ? '' : r)).toBe(true);
    if (!r.ok) return;
    expect(r.event.content.length).toBe(MAX_CONTENT_CHARS);
    const admitted = admit([JSON.parse(wireJson(r.event))], { deleted: new Set(), known: new Set(), addressees: new Set(), verify: new Set() as VerifyCache });
    expect(admitted.result.dropped).toEqual([]);
    const refused = await refuse(h, big(h, over));
    expect(refused.size).toBeGreaterThan(MAX_CONTENT_CHARS);
  });

  it('sealMany and saveMany refuse the same way, and a refused fact in a batch stores none of it', async () => {
    const h = await harness();
    const big = entry(h, '字'.repeat(100_000));
    const sealed = await sealMany([entry(h), big], h.session);
    expect(isFactTooLarge(sealed)).toBe(true);
    const counter = await h.store.meta(META.counter);
    const stored = (await h.store.events()).length;
    const many = await saveMany([entry(h), big], h.session);
    expect(isFactTooLarge(many)).toBe(true);
    expect(await h.store.meta(META.counter)).toBe(counter);
    expect((await h.store.events()).length).toBe(stored);
  });
});

// A resumable save may commit already-signed facts after the local clock has moved.
it.each([-100.25, NOW + 1000.25])('migrates a real saved legacy queue clock %s without rounding or refusal', async (now) => {
  const h = await harness({ mode: 2 });
  const prepared = await sealMany([entry(h)], h.session);
  if (!prepared.ok) throw new Error(prepared.reason);
  h.session.clockValue = fixedClock(now);
  const result = await saveMany([], h.session, { sealed: prepared.sealed });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const legacy = (await h.store.outbox()).map((row) => ({ ...row, id: row.ref }));
  expect(legacy[0]!.createdAt).toBe(now);
  const migrated = planOutboxV2('1', legacy);
  expect(migrated.outbox?.put?.[0]?.createdAt).toBe(now);
  expect(migrated.outbox?.put?.[0]?.id).toBe(`event:${result.events[0]!.id}`);
});
