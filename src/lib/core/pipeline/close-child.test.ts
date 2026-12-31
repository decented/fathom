import { describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { KIND_BATCH } from '../batches/batch';
import { createSignQueue, type QueueItem, type SignQueue } from '../batches/sign-queue';
import { KIND_DEVICE_REMOVAL } from '../bindings/bindings';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { writeExport } from '../export/export';
import { restore } from '../export/restore';
import { readSealedMeta } from '../keys/meta-seal';
import { buildRootLock } from '../keys/root-lock';
import { type Clock, type EventTemplate, type IdentitySigner, inProcessLocks, insecureSeededRng, memoryKeyStore, memoryKV } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { type EventRow, META } from '../store/store';
import { recover, recoveryQueueIds } from './recover';

// A linked guardian closes a child's device while the child goes on writing (spec 02 §2 "Closing batches are chained", 03 §3, 15 §3 "A child profile whose key the guardian doesn't hold").

// Each test restores a whole export (hundreds of signatures and decryptions); give them room on a loaded machine.
vi.setConfig({ testTimeout: 60_000 });

const NOW = 1_800_000_000;
const FAM = '27'.repeat(16);
const rowOf = (ev: VerifiedEvent): EventRow => {
  const t = readFactTags(ev);
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored: false, storedAt: 0 };
};
const never = (): Promise<never> => new Promise(() => undefined);
const unavailable = (): Error => Object.assign(new Error('asleep'), { name: 'SignerUnavailable' });

/** Mum's new device, bound, holding `first` entries of Sam's tablet that no batch covers. Sam's tablet goes on writing in `s`. */
async function world(first = 2) {
  const s = scenario();
  s.standardFamily();
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
  let entries = 0;
  const write = (): VerifiedEvent => s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: (++entries).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `sam ${entries}` } });
  const early = Array.from({ length: first }, write);
  const rng = insecureSeededRng('close-child');
  let now = NOW;
  const clock: Clock = { nowSeconds: () => now };
  const mum = s.fx.people.mum;
  const locks = Object.values(s.fx.vaults).map((v) => buildRootLock({ device: s.fx.devices.mumPhone, recipient: mum.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
  const src = memoryStore();
  await src.commit({ events: { put: [...s.events, ...locks].map(rowOf) } });
  const file = await writeExport({ keyStore: memoryKeyStore(), store: src, device: s.fx.devices.mumPhone, person: mum.pubkey, record: s.fx.record, app: 'fathom-test', rng, clock });
  const store = memoryStore(), keyStore = memoryKeyStore(), device = newDeviceKey(rng);
  const fathom = await openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng, device, person: mum.pubkey, signer: null });
  const awake = fakeSigner({ key: mum.key });
  expect((await restore({ file, signer: awake, fathom, store, anchor: mum.pubkey, familyId: s.fx.familyId, keyStore })).ok).toBe(true);
  expect((await recover(fathom, { signer: awake, replaces: [s.fx.devices.mumPhone.pubkey] })).ok).toBe(true);

  const tablet = s.fx.devices.tabletSam.pubkey, sam = s.fx.people.sam.pubkey;
  /** Everything the signer was asked, in order. `answer` decides; by default it signs. */
  const asked: EventTemplate[] = [];
  const sign = (t: EventTemplate) => signDeterministic(t, mum.key.secretKey);
  const signer: IdentitySigner & { answer: (t: EventTemplate) => ReturnType<IdentitySigner['signEvent']> } = { ...awake, answer: async (t) => sign(t), signEvent: (t) => { asked.push(t); return signer.answer(t); } };
  const take = async (...e: VerifiedEvent[]): Promise<void> => void (await fathom.receive(e.map((x) => JSON.parse(wireJson(x)) as unknown)));
  const queued = async (): Promise<Record<string, QueueItem>> => {
    const all = Object.values(JSON.parse((await readSealedMeta(store, keyStore, META.signQueue)) ?? '{}') as Record<string, string>).map((x) => JSON.parse(x) as QueueItem);
    return Object.fromEntries(all.map((i) => [i.id, i]));
  };
  return {
    s, fathom, signer, asked, sign, take, queued, write, early, tablet, sam,
    ids: { remove: recoveryQueueIds.remove(tablet), close: (k = 0) => recoveryQueueIds.close(tablet, k) },
    /** The child writes one entry and it reaches the guardian. */
    arrive: async () => { const e = write(); await take(e); return e; },
    close: (opts?: Parameters<typeof fathom.closeChildDevice>[2]) => fathom.closeChildDevice(signer, tablet, opts),
    status: (e: VerifiedEvent) => fathom.snapshot()!.ledger.status.get(e.id)?.kind,
    removed: () => fathom.snapshot()!.ledger.devices.get(tablet)!.by === 'identity',
    chain: () => fathom.snapshot()!.ledger.chainFor(tablet, sam),
    later: (sec: number) => void (now += sec),
  };
}

