import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { shuffled } from '../../../../test/shuffle';
import { type Batch, buildBatchTemplate } from '../batches/batch';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey } from '../events/fact-event';
import { insecureSeededRng } from '../ports';
import { cutPosition, deviceItemId } from '../facts/fields';
import { buildLedger } from './ledger';

const statusOf = (l: ReturnType<typeof buildLedger>, id: string) => l.status.get(id);

describe('buildLedger', () => {
  it('accepts a standard family and confirms batched facts', () => {
    const s = scenario();
    s.standardFamily();
    const entry = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Built a den' } });
    const before = buildLedger(s.input());
    expect(statusOf(before, entry.id)).toEqual({ kind: 'accepted' });
    expect(before.facts.get(entry.id)?.batchN).toBeNull();
    expect(before.devices.get(s.fx.devices.samPhone.pubkey)?.person).toBe(s.fx.people.sam.pubkey);
    s.batch('samPhone');
    expect(buildLedger(s.input()).facts.get(entry.id)?.batchN).toBe(1);
  });

  it('refuses a habit check signed outside the dates there are, and still judges the rest', () => {
    const s = scenario();
    s.standardFamily();
    const good = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Built a den' } });
    const bad = s.fx.sealWith(s.fx.devices.samPhone, 'sam', 'own', { l: '50', type: 'habit.check', item: '0b'.repeat(16), op: 'create', set: { habit_id: '0c'.repeat(16), date: '2026-01-01' } }, 2, 1e15);
    const l = buildLedger(s.input([...s.events, bad]));
    expect(statusOf(l, bad.id)).toEqual({ kind: 'refused', reason: 'bad-fields' });
    expect(statusOf(l, good.id)).toEqual({ kind: 'accepted' });
  });

  it('facts of an unconfirmed self-bound device are parked', () => {
    const s = scenario();
    const mum = s.fx.devices.mumPhone.pubkey;
    // A valid self-binding fact, but no identity batch covers it.
    s.fact('mumPhone', 'mum', 'family', {
      type: 'device', item: deviceItemId(mum), op: 'create', set: { device: mum, label: 'Phone', platform: 'web', record_version: 1 },
    });
    const e = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const l = buildLedger(s.input());
    expect(statusOf(l, e.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
  });

  it('refuses a batch fact for another device\'s chain', () => {
    const s = scenario();
    s.standardFamily();
    const t = { kind: 4461, created_at: 1, tags: [['device', s.fx.devices.tabletSam.pubkey], ['n', '1'], ['range', '1', '1']], content: JSON.stringify({ v: 1, salt: '11'.repeat(16), h: ['22'.repeat(32)] }) };
    const forged = s.fact('samPhone', 'sam', 'own', { type: 'batch', item: '0c'.repeat(16), op: 'create', set: { batch: s.fx.signAs('sam', t) } });
    expect(statusOf(buildLedger(s.input()), forged.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
  });

  it('drops facts beyond a removal cut, keeps those within it', () => {
    const s = scenario();
    s.standardFamily();
    const kept = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept' } });
    s.batch('samPhone');
    const lost = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'lost' } });
    const batchId = buildLedger(s.input()).chainFor(s.fx.devices.samPhone.pubkey, s.fx.people.sam.pubkey)[0]!.eventId;
    // An identity removal is valid wherever it is carried; it needs no batch of its own.
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', `1:${batchId}`);
    const l = buildLedger(s.input());
    expect(statusOf(l, kept.id)).toEqual({ kind: 'accepted' });
    expect(statusOf(l, lost.id)).toEqual({ kind: 'beyond-cut' });
  });

  it('a batch fact feeds chains only from its owner\'s widest tier (spec 06 §4)', () => {
    const s = scenario();
    s.standardFamily();
    const e = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const widest = s.batch('mumPhone');
    const ok = buildLedger(s.input());
    expect(ok.facts.get(e.id)?.batchN).toBe(2);
    // The same batch, carried at the same counter in Mum's private tier instead, confirms nothing.
    const { l, item, set } = { ...ok.facts.get(widest.id)!, ...ok.facts.get(widest.id)!.content };
    const moved = s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'private', { l, type: 'batch', item, op: 'create', set }, ok.facts.get(widest.id)!.counter);
    const without = buildLedger(s.input([...s.events.filter((x) => x.id !== widest.id), moved]));
    expect(without.chainFor(s.fx.devices.mumPhone.pubkey, s.fx.people.mum.pubkey)).toHaveLength(1);
    expect(without.facts.get(e.id)?.batchN).toBeNull();
  });

  it('refuses a backdated fact and a duplicate counter', () => {
    const s = scenario();
    s.standardFamily();
    const ok = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0f'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a' } });
    // Hand-build a fact with a lower l than the device's previous fact.
    const back = s.fx.sealWith(s.fx.devices.samPhone, 'sam', 'own', { l: '1', type: 'entry', item: '10'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'b' } }, 99);
    const dup = s.fx.sealWith(s.fx.devices.samPhone, 'sam', 'own', { l: '999', type: 'entry', item: '11'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'c' } }, 1);
    const l = buildLedger(s.input([...s.events, back, dup]));
    const oneOfTwo = [statusOf(l, ok.id), statusOf(l, dup.id)];
    expect(oneOfTwo).toContainEqual({ kind: 'accepted' });
    expect(oneOfTwo).toContainEqual({ kind: 'refused', reason: 'duplicate-counter' });
    expect(statusOf(l, back.id)).toEqual({ kind: 'refused', reason: 'sequence:not-increasing' });
  });

  it('a back-dated device fact does not bind', () => {
    const extra = newDeviceKey(insecureSeededRng('ledger-sam-laptop'));
    const s = scenario({ samLaptop: { key: extra, owner: 'sam' } });
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '14'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } });
    // Mum's phone writes a binding for Sam's laptop with an l below its previous fact but above its own binding's, so only the ledger's per-device rule refuses it.
    const bind = s.fx.sealWith(s.fx.devices.mumPhone, 'sam', 'own', {
      l: '3', type: 'device', item: deviceItemId(extra.pubkey), op: 'create', set: { device: extra.pubkey, label: 'Laptop', platform: 'web' },
    }, 50);
    const e = s.fx.sealWith(extra, 'sam', 'own', { l: '900', type: 'entry', item: '15'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } }, 1);
    const l = buildLedger(s.input([...s.events, bind, e]));
    expect(statusOf(l, bind.id)).toEqual({ kind: 'refused', reason: 'sequence:not-increasing' });
    expect(l.devices.has(extra.pubkey)).toBe(false);
    expect(statusOf(l, e.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
  });

  it('parks a fact it has no key for', () => {
    const s = scenario();
    s.standardFamily();
    const e = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '12'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const l = buildLedger({ ...s.input(), keyFor: () => null });
    expect(statusOf(l, e.id)).toEqual({ kind: 'parked', reason: 'no-key' });
  });

  it('gives the same statuses, facts and bindings whatever the input order', () => {
    const s = scenario({ laptop: { key: newDeviceKey(insecureSeededRng('ledger-laptop')), owner: 'mum' } });
    s.standardFamily();
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '13'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    s.batch('samPhone');
    const lost = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '16'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'lost' } });
    const batchId = buildLedger(s.input()).chainFor(s.fx.devices.samPhone.pubkey, s.fx.people.sam.pubkey)[0]!.eventId;
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', `1:${batchId}`);
    const dup = s.fx.sealWith(s.fx.devices.dadPhone, 'dad', 'family', { l: '999', type: 'entry', item: '17'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'd' } }, 1);
    const all = [...s.events, dup, dup];
    const snapshot = (l: ReturnType<typeof buildLedger>) =>
      JSON.stringify([
        [...l.status.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
        [...l.facts.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
        [...l.devices.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
        [...l.conflicts].sort(),
      ]);
    const base = buildLedger(s.input(all));
    expect(statusOf(base, lost.id)).toEqual({ kind: 'beyond-cut' });
    expect(base.devices.size).toBeGreaterThan(0);
    // Seeded shuffles plus the plain reversal.
    const orders = [[...all].reverse(), ...Array.from({ length: 5 }, (_, i) => shuffled(all, `ledger-shuffle-${i}`))];
    for (const o of orders) expect(snapshot(buildLedger(s.input(o)))).toBe(snapshot(base));
  });

  it('parks a device contested between two people\'s vaults as binding-conflict', () => {
    const extra = newDeviceKey(insecureSeededRng('ledger-contested'));
    const s = scenario({ contested: { key: extra, owner: 'mum' } });
    s.standardFamily();
    const create = (by: 'mumPhone' | 'dadPhone', owner: 'mum' | 'dad') =>
      s.fact(by, owner, 'family', { type: 'device', item: deviceItemId(extra.pubkey), op: 'create', set: { device: extra.pubkey, label: 'Shared', platform: 'web' } });
    const control = buildLedger(s.input());
    create('mumPhone', 'mum');
    const alone = s.fact(extra, 'mum', 'private', { type: 'entry', item: '18'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mine' } });
    // With one vault naming it, the device binds to that person.
    const one = buildLedger(s.input());
    expect(one.devices.get(extra.pubkey)?.person).toBe(s.fx.people.mum.pubkey);
    expect(statusOf(one, alone.id)).toEqual({ kind: 'accepted' });
    expect(control.conflicts.size).toBe(0);
    // A second create for the same device in Dad's vault: no identity has signed a batch in its chain, so it is bound to no one.
    create('dadPhone', 'dad');
    const e = s.fact(extra, 'dad', 'private', { type: 'entry', item: '19'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'theirs' } });
    const l = buildLedger(s.input());
    expect(l.conflicts.has(extra.pubkey)).toBe(true);
    expect(l.devices.has(extra.pubkey)).toBe(false);
    expect(statusOf(l, alone.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
    expect(statusOf(l, e.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
    expect(l.facts.has(e.id)).toBe(false);
    // The family's own devices are unaffected.
    expect(l.devices.get(s.fx.devices.samPhone.pubkey)?.person).toBe(s.fx.people.sam.pubkey);
  });

  // spec 02 §2: a contest reads only the batches the contested device itself wrote. A closing batch another device carries
  // (06 §4 batch row) never counts towards one, so a forged "closing batch" cannot turn a lost contest into a conflict (R1-01).
  describe('a contest reads only the device\'s own chain, not closing batches carried for it', () => {
    /** The contested device's owner is Mum (her phone, with batch 1 signed by her); `carrier` adds a create, a removal naming a forged batch X and X itself in `owner`'s vault. */
    const forgeClosing = (carrier: 'dadPhone', owner: 'dad' | 'sam', tier: 'family' | 'own', signer: 'dad') => {
      const s = scenario();
      s.standardFamily();
      const m = s.fx.devices.mumPhone.pubkey;
      s.fact(carrier, owner, tier, { type: 'device', item: deviceItemId(m), op: 'create', set: { device: m, label: 'x', platform: 'web' } });
      const forged = s.fx.signAs(signer, buildBatchTemplate({ device: m, n: 1, prev: null, range: [1, 1], factIds: ['ab'.repeat(32)], saltHex: '6b'.repeat(16), createdAt: 1_700_000_001 }));
      const cut = `1:${forged.id}`;
      const event = s.fx.signAs(signer, { kind: 4469, created_at: 1_700_000_000, tags: [['p', m], ['cut', cut], ['app', 'fathom']], content: '' });
      s.fact(carrier, owner, tier, { type: 'device', item: deviceItemId(m), op: 'edit', set: { removal: { by: 'identity', cut, event } } });
      const bf = s.fact(carrier, owner, tier, { type: 'batch', item: forged.id.slice(0, 32), op: 'create', set: { batch: forged } });
      const own = s.fact(s.fx.devices.mumPhone, 'mum', 'private', { type: 'entry', item: '70'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mine' } });
      return { s, m, bf, own };
    };

    const expectStillMums = (s: ReturnType<typeof scenario>, m: string, bf: { id: string }, own: { id: string }) => {
      const l = buildLedger(s.input());
      expect(l.conflicts.has(m)).toBe(false);
      expect(l.devices.get(m)?.person).toBe(s.fx.people.mum.pubkey);
      expect(statusOf(l, own.id)).not.toEqual({ kind: 'parked', reason: 'binding-conflict' });
      expect(statusOf(l, bf.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
      expect(l.devices.get(s.fx.devices.samPhone.pubkey)?.person).toBe(s.fx.people.sam.pubkey);
      for (const seed of ['a', 'b', 'c']) {
        const again = buildLedger(s.input(shuffled(s.events, seed)));
        expect([...again.status.entries()].sort()).toEqual([...l.status.entries()].sort());
        expect(again.devices.get(m)?.person).toBe(s.fx.people.mum.pubkey);
      }
    };

    it('another adult\'s forged closing batch in their own vault leaves the device bound to its person', () => {
      const { s, m, bf, own } = forgeClosing('dadPhone', 'dad', 'family', 'dad');
      expectStillMums(s, m, bf, own);
    });

    it('the same through a child\'s vault by a linked guardian', () => {
      const { s, m, bf, own } = forgeClosing('dadPhone', 'sam', 'own', 'dad');
      expectStillMums(s, m, bf, own);
    });
  });

  describe('identity removals count from any opened carrier (spec 02 §4 rule 1)', () => {
    const entry = (s: ReturnType<typeof scenario>, device: 'samPhone' | 'mumPhone', owner: 'sam' | 'mum', tier: 'own' | 'private', item: string) =>
      s.fact(device, owner, tier, { type: 'entry', item: item.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });

    it('A: a device carrying its own identity removal is beyond-cut, with no conflict', () => {
      const s = scenario();
      s.standardFamily();
      const x = entry(s, 'samPhone', 'sam', 'own', '20');
      const rm = s.removeByIdentity('samPhone', 'samPhone', 'mum', '0');
      const l = buildLedger(s.input());
      expect(statusOf(l, x.id)).toEqual({ kind: 'beyond-cut' });
      expect(statusOf(l, rm.id)).toEqual({ kind: 'beyond-cut' });
      expect(l.conflicts.size).toBe(0);
      expect(l.devices.get(s.fx.devices.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
    });

    it('B: the cut stays when the carrier is itself cut below the carrying fact', () => {
      const s = scenario();
      s.standardFamily();
      const x = entry(s, 'samPhone', 'sam', 'own', '21');
      const rmSam = s.removeByIdentity('dadPhone', 'samPhone', 'mum', '0');
      const dadChain = buildLedger(s.input()).chainFor(s.fx.devices.dadPhone.pubkey, s.fx.people.dad.pubkey);
      s.removeByIdentity('mumPhone', 'dadPhone', 'dad', `1:${dadChain[0]!.eventId}`);
      const l = buildLedger(s.input());
      expect(statusOf(l, rmSam.id)).toEqual({ kind: 'beyond-cut' });
      expect(l.devices.get(s.fx.devices.dadPhone.pubkey)).toMatchObject({ cut: `1:${dadChain[0]!.eventId}`, by: 'identity' });
      expect(l.devices.get(s.fx.devices.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
      expect(statusOf(l, x.id)).toEqual({ kind: 'beyond-cut' });
    });

    it('C: a self-bound device cut at 0 keeps its binding row, and its facts are beyond-cut', () => {
      const s = scenario();
      s.standardFamily();
      const own = entry(s, 'mumPhone', 'mum', 'private', '22');
      s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0');
      const l = buildLedger(s.input());
      expect(l.devices.get(s.fx.devices.mumPhone.pubkey)).toMatchObject({ selfBound: true, cut: '0', by: 'identity' });
      expect(statusOf(l, own.id)).toEqual({ kind: 'beyond-cut' });
      expect(l.conflicts.size).toBe(0);
    });

    it('D: recovery, a new device carries the old devices\' removal and then binds itself', () => {
      const fresh = newDeviceKey(insecureSeededRng('ledger-recovery'));
      const s = scenario({ fresh: { key: fresh, owner: 'mum' } });
      s.standardFamily();
      const rm = s.removeByIdentity(fresh, 'mumPhone', 'mum', '0');
      const bound = s.selfBind(fresh, 2);
      const l = buildLedger(s.input());
      expect(l.devices.get(s.fx.devices.mumPhone.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
      expect(l.devices.get(fresh.pubkey)).toMatchObject({ person: s.fx.people.mum.pubkey, selfBound: true });
      // The carrying fact precedes the binding, so the ledger refuses it; the identity's signature still stands.
      expect(statusOf(l, rm.id)).toEqual({ kind: 'refused', reason: 'sequence:below-binding' });
      expect(statusOf(l, bound.id)).toEqual({ kind: 'accepted' });
      expect(l.conflicts.size).toBe(0);
    });
  });

  it('keeps the batched fact of two with one counter, even with the higher event id; else the lower id', () => {
    const s = scenario();
    s.standardFamily();
    const a = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '23'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a' } });
    const counter = buildLedger(s.input()).facts.get(a.id)!.counter;
    // A rival with the same counter and a LOWER event id than `a`.
    let rival = a;
    for (let n = 0; rival.id >= a.id; n++) {
      rival = s.fx.sealWith(s.fx.devices.samPhone, 'sam', 'own', { l: String(500 + n), type: 'entry', item: '24'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `r${n}` } }, counter);
    }
    const unbatched = buildLedger(s.input([...s.events, rival]));
    expect(statusOf(unbatched, rival.id)).toEqual({ kind: 'accepted' });
    expect(statusOf(unbatched, a.id)).toEqual({ kind: 'refused', reason: 'duplicate-counter' });
    s.batch('samPhone');
    const batched = buildLedger(s.input([...s.events, rival]));
    expect(statusOf(batched, a.id)).toEqual({ kind: 'accepted' });
    expect(batched.facts.get(a.id)?.batchN).toBe(1);
    expect(statusOf(batched, rival.id)).toEqual({ kind: 'refused', reason: 'duplicate-counter' });
  });

  it('a batch fact places facts under a cut only through a batch in the device\'s valid chain', () => {
    const s = scenario();
    s.standardFamily();
    const kept = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '25'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept' } });
    const batchFact = s.batch('samPhone');
    const batchId = buildLedger(s.input()).chainFor(s.fx.devices.samPhone.pubkey, s.fx.people.sam.pubkey)[0]!.eventId;
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', `1:${batchId}`);
    const ok = buildLedger(s.input());
    expect(statusOf(ok, batchFact.id)).toEqual({ kind: 'accepted' });
    expect(ok.facts.get(batchFact.id)?.batchN).toBeNull();
    // A batch fact carrying a batch 1 that is not in the chain (signed by no allowed signer) is beyond the cut.
    const t = { kind: 4461, created_at: 7, tags: [['device', s.fx.devices.samPhone.pubkey], ['n', '1'], ['range', '1', '1']], content: JSON.stringify({ v: 1, salt: '33'.repeat(16), h: ['44'.repeat(32)] }) };
    const stray = s.fact('samPhone', 'sam', 'own', { type: 'batch', item: '26'.repeat(16), op: 'create', set: { batch: s.fx.signAs('ada', t) } });
    const l = buildLedger(s.input());
    expect(statusOf(l, kept.id)).toEqual({ kind: 'accepted' });
    expect(statusOf(l, stray.id)).toEqual({ kind: 'beyond-cut' });
  });

  describe('a cut names its batch and ancestry (spec 02 §4)', () => {
    type S = ReturnType<typeof scenario>;
    const counterOf = (e: VerifiedEvent) => Number(e.tags[1]![1]);
    /**
     * Mum's identity signs a fork of Mum's phone's chain: a substitute at prev.n + 1 after `prev` covering `ids` (the
     * facts at the counters after prev's range), and one batch on top, so the fork is the longer chain. Both are stored
     * as batch facts at the next two counters (Lamport 900 and 901).
     */
    const fork = (s: S, prev: Batch, ids: string[], salt: string) => {
      const key = s.fx.devices.mumPhone;
      const start = prev.range[1] + 1;
      const c = start + ids.length;
      const t1 = buildBatchTemplate({ device: key.pubkey, n: prev.n + 1, prev: prev.eventId, range: [start, c - 1], factIds: ids, saltHex: salt.repeat(16), createdAt: 1_700_000_100 });
      const b1 = s.fx.signAs('mum', t1);
      const f1 = s.fx.sealWith(key, 'mum', 'family', { l: '900', type: 'batch', item: b1.id.slice(0, 32), op: 'create', set: { batch: b1 } }, c);
      const t2 = buildBatchTemplate({ device: key.pubkey, n: prev.n + 2, prev: b1.id, range: [c, c], factIds: [f1.id], saltHex: salt.repeat(16), createdAt: 1_700_000_101 });
      const b2 = s.fx.signAs('mum', t2);
      const f2 = s.fx.sealWith(key, 'mum', 'family', { l: '901', type: 'batch', item: b2.id.slice(0, 32), op: 'create', set: { batch: b2 } }, c + 1);
      return { batchId: b1.id, events: [f1, f2] };
    };
    /** Every fact of Mum's phone after `prev`'s range, in counter order. */
    const after = (s: S, prev: Batch) =>
      s.events
        .filter((e) => e.pubkey === s.fx.devices.mumPhone.pubkey && counterOf(e) > prev.range[1])
        .sort((a, b) => counterOf(a) - counterOf(b))
        .map((e) => e.id);
    /** A fact's Lamport value, read back through the ledger (a second fact at its counter reuses it, so either fits the sequence). */
    const lOf = (s: S, e: VerifiedEvent) => buildLedger(s.input()).facts.get(e.id)!.l;
    const mumChain = (s: S, events = s.events) => buildLedger(s.input(events)).chainFor(s.fx.devices.mumPhone.pubkey, s.fx.people.mum.pubkey);
    /** Mum's phone: entry A batched in B2, then a stolen-phone fact X. */
    const stolen = (extra: Parameters<typeof scenario>[0] = {}, beforeA?: (s: S) => void) => {
      const s = scenario(extra);
      s.standardFamily();
      beforeA?.(s);
      const a = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '50'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'A' } });
      s.batch('mumPhone');
      const [b1, b2] = mumChain(s) as [Batch, Batch];
      const x = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '51'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'thief' } });
      return { s, a, x, b1, b2 };
    };

    it('P1: a longer fork the identity signed does not bring back facts beyond an identity cut', () => {
      const { s, a, x, b1, b2 } = stolen();
      s.removeByIdentity('dadPhone', 'mumPhone', 'mum', `2:${b2.eventId}`);
      expect(statusOf(buildLedger(s.input()), x.id)).toEqual({ kind: 'beyond-cut' });
      const f = fork(s, b1, after(s, b1), '7c');
      const l = buildLedger(s.input([...s.events, ...f.events]));
      // The fork is the device's chosen chain, and its batch at n = 2 covers X.
      expect(l.chainFor(s.fx.devices.mumPhone.pubkey, s.fx.people.mum.pubkey)[1]?.eventId).toBe(f.batchId);
      expect(statusOf(l, x.id)).toEqual({ kind: 'beyond-cut' });
      expect(statusOf(l, a.id)).toEqual({ kind: 'accepted' });
      for (const e of f.events) expect(statusOf(l, e.id)).toEqual({ kind: 'beyond-cut' });
    });

    it('a longer fork does not bring back facts beyond a device removal', () => {
      const tab = newDeviceKey(insecureSeededRng('ledger-fork-tab'));
      // Mum's phone binds Mum's tablet inside B2, so the tablet stays bound under the cut (rule 5).
      const { s, a, x, b1, b2 } = stolen({ tab: { key: tab, owner: 'mum' } }, (s) => s.bindChild('mumPhone', tab));
      s.removeByDevice(tab, 'mumPhone', `2:${b2.eventId}`);
      s.batch(tab);
      expect(buildLedger(s.input()).devices.get(s.fx.devices.mumPhone.pubkey)).toMatchObject({ cut: `2:${b2.eventId}`, by: 'device' });
      expect(statusOf(buildLedger(s.input()), x.id)).toEqual({ kind: 'beyond-cut' });
      const f = fork(s, b1, after(s, b1), '7e');
      const l = buildLedger(s.input([...s.events, ...f.events]));
      expect(l.chainFor(s.fx.devices.mumPhone.pubkey, s.fx.people.mum.pubkey)[1]?.eventId).toBe(f.batchId);
      expect(l.devices.get(s.fx.devices.mumPhone.pubkey)?.cut).toBe(`2:${b2.eventId}`);
      expect(statusOf(l, x.id)).toEqual({ kind: 'beyond-cut' });
      expect(statusOf(l, a.id)).toEqual({ kind: 'accepted' });
    });

    it('while the named batch is not held, position n and later are beyond the cut', () => {
      const { s, a, x, b1, b2 } = stolen();
      const selfBinding = s.events.find((e) => e.pubkey === s.fx.devices.mumPhone.pubkey && counterOf(e) === 1)!;
      s.removeByIdentity('dadPhone', 'mumPhone', 'mum', `2:${b2.eventId}`);
      const f = fork(s, b1, after(s, b1), '7d');
      // Leave out the batch fact carrying B2: only the fork's batch sits at n = 2.
      const b2Fact = s.events.find((e) => e.pubkey === s.fx.devices.mumPhone.pubkey && counterOf(e) === b2.range[1] + 1)!;
      const l = buildLedger(s.input([...s.events.filter((e) => e.id !== b2Fact.id), ...f.events]));
      expect(statusOf(l, x.id)).toEqual({ kind: 'beyond-cut' });
      expect(statusOf(l, a.id)).toEqual({ kind: 'beyond-cut' });
      expect(statusOf(l, selfBinding.id)).toEqual({ kind: 'accepted' });
      expect(l.devices.get(s.fx.devices.mumPhone.pubkey)?.cut).toBe(`2:${b2.eventId}`);
    });

    it('two cuts naming different forks at one n keep only what both keep', () => {
      const { s, a, b1, b2 } = stolen();
      const selfBinding = s.events.find((e) => e.pubkey === s.fx.devices.mumPhone.pubkey && counterOf(e) === 1)!;
      // A second fact at A's counter, and a fork whose n = 2 covers it instead of A.
      const a2 = s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'private', { l: lOf(s, a), type: 'entry', item: '52'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'A2' } }, counterOf(a));
      const ids = after(s, b1).map((id) => (id === a.id ? a2.id : id));
      const f = fork(s, b1, ids, '7f');
      const cutA = `2:${b2.eventId}`;
      const cutB = `2:${f.batchId}`;
      s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cutA);
      s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cutB);
      const l = buildLedger(s.input([...s.events, a2, ...f.events]));
      expect(statusOf(l, a.id)?.kind).not.toBe('accepted');
      expect(statusOf(l, a2.id)?.kind).not.toBe('accepted');
      expect(statusOf(l, selfBinding.id)).toEqual({ kind: 'accepted' });
      // Both cuts apply; the earlier string is the one shown (rule 4's tie at one n).
      const binding = l.devices.get(s.fx.devices.mumPhone.pubkey)!;
      expect(binding.cuts.map((c) => c.cut)).toEqual([cutA, cutB].sort());
      expect(binding.cut).toBe([cutA, cutB].sort()[0]);
    });

    it('a substitute at a duplicate counter beyond the cut never wins the counter', () => {
      const { s, a, b1, b2 } = stolen();
      s.removeByIdentity('dadPhone', 'mumPhone', 'mum', `2:${b2.eventId}`);
      // The thief signs another fact at A's counter and a longer fork covering it instead of A.
      const a2 = s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'private', { l: lOf(s, a), type: 'entry', item: '53'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'A2' } }, counterOf(a));
      const ids = after(s, b1).map((id) => (id === a.id ? a2.id : id));
      const f = fork(s, b1, ids, '70');
      const l = buildLedger(s.input([...s.events, a2, ...f.events]));
      expect(l.chainFor(s.fx.devices.mumPhone.pubkey, s.fx.people.mum.pubkey)[1]?.eventId).toBe(f.batchId);
      expect(statusOf(l, a.id)).toEqual({ kind: 'accepted' });
      expect(statusOf(l, a2.id)).toEqual({ kind: 'refused', reason: 'duplicate-counter' });
    });

    it('a longer fork does not hide a device removal within its author\'s cut (rule 3 by ancestry)', () => {
      const tab = newDeviceKey(insecureSeededRng('ledger-fork-hide-tab'));
      const old = newDeviceKey(insecureSeededRng('ledger-fork-hide-old'));
      const s = scenario({ tab: { key: tab, owner: 'mum' }, old: { key: old, owner: 'mum' } });
      s.standardFamily();
      // Mum's phone binds her tablet and an old device inside B2, so both stay bound under a cut at B2 or later (rule 5).
      s.bindChild('mumPhone', tab);
      s.bindChild('mumPhone', old);
      s.batch('mumPhone');
      // The phone removes the old device at `0`, carried in its B3; then the tablet removes the phone at B3.
      const removal = s.removeByDevice('mumPhone', old, '0');
      s.batch('mumPhone');
      const [, b2, b3] = mumChain(s) as [Batch, Batch, Batch];
      s.removeByDevice(tab, 'mumPhone', `3:${b3.eventId}`);
      s.batch(tab);
      const honest = buildLedger(s.input());
      expect(honest.devices.get(old.pubkey)).toMatchObject({ cut: '0', by: 'device' });
      // A thief with the phone's key and a live signer forks after B2, with another fact at the removal's counter.
      const x = s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'private', { l: lOf(s, removal), type: 'entry', item: '54'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'thief' } }, counterOf(removal));
      const f = fork(s, b2, after(s, b2).map((id) => (id === removal.id ? x.id : id)), '71');
      const l = buildLedger(s.input([...s.events, x, ...f.events]));
      expect(l.chainFor(s.fx.devices.mumPhone.pubkey, s.fx.people.mum.pubkey)[2]?.eventId).toBe(f.batchId);
      expect(l.devices.get(s.fx.devices.mumPhone.pubkey)?.cut).toBe(`3:${b3.eventId}`);
      expect(statusOf(l, removal.id)).toEqual({ kind: 'accepted' });
      expect(l.facts.get(removal.id)?.batchN).toBe(3);
      expect(l.devices.get(old.pubkey)).toMatchObject({ cut: '0', by: 'device' });
      const shuffledL = buildLedger(s.input(shuffled([...s.events, x, ...f.events], 'fork-hide')));
      expect(shuffledL.devices.get(old.pubkey)).toMatchObject({ cut: '0', by: 'device' });
    });
  });

  describe('self-binding anchor (spec 05 §3)', () => {
    type S = ReturnType<typeof scenario>;
    /** A durable copy of record v2: the managing guardian's (Mum's) device, in Mum's family tier, unless told otherwise. */
    const familyFact = (s: S, by: 'mumPhone' | 'dadPhone' = 'mumPhone') =>
      s.fact(by, 'mum', 'family', { type: 'family', item: '27'.repeat(16), op: 'create', set: { record: s.fx.recordEvents[1] } });

    it('is the l of the accepted family fact carrying the named version: above it binds', () => {
      const fresh = newDeviceKey(insecureSeededRng('ledger-anchor-ok'));
      const s = scenario({ fresh: { key: fresh, owner: 'dad' } });
      s.standardFamily();
      familyFact(s);
      s.removeByIdentity(fresh, 'dadPhone', 'dad', '0');
      const bound = s.selfBind(fresh, 2);
      const l = buildLedger(s.input());
      expect(statusOf(l, bound.id)).toEqual({ kind: 'accepted' });
      expect(l.devices.get(fresh.pubkey)?.selfBound).toBe(true);
    });

    it('a family fact that is not accepted does not anchor', () => {
      const fresh = newDeviceKey(insecureSeededRng('ledger-anchor-cut'));
      const s = scenario({ fresh: { key: fresh, owner: 'mum' } });
      s.standardFamily();
      s.removeByIdentity(fresh, 'mumPhone', 'mum', '0');
      const bound = s.selfBind(fresh, 2);
      // Carried by the removed device after its cut: beyond-cut, so not accepted, so no anchor.
      const fam = familyFact(s);
      const l = buildLedger(s.input());
      expect(statusOf(l, fam.id)).toEqual({ kind: 'beyond-cut' });
      expect(statusOf(l, bound.id)).toEqual({ kind: 'accepted' });
    });

    it('a self-binding fact at or below the anchor is refused, and the device stays bound to no one', () => {
      const fresh = newDeviceKey(insecureSeededRng('ledger-anchor-below'));
      const s = scenario({ fresh: { key: fresh, owner: 'dad' } });
      s.standardFamily();
      s.removeByIdentity(fresh, 'dadPhone', 'dad', '0');
      const bound = s.selfBind(fresh, 2);
      familyFact(s);
      const l = buildLedger(s.input());
      expect(l.devices.has(fresh.pubkey)).toBe(false);
      // Binding it makes its fact refused, refusing it unbinds it: the two never settle, so it fails closed (rule 6).
      expect(statusOf(l, bound.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
      expect(l.conflicts.has(fresh.pubkey)).toBe(true);
      // The identity removal it carried still stands.
      expect(l.devices.get(s.fx.devices.dadPhone.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
    });

    it('P4: a child\'s copy of the record does not lower the self-binding anchor', () => {
      const newDad = newDeviceKey(insecureSeededRng('ledger-anchor-p4'));
      const build = (childCopy: boolean) => {
        const s = scenario({ newDad: { key: newDad, owner: 'dad' } });
        s.standardFamily();
        const extra: VerifiedEvent[] = [];
        // A copy of record v2 at a low l, by Sam's phone in Sam's own tier: sequence-accepted, but not a `family` author.
        if (childCopy) {
          extra.push(s.fx.sealWith(s.fx.devices.samPhone, 'sam', 'own', { l: '7', type: 'family', item: '54'.repeat(16), op: 'create', set: { record: s.fx.recordEvents[1] } }, 1));
        }
        s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0');
        // The managing guardian's durable copy of v2 at l = 1000.
        const mumC = s.events.filter((e) => e.pubkey === s.fx.devices.mumPhone.pubkey).length;
        extra.push(s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'family', { l: '1000', type: 'family', item: '55'.repeat(16), op: 'create', set: { record: s.fx.recordEvents[1] } }, mumC + 1));
        // Dad's recovering device binds itself at l = 500, below the managing guardian's copy.
        const sb = s.fx.sealWith(newDad, 'dad', 'family', { l: '500', type: 'device', item: deviceItemId(newDad.pubkey), op: 'create', set: { device: newDad.pubkey, label: 'New', platform: 'web', record_version: 2 } }, 1);
        const t = buildBatchTemplate({ device: newDad.pubkey, n: 1, prev: null, range: [1, 1], factIds: [sb.id], saltHex: '5a'.repeat(16), createdAt: 1 });
        const b = s.fx.signAs('dad', t);
        const bf = s.fx.sealWith(newDad, 'dad', 'family', { l: '501', type: 'batch', item: b.id.slice(0, 32), op: 'create', set: { batch: b } }, 2);
        const l = buildLedger(s.input([...s.events, ...extra, sb, bf]));
        return { status: statusOf(l, sb.id), bound: l.devices.has(newDad.pubkey), copy: childCopy ? statusOf(l, extra[0]!.id) : null };
      };
      const refused = { status: { kind: 'parked', reason: 'binding-conflict' }, bound: false };
      expect(build(false)).toEqual({ ...refused, copy: null });
      // The child's copy is accepted by the ledger, yet it does not lower the anchor.
      expect(build(true)).toEqual({ ...refused, copy: { kind: 'accepted' } });
    });
  });

  describe('settling the facts and bindings together (spec 02 §4 rule 6)', () => {
    const backdated = () => {
      const extra = newDeviceKey(insecureSeededRng('ledger-settle'));
      const s = scenario({ samLaptop: { key: extra, owner: 'sam' } });
      s.standardFamily();
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '28'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } });
      const bind = s.fx.sealWith(s.fx.devices.mumPhone, 'sam', 'own', {
        l: '3', type: 'device', item: deviceItemId(extra.pubkey), op: 'create', set: { device: extra.pubkey, label: 'Laptop', platform: 'web' },
      }, 50);
      const e = s.fx.sealWith(extra, 'sam', 'own', { l: '900', type: 'entry', item: '29'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } }, 1);
      return { s, extra, e, events: [...s.events, bind, e] };
    };

    it('needs a second round when a refused device fact stops binding, and settles within the default cap', () => {
      const { s, extra, e, events } = backdated();
      const l = buildLedger(s.input(events));
      expect(l.conflicts.size).toBe(0);
      expect(statusOf(l, e.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
      expect(l.devices.has(extra.pubkey)).toBe(false);
    });

    it('a cap too low to settle blocks the devices still changing: bound to no one, facts parked binding-conflict', () => {
      const { s, extra, e, events } = backdated();
      const l = buildLedger(s.input(events), { maxRounds: 1 });
      expect(l.conflicts.has(extra.pubkey)).toBe(true);
      expect(l.devices.has(extra.pubkey)).toBe(false);
      expect(statusOf(l, e.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
      // The rest of the family is untouched.
      expect(l.devices.get(s.fx.devices.samPhone.pubkey)?.person).toBe(s.fx.people.sam.pubkey);
      expect(l.conflicts.has(s.fx.devices.samPhone.pubkey)).toBe(false);
    });
  });

  it('E: a blocked device binds nothing, so a device it bound falls away too', () => {
    const d = newDeviceKey(insecureSeededRng('ledger-blocked-d'));
    const e = newDeviceKey(insecureSeededRng('ledger-blocked-e'));
    const s = scenario({ d: { key: d, owner: 'mum' }, e: { key: e, owner: 'mum' } });
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '2a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } });
    s.bindChild('mumPhone', d);
    // A back-dated create of D (l above Mum's phone's binding, below its previous fact): only the ledger refuses it,
    // so D's binding changes between rounds and, with a low cap, D is blocked.
    const back = s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'family', {
      l: '3', type: 'device', item: deviceItemId(d.pubkey), op: 'create', set: { device: d.pubkey, label: 'D', platform: 'web' },
    }, 99);
    const bindE = s.bindChild(d, e);
    const entry = s.fact(e, 'mum', 'private', { type: 'entry', item: '2b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const l = buildLedger(s.input([...s.events, back]), { maxRounds: 1 });
    expect(l.conflicts.has(d.pubkey)).toBe(true);
    expect(statusOf(l, bindE.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
    expect(l.devices.has(e.pubkey)).toBe(false);
    // E was bound before D was blocked and is unbound after it, so it is a conflict too.
    expect(l.conflicts.has(e.pubkey)).toBe(true);
    expect(statusOf(l, entry.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
    expect(l.facts.has(entry.id)).toBe(false);
    // With room to settle, D is bound by the valid create and E through D.
    const settled = buildLedger(s.input([...s.events, back]));
    expect(settled.devices.get(e.pubkey)?.person).toBe(s.fx.people.mum.pubkey);
    expect(statusOf(settled, entry.id)).toEqual({ kind: 'accepted' });
  });

  it('F: a cut that was stable before a device was blocked stays', () => {
    const d = newDeviceKey(insecureSeededRng('ledger-keep-d'));
    const f = newDeviceKey(insecureSeededRng('ledger-keep-f'));
    const s = scenario({ d: { key: d, owner: 'mum' }, f: { key: f, owner: 'mum' } });
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '2c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } });
    s.bindChild('mumPhone', f);
    const entry = s.fact(f, 'mum', 'private', { type: 'entry', item: '2d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    s.bindChild('mumPhone', d);
    const back = s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'family', {
      l: '3', type: 'device', item: deviceItemId(d.pubkey), op: 'create', set: { device: d.pubkey, label: 'D', platform: 'web' },
    }, 99);
    s.removeByDevice(d, f, '0');
    s.batch(d);
    const events = [...s.events, back];
    for (const opts of [{}, { maxRounds: 1 }]) {
      const l = buildLedger(s.input(events), opts);
      expect(l.devices.get(f.pubkey)).toMatchObject({ cut: '0', by: 'device' });
      expect(statusOf(l, entry.id)).toEqual({ kind: 'beyond-cut' });
    }
    // With the low cap D is blocked, and the cut it made is kept.
    expect(buildLedger(s.input(events), { maxRounds: 1 }).conflicts.has(d.pubkey)).toBe(true);
  });

  /** Probe G: D oscillates as in probe E; D creates E in Mum's vault and Dad's phone creates E in Dad's, so E is contested. */
  const probeG = () => {
    const d = newDeviceKey(insecureSeededRng('ledger-unlock-d'));
    const e = newDeviceKey(insecureSeededRng('ledger-unlock-e'));
    const s = scenario({ d: { key: d, owner: 'mum' }, e: { key: e, owner: 'mum' } });
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '2e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } });
    s.bindChild('mumPhone', d);
    const back = s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'family', {
      l: '3', type: 'device', item: deviceItemId(d.pubkey), op: 'create', set: { device: d.pubkey, label: 'D', platform: 'web' },
    }, 99);
    s.bindChild(d, e);
    s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(e.pubkey), op: 'create', set: { device: e.pubkey, label: 'E', platform: 'web' } });
    const entry = s.fact(e, 'dad', 'private', { type: 'entry', item: '2f'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    return { s, d, e, entry, events: [...s.events, back] };
  };

  it('G: blocking a device cannot settle a contest it took part in, so the contested device stays in conflict', () => {
    const { s, e, entry, events } = probeG();
    for (const opts of [{}, { maxRounds: 1 }]) {
      const l = buildLedger(s.input(events), opts);
      expect(l.conflicts.has(e.pubkey)).toBe(true);
      expect(l.devices.has(e.pubkey)).toBe(false);
      expect(statusOf(l, entry.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
      expect(l.facts.has(entry.id)).toBe(false);
    }
  });

  it('builds a ledger for 4 people, 20 devices and 500 facts in reasonable time', () => {
    const extras: Record<string, { key: ReturnType<typeof newDeviceKey>; owner: 'mum' | 'dad' | 'sam' | 'ada' }> = {};
    const owners = ['mum', 'mum', 'mum', 'mum', 'mum', 'mum', 'dad', 'dad', 'dad', 'dad', 'dad', 'sam', 'sam', 'ada', 'ada'] as const;
    owners.forEach((owner, i) => (extras[`x${i}`] = { key: newDeviceKey(insecureSeededRng(`ledger-size-${i}`)), owner }));
    const s = scenario(extras);
    s.standardFamily();
    const keys = Object.values(extras);
    // Guardians' phones bind the extra devices (Mum's phone the children's).
    for (const x of keys) s.bindChild(x.owner === 'dad' ? 'dadPhone' : 'mumPhone', x.key);
    s.batch('mumPhone');
    s.batch('dadPhone');
    const tier = (o: string) => (o === 'sam' || o === 'ada' ? 'own' : 'private');
    let n = 0;
    while (s.events.length < 490) {
      const x = keys[n % keys.length]!;
      s.fact(x.key, x.owner, tier(x.owner), { type: 'entry', item: (n + 0x1000).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `e${n}` } });
      if (++n % 45 === 0) for (const y of keys) s.batch(y.key);
    }
    // A dozen batched device removals of leaf devices by their guardians' phones: each runs rule-5 rebinding trials.
    keys.slice(0, 12).forEach((x) => s.removeByDevice(x.owner === 'dad' ? 'dadPhone' : 'mumPhone', x.key, '0'));
    s.batch('mumPhone');
    s.batch('dadPhone');
    expect(s.events.length).toBeGreaterThanOrEqual(500);
    const t0 = performance.now();
    const l = buildLedger(s.input());
    const ms = performance.now() - t0;
    expect(l.devices.size).toBe(20);
    expect(l.conflicts.size).toBe(0);
    expect([...l.devices.values()].filter((b) => b.cut === '0')).toHaveLength(12);
    expect(ms).toBeLessThan(5000);
    // Sealing and signing the 500 events takes most of the test's time, so it gets a longer timeout than the build.
  }, 60_000);

  describe('a low cap never trusts more than the default (spec 02 §4 rule 6)', () => {
    const entry = (s: ReturnType<typeof scenario>, item: string) =>
      s.fact('samPhone', 'sam', 'own', { type: 'entry', item: item.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    /** Mum's phone binds D validly and with a back-dated create, so D's binding changes between rounds (probes E, F, G). */
    const oscillating = (seed: string, more: Parameters<typeof scenario>[0] = {}) => {
      const d = newDeviceKey(insecureSeededRng(`${seed}-d`));
      const x = newDeviceKey(insecureSeededRng(`${seed}-x`));
      const s = scenario({ d: { key: d, owner: 'mum' }, x: { key: x, owner: 'mum' }, ...more });
      s.standardFamily();
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '30'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } });
      const back = s.fx.sealWith(s.fx.devices.mumPhone, 'mum', 'family', {
        l: '3', type: 'device', item: deviceItemId(d.pubkey), op: 'create', set: { device: d.pubkey, label: 'D', platform: 'web' },
      }, 99);
      return { s, d, x, back };
    };
    const probes: Record<string, () => { s: ReturnType<typeof scenario>; events: ReturnType<typeof scenario>['events'] }> = {
      A: () => {
        const s = scenario();
        s.standardFamily();
        entry(s, '31');
        s.removeByIdentity('samPhone', 'samPhone', 'mum', '0');
        return { s, events: s.events };
      },
      B: () => {
        const s = scenario();
        s.standardFamily();
        entry(s, '32');
        s.removeByIdentity('dadPhone', 'samPhone', 'mum', '0');
        const dadChain = buildLedger(s.input()).chainFor(s.fx.devices.dadPhone.pubkey, s.fx.people.dad.pubkey);
        s.removeByIdentity('mumPhone', 'dadPhone', 'dad', `1:${dadChain[0]!.eventId}`);
        return { s, events: s.events };
      },
      C: () => {
        const s = scenario();
        s.standardFamily();
        s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '33'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
        s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0');
        return { s, events: s.events };
      },
      D: () => {
        const fresh = newDeviceKey(insecureSeededRng('ledger-prop-recovery'));
        const s = scenario({ fresh: { key: fresh, owner: 'mum' } });
        s.standardFamily();
        s.removeByIdentity(fresh, 'mumPhone', 'mum', '0');
        s.selfBind(fresh, 2);
        return { s, events: s.events };
      },
      E: () => {
        const { s, d, x, back } = oscillating('ledger-prop-e');
        s.bindChild('mumPhone', d);
        s.bindChild(d, x);
        s.fact(x, 'mum', 'private', { type: 'entry', item: '34'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
        return { s, events: [...s.events, back] };
      },
      F: () => {
        const { s, d, x, back } = oscillating('ledger-prop-f');
        s.bindChild('mumPhone', x);
        s.fact(x, 'mum', 'private', { type: 'entry', item: '35'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
        s.bindChild('mumPhone', d);
        s.removeByDevice(d, x, '0');
        s.batch(d);
        return { s, events: [...s.events, back] };
      },
      G: () => {
        const { s, events } = probeG();
        return { s, events };
      },
    };
    const cutN = (c: string | null | undefined) => (c === null || c === undefined ? Infinity : cutPosition(c));

    for (const [name, build] of Object.entries(probes)) {
      it(`probe ${name}`, () => {
        const { s, events } = build();
        const def = buildLedger(s.input(events));
        for (const maxRounds of [1, 2]) {
          const low = buildLedger(s.input(events), { maxRounds });
          // Positive control: the checks below run over real bindings and facts, never an empty result.
          expect(low.devices.size, `${name}/${maxRounds}: bindings at the low cap`).toBeGreaterThan(0);
          expect(low.facts.size, `${name}/${maxRounds}: facts at the low cap`).toBeGreaterThan(0);
          for (const [d, b] of low.devices) {
            const at = def.devices.get(d);
            expect(at?.person, `${name}/${maxRounds}: ${d.slice(0, 8)} bound at the default`).toBe(b.person);
            expect(def.conflicts.has(d)).toBe(false);
            expect(cutN(b.cut), `${name}/${maxRounds}: cut of ${d.slice(0, 8)}`).toBeLessThanOrEqual(cutN(at?.cut));
          }
          for (const id of low.facts.keys()) expect(def.status.get(id), `${name}/${maxRounds}: fact ${id.slice(0, 8)}`).toEqual({ kind: 'accepted' });
        }
      });
    }

    it('H: the meet re-runs, so a device bound through one it dropped falls away too', () => {
      const f = newDeviceKey(insecureSeededRng('ledger-prop-h-f'));
      const { s, d, x, back } = oscillating('ledger-prop-h', { f: { key: f, owner: 'mum' } });
      s.bindChild('mumPhone', d);
      // X is created first by D, then by Mum's phone at a higher l: X stays bound in every round, by a changing fact.
      s.bindChild(d, x);
      s.bindChild('mumPhone', x);
      const bindF = s.bindChild(x, f);
      const entry = s.fact(f, 'mum', 'private', { type: 'entry', item: '36'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
      const events = [...s.events, back];
      const low = buildLedger(s.input(events), { maxRounds: 1 });
      expect(low.conflicts.has(x.pubkey)).toBe(true);
      expect(low.conflicts.has(f.pubkey)).toBe(true);
      expect(low.devices.has(f.pubkey)).toBe(false);
      expect(statusOf(low, bindF.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
      expect(statusOf(low, entry.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
      // With room to settle, F binds through X and its entry is accepted.
      const def = buildLedger(s.input(events));
      expect(def.devices.get(f.pubkey)?.person).toBe(s.fx.people.mum.pubkey);
      expect(statusOf(def, entry.id)).toEqual({ kind: 'accepted' });
    });
  });
});

// spec 06 §4 batch row (M1c Decision 10): a closing batch carried by another device of the same person in recovery.
describe('buildLedger: closing batch carrier (spec 06 §4 batch row, 02 §2 case 2)', () => {
  /** Mum's phone with batch 1 and one fact after it; her new device bound to her by recovery. */
  function recovering(seed: string) {
    const fresh = newDeviceKey(insecureSeededRng(seed));
    const s = scenario({ fresh: { key: fresh, owner: 'mum' } });
    s.standardFamily();
    const late = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '61'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after the last batch' } });
    return { s, fresh, late, mum: s.fx.devices.mumPhone.pubkey };
  }

  it('accepts a closing batch carried by the same person\'s recovering device and named by an identity removal\'s cut', () => {
    const { s, fresh, late, mum } = recovering('closing-ok');
    s.selfBind(fresh, 2);
    const close = s.closeBy(fresh, 'mumPhone');
    s.removeByIdentity(fresh, 'mumPhone', 'mum', close.cut);
    const l = buildLedger(s.input());
    expect(statusOf(l, close.fact.id)).toEqual({ kind: 'accepted' });
    expect(l.devices.get(mum)).toMatchObject({ by: 'identity', cut: close.cut });
    expect(cutPosition(close.cut)).toBe(2);
    expect(l.facts.get(late.id)?.batchN).toBe(2);
    expect(l.chainFor(mum, s.fx.people.mum.pubkey).map((b) => b.n)).toEqual([1, 2]);
    expect(l.devices.get(fresh.pubkey)).toMatchObject({ selfBound: true, person: s.fx.people.mum.pubkey });
    // Order-independent: every receiver settles the same way (spec 02 §4 rule 6).
    for (const seed of ['a', 'b', 'c']) {
      const again = buildLedger(s.input(shuffled(s.events, seed)));
      expect([...again.status.entries()].sort()).toEqual([...l.status.entries()].sort());
    }
  });

  it('binds an old device that never had a batch through the closing batch that first covers its device fact', () => {
    const fresh = newDeviceKey(insecureSeededRng('closing-unbatched'));
    const s = scenario({ fresh: { key: fresh, owner: 'mum' } });
    const mum = s.fx.devices.mumPhone.pubkey;
    s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(mum), op: 'create', set: { device: mum, label: 'Phone', platform: 'web', record_version: 1 } });
    const e = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '62'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'never batched' } });
    expect(statusOf(buildLedger(s.input()), e.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
    s.selfBind(fresh, 2);
    const close = s.closeBy(fresh, 'mumPhone');
    s.removeByIdentity(fresh, 'mumPhone', 'mum', close.cut);
    const l = buildLedger(s.input());
    expect(cutPosition(close.cut)).toBe(1);
    expect(l.devices.get(mum)).toMatchObject({ selfBound: true, by: 'identity', cut: close.cut });
    expect(l.facts.get(e.id)?.batchN).toBe(1);
    expect(statusOf(l, close.fact.id)).toEqual({ kind: 'accepted' });
  });

  it('refuses one carried by another person\'s device', () => {
    const { s, late, mum } = recovering('closing-other-person');
    const close = s.closeBy('dadPhone', 'mumPhone');
    s.removeByIdentity('dadPhone', 'mumPhone', 'mum', close.cut);
    const l = buildLedger(s.input());
    expect(statusOf(l, close.fact.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
    expect(l.devices.get(mum)).toMatchObject({ by: 'identity', cut: close.cut });
    // The named batch isn't held, so position 2 on is beyond the cut.
    expect(statusOf(l, late.id)).toEqual({ kind: 'beyond-cut' });
    expect(l.chainFor(mum, s.fx.people.mum.pubkey)).toHaveLength(1);
  });

  it('refuses one that no identity removal names (none at all, or one naming another batch)', () => {
    const { s, fresh, late } = recovering('closing-unnamed');
    s.selfBind(fresh, 2);
    const close = s.closeBy(fresh, 'mumPhone');
    expect(statusOf(buildLedger(s.input()), close.fact.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
    const b1 = buildLedger(s.input()).chainFor(s.fx.devices.mumPhone.pubkey, s.fx.people.mum.pubkey)[0]!;
    s.removeByIdentity(fresh, 'mumPhone', 'mum', `1:${b1.eventId}`);
    const l = buildLedger(s.input());
    expect(statusOf(l, close.fact.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
    expect(statusOf(l, late.id)).toEqual({ kind: 'beyond-cut' });
  });

  it('a removal\'s cut signed by an identity not entitled to the person does not name it', () => {
    const { s, fresh } = recovering('closing-wrong-signer');
    s.selfBind(fresh, 2);
    const close = s.closeBy(fresh, 'mumPhone');
    s.removeByIdentity(fresh, 'mumPhone', 'dad', close.cut);
    expect(statusOf(buildLedger(s.input()), close.fact.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
  });

  it('drops one carried by the same person\'s device but beyond another applying cut', () => {
    const { s, fresh, late, mum } = recovering('closing-beyond');
    s.selfBind(fresh, 2);
    const b1 = buildLedger(s.input()).chainFor(mum, s.fx.people.mum.pubkey)[0]!;
    const close = s.closeBy(fresh, 'mumPhone');
    s.removeByIdentity(fresh, 'mumPhone', 'mum', close.cut);
    s.removeByIdentity(fresh, 'mumPhone', 'mum', `1:${b1.eventId}`);
    const l = buildLedger(s.input());
    expect(statusOf(l, close.fact.id)).toEqual({ kind: 'beyond-cut' });
    expect(l.devices.get(mum)?.cuts.map((c) => c.cut)).toEqual([`1:${b1.eventId}`, close.cut]);
    expect(statusOf(l, late.id)).toEqual({ kind: 'beyond-cut' });
  });

  // spec 02 §2 "Closing batches are chained", 02 §4 (a cut names that batch and its ancestry): the cut names the last, the earlier ones count as its ancestors.
  it('accepts chained closing batches when the removal\'s cut names only the last, and keeps every fact they cover', () => {
    const { s, fresh, late, mum } = recovering('closing-chain');
    s.selfBind(fresh, 2);
    const first = s.closeBy(fresh, 'mumPhone');
    const late2 = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '64'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'covered by the second' } });
    const second = s.closeBy(fresh, 'mumPhone');
    s.removeByIdentity(fresh, 'mumPhone', 'mum', second.cut);
    const l = buildLedger(s.input());
    expect(statusOf(l, first.fact.id)).toEqual({ kind: 'accepted' });
    expect(statusOf(l, second.fact.id)).toEqual({ kind: 'accepted' });
    expect(l.chainFor(mum, s.fx.people.mum.pubkey).map((b) => b.n)).toEqual([1, 2, 3]);
    expect(l.devices.get(mum)).toMatchObject({ by: 'identity', cut: second.cut });
    expect(l.facts.get(late.id)?.batchN).toBe(2);
    expect(l.facts.get(late2.id)?.batchN).toBe(3);
    for (const seed of ['a', 'b', 'c']) {
      const again = buildLedger(s.input(shuffled(s.events, seed)));
      expect([...again.status.entries()].sort()).toEqual([...l.status.entries()].sort());
    }
  });

  it('a closing batch after the named one, or one not on its prev path, is not an ancestor and is refused', () => {
    const { s, fresh } = recovering('closing-chain-descendant');
    s.selfBind(fresh, 2);
    const first = s.closeBy(fresh, 'mumPhone');
    s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '65'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after the named batch' } });
    const second = s.closeBy(fresh, 'mumPhone');
    s.removeByIdentity(fresh, 'mumPhone', 'mum', first.cut);
    const l = buildLedger(s.input());
    expect(statusOf(l, first.fact.id)).toEqual({ kind: 'accepted' });
    expect(statusOf(l, second.fact.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
  });

  // spec 06 §4 batch row: for a child's device the carrier may be a device of a guardian with a 4465 link from that child, who signs the batch.
  describe('a child device\'s closing batch', () => {
    function childRecovering(seed: string, owner: 'mum' | 'dad' = 'mum', family: Parameters<typeof scenario>[1] = {}) {
      const fresh = newDeviceKey(insecureSeededRng(seed));
      const s = scenario({ fresh: { key: fresh, owner } }, family);
      s.standardFamily();
      const late = s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: '66'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'child fact after its last batch' } });
      s.selfBind(fresh, 2);
      // The recovering guardian's own old phone is closed and removed first, which is what binds the new device (spec 02 §2 case 2).
      const old = owner === 'mum' ? 'mumPhone' : 'dadPhone';
      const closeOld = s.closeBy(fresh, old, { signer: owner });
      s.removeByIdentity(fresh, old, owner, closeOld.cut);
      return { s, fresh, late, tablet: s.fx.devices.tabletSam.pubkey, sam: s.fx.people.sam.pubkey };
    }

    it('is accepted when a linked guardian\'s device carries it and that guardian signed it', () => {
      const { s, fresh, late, tablet, sam } = childRecovering('child-close-ok');
      const close = s.closeBy(fresh, 'tabletSam', { signer: 'mum' });
      s.removeByIdentity(fresh, 'tabletSam', 'mum', close.cut);
      const l = buildLedger(s.input());
      expect(statusOf(l, close.fact.id)).toEqual({ kind: 'accepted' });
      expect(l.chainFor(tablet, sam).map((b) => b.n)).toEqual([1]);
      expect(l.devices.get(tablet)).toMatchObject({ by: 'identity', cut: close.cut });
      expect(l.facts.get(late.id)?.batchN).toBe(1);
    });

    it('is refused when another adult\'s device carries it, even a linked one (the signer must be the carrier\'s guardian)', () => {
      const { s, late, tablet } = childRecovering('child-close-other-adult');
      const close = s.closeBy('dadPhone', 'tabletSam', { signer: 'mum' });
      s.removeByIdentity('dadPhone', 'tabletSam', 'mum', close.cut);
      const l = buildLedger(s.input());
      expect(statusOf(l, close.fact.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
      expect(l.devices.get(tablet)).toMatchObject({ by: 'identity' });
      expect(statusOf(l, late.id)).toEqual({ kind: 'beyond-cut' });
    });

    it('is refused when it is carried by, and signed by, a guardian with no link from the child', () => {
      const { s, fresh, late } = childRecovering('child-close-unlinked', 'dad', { noLink: [['sam', 'dad']] });
      const close = s.closeBy(fresh, 'tabletSam', { signer: 'dad' });
      s.removeByIdentity(fresh, 'tabletSam', 'dad', close.cut);
      const l = buildLedger(s.input());
      expect(statusOf(l, close.fact.id)).toEqual({ kind: 'refused', reason: 'batch-not-own-chain' });
      expect(statusOf(l, late.id)).not.toEqual({ kind: 'beyond-cut' });
      expect(l.devices.get(s.fx.devices.tabletSam.pubkey)?.by).not.toBe('identity');
    });
  });

  it('keeps the batch-fact bound: a carried batch more than one past the chain is refused batch-too-far', () => {
    const { s, fresh, late } = recovering('closing-too-far');
    s.selfBind(fresh, 2);
    const close = s.closeBy(fresh, 'mumPhone', { n: 3 });
    s.removeByIdentity(fresh, 'mumPhone', 'mum', close.cut);
    const l = buildLedger(s.input());
    expect(statusOf(l, close.fact.id)).toEqual({ kind: 'refused', reason: 'batch-too-far' });
    expect(statusOf(l, late.id)).toEqual({ kind: 'beyond-cut' });
    // Taken out before the loop, it is no part of the carrier's counters or sequence: the carrier's later fact stands.
    const after = s.fact(fresh, 'mum', 'family', { type: 'entry', item: '63'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'next' } });
    expect(statusOf(buildLedger(s.input()), after.id)).toEqual({ kind: 'accepted' });
  });
});

// spec 05 §7 "The barrier follows its cause": erased facts still count as predecessors, so erasing changes no verdict.
describe('erased facts as phantom predecessors (spec 05 §7)', () => {
  const JUMP = 2n ** 32n;
  function farAhead() {
    const s = scenario();
    s.standardFamily();
    const dad = s.fx.devices.dadPhone;
    const mine = [...buildLedger(s.input()).facts.values()].filter((f) => f.author === dad.pubkey);
    const c = Math.max(...mine.map((f) => f.counter));
    const L = mine.map((f) => BigInt(f.l)).reduce((a, b) => (a > b ? a : b));
    const entry = (item: string, l: bigint, counter: number, text = 'x') =>
      s.fx.sealWith(dad, 'dad', 'family', { l: l.toString(), type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text } }, counter);
    const c5 = entry('40'.repeat(16), L + JUMP, c + 1);
    const c6 = entry('41'.repeat(16), L + 10n, c + 2);
    const phantom = { id: c5.id, author: dad.pubkey, c: c + 1, l: (L + JUMP).toString() };
    return { s, c, L, entry, c5, c6, phantom };
  }

  it('c=5 far ahead and c=6 lower: c=6 gets the same verdict whether c=5 is held or erased', () => {
    const { s, c5, c6, phantom } = farAhead();
    const base = s.input();
    const held = buildLedger({ ...base, events: [...base.events, c5, c6] });
    expect(statusOf(held, c5.id)).toEqual({ kind: 'accepted' });
    expect(statusOf(held, c6.id)).toEqual({ kind: 'refused', reason: 'sequence:not-increasing' });
    const erased = buildLedger({ ...base, events: [...base.events, c6], erased: [phantom] });
    expect(statusOf(erased, c6.id)).toEqual(statusOf(held, c6.id));
    // The phantom takes no status and is never folded.
    expect(erased.status.has(c5.id)).toBe(false);
    expect(erased.facts.has(c5.id)).toBe(false);
    // Without the phantom, c=6 would be judged against c=4 and accepted: the drift the rule prevents.
    expect(statusOf(buildLedger({ ...base, events: [...base.events, c6] }), c6.id)).toEqual({ kind: 'accepted' });
  });

  it('a substitute for an erased c=5 gets the same verdict as next to the held original', () => {
    const { s, c, L, entry, c5, phantom } = farAhead();
    const base = s.input();
    const verdicts: unknown[] = [];
    for (let i = 0; i < 6; i++) {
      const sub = entry((0x50 + i).toString(16).repeat(16), L + 5n, c + 1, `sub${i}`);
      const held = buildLedger({ ...base, events: [...base.events, c5, sub] });
      const erased = buildLedger({ ...base, events: [...base.events, sub], erased: [phantom] });
      expect(statusOf(erased, sub.id)).toEqual(statusOf(held, sub.id));
      verdicts.push(statusOf(erased, sub.id));
    }
    // Some substitutes sort below the original and win; the others lose to it, held or erased.
    expect(verdicts).toContainEqual({ kind: 'refused', reason: 'duplicate-counter' });
    expect(verdicts).toContainEqual({ kind: 'accepted' });
  });

  it('a phantom whose id is still held counts once, as the held fact', () => {
    const { s, c5, c6, phantom } = farAhead();
    const base = s.input();
    const both = buildLedger({ ...base, events: [...base.events, c5, c6], erased: [phantom] });
    expect(statusOf(both, c5.id)).toEqual({ kind: 'accepted' });
    expect(statusOf(both, c6.id)).toEqual({ kind: 'refused', reason: 'sequence:not-increasing' });
  });
});