describe('closing a child\'s device while the child goes on writing', () => {
  it('what the child writes while the signer has not answered is closed over too, and what was asked first is kept', async () => {
    const w = await world();
    w.signer.answer = async () => { throw unavailable(); };
    expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' });
    const before = await w.queued();
    const late = await w.arrive();
    expect(w.status(late)).toBe('accepted');
    w.signer.answer = async (t) => w.sign(t);
    w.later(600);
    // The batch asked for first is kept, so this round's answers don't cover the later entry: nothing is saved, and the next round closes over it.
    expect(await w.close()).toEqual({ ok: false, reason: 'more-to-close' });
    expect(await w.close()).toMatchObject({ ok: true, batches: 2 });
    for (const e of [...w.early, late]) expect(w.status(e)).toBe('accepted');
    expect(w.removed()).toBe(true);
    // The first closing batch is the one that was asked for: only the removal was made again.
    const closes = w.asked.filter((t) => t.kind === KIND_BATCH);
    expect(closes[0]).toEqual(before[w.ids.close()]!.template);
    expect(new Set(closes.map((t) => JSON.stringify(t))).size).toBe(2);
    expect(await w.queued()).toEqual({});
  });

  it('puts no more on the signer\'s screen while it sleeps, however often the child writes', async () => {
    const w = await world();
    w.signer.answer = async () => { throw unavailable(); };
    const late: VerifiedEvent[] = [];
    for (let i = 0; i < 5; i++) { expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' }); late.push(await w.arrive()); w.later(30); }
    expect(Object.keys(await w.queued()).sort()).toEqual([w.ids.close(), w.ids.remove].sort());
    expect(new Set(w.asked.map((t) => JSON.stringify(t))).size).toBe(2);
    w.signer.answer = async (t) => w.sign(t);
    w.later(600);
    expect(await w.close()).toEqual({ ok: false, reason: 'more-to-close' });
    expect(await w.close()).toMatchObject({ ok: true, batches: 2 });
    for (const e of [...w.early, ...late]) expect(w.status(e)).toBe('accepted');
  });

  it('puts no more on the signer\'s screen while only the removal waits for it', async () => {
    const w = await world();
    w.signer.answer = async (t) => { if (t.kind === KIND_DEVICE_REMOVAL) throw unavailable(); return w.sign(t); };
    for (let i = 0; i < 5; i++) { expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' }); await w.arrive(); w.later(30); }
    expect(new Set(w.asked.map((t) => JSON.stringify(t))).size).toBe(2);
    w.signer.answer = async (t) => w.sign(t);
    w.later(600);
    expect(await w.close()).toEqual({ ok: false, reason: 'more-to-close' });
    expect(await w.close()).toMatchObject({ ok: true, batches: 2 });
  });

  it('a removal that is already signed when more arrives is not used: a new one is asked for at the new cut', async () => {
    const w = await world();
    // The removal is answered; the closing batch is not.
    const signed: string[] = [];
    w.signer.answer = async (t) => { if (t.kind === KIND_BATCH) throw unavailable(); const e = w.sign(t); signed.push(e.id); return e; };
    expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect((await w.queued())[w.ids.remove]!.state).toBe('signed');
    const late = await w.arrive();
    w.signer.answer = async (t) => w.sign(t);
    w.later(600);
    expect(await w.close()).toEqual({ ok: false, reason: 'more-to-close' });
    expect(await w.close()).toMatchObject({ ok: true });
    expect(w.status(late)).toBe('accepted');
    const saved = w.fathom.snapshot()!.ledger.facts;
    expect(signed).toHaveLength(1);
    expect(JSON.stringify([...saved.values()].map((f) => f.content))).not.toContain(signed[0]);
  });

  it('more that arrives as the signer answers stops the save, and the next round covers it: each round closes over more, and it ends when the child stops', async () => {
    const w = await world();
    const written: VerifiedEvent[] = [];
    let rounds = 0;
    w.signer.answer = async (t) => {
      if (t.kind === KIND_DEVICE_REMOVAL && rounds < 3) { rounds++; written.push(await w.arrive()); }
      return w.sign(t);
    };
    for (let i = 1; i <= 3; i++) {
      // The signer has just answered, so this is not "waiting for the signer".
      expect(await w.close()).toEqual({ ok: false, reason: 'more-to-close' });
      expect(w.removed()).toBe(false);
      const q = await w.queued();
      expect(Object.keys(q).filter((id) => id.includes(':close')).map((id) => q[id]!.state)).toEqual(Array<string>(i).fill('signed'));
    }
    expect(await w.close()).toMatchObject({ ok: true, batches: 4 });
    for (const e of [...w.early, ...written]) expect(w.status(e)).toBe('accepted');
    // Nothing signed was asked for twice.
    expect(w.asked.filter((t) => t.kind === KIND_BATCH)).toHaveLength(4);
  });

  it('a signature that comes back late for a removal that was given up is never used', async () => {
    const w = await world();
    let answerFirst!: () => void;
    const held = new Promise<void>((r) => (answerFirst = r));
    let firstRemoval: string | null = null, asking!: () => void;
    const asked = new Promise<void>((r) => (asking = r));
    w.signer.answer = async (t) => {
      const e = w.sign(t);
      if (t.kind === KIND_DEVICE_REMOVAL && firstRemoval === null) { firstRemoval = e.id; asking(); await held; }
      return e;
    };
    const first = w.close();
    await asked;
    const late = await w.arrive();
    const second = w.close();
    answerFirst();
    expect(await first).toMatchObject({ ok: false });
    const r = await second;
    expect(r.ok ? r : await w.close()).toMatchObject({ ok: true });
    expect(w.status(late)).toBe('accepted');
    expect(JSON.stringify([...w.fathom.snapshot()!.ledger.facts.values()].map((f) => f.content))).not.toContain(firstRemoval);
  });

  it('work the person agreed to lose is not waited for: the removal ends with the first answer, however much the child writes', async () => {
    const w = await world();
    w.signer.answer = async () => { throw unavailable(); };
    expect(await w.close({ dropLater: true })).toEqual({ ok: false, reason: 'waiting-for-signer' });
    const late = await w.arrive();
    const during: VerifiedEvent[] = [];
    w.signer.answer = async (t) => { if (t.kind === KIND_DEVICE_REMOVAL) during.push(await w.arrive()); return w.sign(t); };
    w.later(600);
    expect(await w.close({ dropLater: true })).toMatchObject({ ok: true, batches: 1 });
    for (const e of w.early) expect(w.status(e)).toBe('accepted');
    for (const e of [late, ...during]) expect(w.status(e)).toBe('beyond-cut');
    expect(w.asked.filter((t) => t.kind === KIND_DEVICE_REMOVAL).map((t) => JSON.stringify(t)).filter((t, i, a) => a.indexOf(t) === i)).toHaveLength(1);
  });

  it('a refused request is not asked again because the child wrote more, only when the person asks; then everything is covered', async () => {
    const w = await world();
    w.signer.answer = async (t) => { if (t.kind === KIND_DEVICE_REMOVAL) throw Object.assign(new Error('no'), { name: 'SignerRejected' }); return w.sign(t); };
    expect(await w.close()).toEqual({ ok: false, reason: 'signer-refused' });
    const late = await w.arrive();
    w.signer.answer = async (t) => w.sign(t);
    const asks = w.asked.length;
    w.later(600);
    expect(await w.close()).toEqual({ ok: false, reason: 'signer-refused' });
    expect(w.asked).toHaveLength(asks);
    await w.fathom.retryRefusedSigning(w.signer);
    expect(await w.close()).toMatchObject({ ok: true });
    expect(w.status(late)).toBe('accepted');
  });

  it('a fact past a hole in the counters cannot be closed over, so it does not make the removal be asked for again and again', async () => {
    const w = await world();
    w.signer.answer = async () => { throw unavailable(); };
    expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' });
    const before = await w.queued();
    const lost = w.write(), past = w.write();
    await w.take(past);
    for (let i = 0; i < 3; i++) {
      w.later(600);
      expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' });
      expect(Object.fromEntries(Object.entries(await w.queued()).map(([id, x]) => [id, x.template]))).toEqual(Object.fromEntries(Object.entries(before).map(([id, x]) => [id, x.template])));
    }
    // Once the hole is filled both are covered.
    await w.take(lost);
    w.signer.answer = async (t) => w.sign(t);
    w.later(600);
    expect(await w.close()).toEqual({ ok: false, reason: 'more-to-close' });
    expect(await w.close()).toMatchObject({ ok: true, batches: 2 });
    for (const e of [lost, past]) expect(w.status(e)).toBe('accepted');
  });

  it('a removal queued with nothing to close is made again when the device\'s own batches go past its cut', async () => {
    const w = await world(0);
    w.signer.answer = async () => { throw unavailable(); };
    expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect(Object.keys(await w.queued())).toEqual([w.ids.remove]);
    // The child writes, and another guardian on this device confirms it as the child's own next batch.
    const late = w.write();
    await w.take(late, w.s.batch('tabletSam', 'mum'));
    expect(w.chain()).toHaveLength(1);
    w.signer.answer = async (t) => w.sign(t);
    w.later(600);
    // The removal asked for first is answered, but its cut is behind by now: it is not stored.
    expect(await w.close()).toEqual({ ok: false, reason: 'more-to-close' });
    expect(await w.close()).toMatchObject({ ok: true, cut: `1:${w.chain()[0]!.eventId}` });
    expect(w.status(late)).toBe('accepted');
  });

  it('a removal that was stored before the app stopped stands: what is written after it is past its cut, and nothing more is asked', async () => {
    const w = await world();
    const r = await w.close();
    expect(r).toMatchObject({ ok: true });
    const asks = w.asked.length;
    const late = await w.arrive();
    expect(await w.close()).toEqual({ ok: true, cut: r.ok ? r.cut : '', batches: 0 });
    expect(w.asked).toHaveLength(asks);
    for (const e of w.early) expect(w.status(e)).toBe('accepted');
    expect(w.status(late)).not.toBe('accepted');
  });
});

describe('closing before a child\'s phone is cut (spec 02 §4)', () => {
  it('the last look covers all that is held as it begins, and is not put off by what the phone writes while the signer is asked', async () => {
    const w = await world();
    w.signer.answer = async () => { throw unavailable(); };
    expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' });
    const held = await w.arrive(), during: VerifiedEvent[] = [];
    w.signer.answer = async (t) => { if (t.kind === KIND_DEVICE_REMOVAL) during.push(await w.arrive()); return w.sign(t); };
    w.later(600);
    // The batch asked for first is kept and doesn't cover what came after it, so the last look asks for one more, and for the removal at that one.
    await w.fathom.forgetClosing(w.signer, w.tablet, 'removal'); expect(Object.keys(await w.queued())).toEqual([w.ids.close()]);
    expect(await w.close({ dropLater: true })).toMatchObject({ ok: true, batches: 2 });
    for (const e of [...w.early, held]) expect(w.status(e)).toBe('accepted');
    expect(during.length).toBeGreaterThan(0); expect(w.status(during.at(-1)!)).toBe('beyond-cut');
  });

  it('given up, nothing of it is asked for or stored any more, signed or not', async () => {
    const w = await world();
    w.signer.answer = async (t) => { if (t.kind === KIND_DEVICE_REMOVAL) throw unavailable(); return w.sign(t); };
    expect(await w.close()).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect(Object.keys(await w.queued())).toHaveLength(2);
    const asked = w.asked.length;
    await w.fathom.forgetClosing(w.signer, w.tablet, 'all');
    expect(await w.queued()).toEqual({}); expect(w.asked).toHaveLength(asked); expect(w.chain()).toEqual([]); expect(w.fathom.snapshot()!.ledger.devices.get(w.tablet)!.cut).toBeNull();
    // It can be begun again.
    w.signer.answer = async (t) => w.sign(t); w.later(600);
    expect(await w.close()).toMatchObject({ ok: true }); for (const e of w.early) expect(w.status(e)).toBe('accepted');
  });

  it.each(['the same', 'more'])('two parents close it at the same time, the other one over %s: what both held stays, and nothing more is cut than what only one of them held', async (what) => {
    const w = await world();
    expect(await w.close()).toMatchObject({ ok: true, batches: 1 });
    const only = what === 'more' ? w.write() : null, { fact, cut } = w.s.closeBy('dadPhone', 'tabletSam', { signer: 'dad' }), removal = w.s.removeByIdentity('dadPhone', 'tabletSam', 'dad', cut), own = w.s.removeByDevice('dadPhone', 'tabletSam', cut);
    await w.take(...(only ? [only] : []), fact, removal, own);
    expect(w.fathom.snapshot()!.ledger.devices.get(w.tablet)!.cuts.map((c) => c.cut).filter((c, i, a) => a.indexOf(c) === i)).toHaveLength(2);
    for (const e of w.early) expect(w.status(e)).toBe('accepted');
    if (only) expect(w.status(only)).toBe('beyond-cut');
  });
});

describe('an answer for a request that was replaced', () => {
  const template = (cut: string): EventTemplate => ({ kind: KIND_DEVICE_REMOVAL, created_at: NOW, tags: [['p', 'ab'.repeat(32)], ['cut', cut], ['app', 'fathom']], content: '' });
  it.each(['signed', 'refused'] as const)('%s late, it does not answer the request that took its id', async (how) => {
    const key = newDeviceKey(insecureSeededRng('late-answer'));
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    const kv = memoryKV();
    const clock: Clock = { nowSeconds: () => NOW };
    const make = (signEvent: IdentitySigner['signEvent']): SignQueue => createSignQueue({ kv, clock, signer: { pubkey: key.pubkey, signEvent, nip44: { encrypt: never, decrypt: never } } });
    const old = make(async (t) => { await held; if (how === 'refused') throw Object.assign(new Error('no'), { name: 'SignerRejected' }); return signDeterministic(t, key.secretKey); });
    await old.enqueue('remove', 'Remove', template('0'));
    const drained = old.drain();
    await vi.waitFor(async () => expect((await old.get('remove'))!.state).toBe('requested'));
    const next = make(async (t) => signDeterministic(t, key.secretKey));
    await next.forget('remove');
    await next.enqueue('remove', 'Remove', template('1:' + 'cd'.repeat(32)));
    answer();
    await drained;
    expect(await next.get('remove')).toMatchObject({ state: 'waiting', signed: null });
    await next.drain();
    expect((await next.get('remove'))!.signed!.tags).toEqual(template('1:' + 'cd'.repeat(32)).tags);
  });
});
