/**
 * Trial 19 "can't send new keys" (2026-11-23): a signed family-record edit left the Sync panel's keys line at `cannot-send` when no key rotation was
 * outstanding, because the epoch lane refused this device's unsent wrap of the older record head as `invalid-local-state`. The lane now refuses it as
 * `superseded` (as the record lane does), which the publisher treats as dead and the line reads as nothing owed. Real Core (synthetic keys, in-memory
 * store), real wrap publisher, fake transport. The controls pin what must not change: a genuinely unsent current-head wrap is still offered, and an
 * old-head wrap is never sent, retired or rewritten.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { fakeClock } from '../../../test/fake-signer/clock';
import { prepareWrapOriginFixture } from '../../../test/fixtures/wrap-origin';
import type { AttemptOutcome, ReservedAttempt } from '../core/sync/outbox';
import type { VerifiedEvent } from '../core/events/event';
import { newDeviceKey } from '../core/events/fact-event';
import { deviceItemId } from '../core/facts/fields';
import { epochId, rootFingerprint } from '../core/keys/vault';
import { insecureSeededRng } from '../core/ports';
import { rootKeyName } from '../core/keys/keyring';
import type { SessionOutbox } from '../core/sync/outbox-session';
import { hasRemovedDevice, keysWaitingFor, type KeysWaiting } from './keys-waiting';
import { familyFact } from './records';
import { pendingRotations } from './tier-rotation';
import { createWrapPublisher } from './wrap-publisher';

const NOW = 1800000000;
const KEYS_UNPROVABLE_CURRENT_HEAD: KeysWaiting = 'cannot-send';
const fixtures: Awaited<ReturnType<typeof prepareWrapOriginFixture>>[] = [];
afterEach(async () => { for (const h of fixtures.splice(0)) await h.close(); });

type Tuple = Record<string, unknown> & { head: string; recipientDevice: string; chunkIndex: number };

/**
 * Mum's phone (the managing guardian) with her `family` tier at e1, e2 and Dad's phone bound. The fixture stages one owner-family epoch wrap to Dad's
 * phone under record v2 (head N) with an empty receipt map, exactly as `ensureFamilyEpochFanout` writes it. Then, with `cut`: Dad bound a tablet and
 * removed it (batched, so the removal is in effect), and Mum's vault config already answers that removal (e2 `removed: [tablet]`), so no rotation is owed.
 */
async function family(options: { cut: boolean }) {
  // One clock for the Core, which writes the receipts' retry times, and the publisher, which waits for them.
  const clock = fakeClock(NOW * 1000), h = await prepareWrapOriginFixture({ count: 2, clock }); fixtures.push(h);
  const s = h.s, mum = s.fx.vaults.mum, port = h.core.outbox() as SessionOutbox;
  const endpoint = (await port.read()).configuration.relays[0]!.id;
  const oldWrap = h.epochRow.id, headN = h.head;
  const tablet = newDeviceKey(insecureSeededRng('keys-waiting-after-edit-dad-tablet'));
  if (options.cut) {
    const bound = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'create', set: { device: tablet.pubkey, label: 'Device', platform: 'web' } });
    const boundBatch = s.batch('dadPhone');
    const removal = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
    const removalBatch = s.batch('dadPhone');
    // The rotation that answered the removal (tier-rotation.ts `answered`): the epoch listing the removed device in `removed`, in the config item that
    // production writes and `answered` reads (item = vault id; the fixture's own config uses item 81…81, and Core takes the first config by item key).
    // Same epoch set, so the fixture wrap's inventory is unchanged (the baseline asserts it still proves).
    const answer = s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: mum.vaultId, op: 'create', set: { vault: mum.vaultId, roots: {}, tiers: { [mum.tiers.family!]: { name: 'family', epochs: [
      { id: epochId(1, mum.root), root_fp: rootFingerprint(mum.root) }, { id: epochId(2, mum.root), root_fp: rootFingerprint(mum.root), removed: [tablet.pubkey] }] } } } });
    const received = await h.core.receive([bound, boundBatch, removal, removalBatch, answer]);
    expect(received.dropped).toEqual([]);
    for (const event of [bound, removal, answer]) expect(h.core.snapshot()!.ledger.status.get(event.id), event.id).toEqual({ kind: 'accepted' });
  }
  // The family item's carriers as this device's own first run and earlier edits saved them (app/records.ts `familyFact`), so a later edit is an `edit`.
  for (const record of h.s.fx.recordEvents) {
    const saved = await h.core.saveMany([familyFact(record)], { expectedRecord: headN });
    expect(saved, `carrier v${JSON.parse(record.content).version}`).toMatchObject({ ok: true });
  }
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(headN);
  /** A signed name edit by the managing guardian (app/family.ts `editMember` → child-profile.ts `signAndSaveVersion`: `saveMany([familyFact(ev)], { expectedRecord })`). */
  async function editName(name: string): Promise<VerifiedEvent> {
    const snap = h.core.snapshot()!, base = snap.ledger.record, prev = JSON.parse(h.s.fx.recordEvents.at(-1)!.content);
    const content = { ...prev, version: base.version + 1, guardians: prev.guardians.map((g: { pubkey: string }) => g.pubkey === mum.owner ? { ...g, name } : g) };
    const next = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) });
    expect(await h.core.saveMany([familyFact(next)], { expectedRecord: base.eventId })).toMatchObject({ ok: true });
    expect(h.core.snapshot()!.ledger.record.eventId).toBe(next.id);
    return next;
  }
  const tuples = async (): Promise<Tuple[]> => (await h.opened('epoch-fanout:p1:')).map(value => value.value.tuple as Tuple);
  const lane = (expectedRecord: string, wrapId = oldWrap) => port.inspectEpochPublication({ expectedRecord, wrapId, endpoint });
  const queue = async (wrapId = oldWrap) => (await h.store.outbox()).find(row => row.ref === wrapId);
  /** One publisher as the publish lane's lifecycle makes one (a new one per record and per return), with a transport answering `answer`. */
  // No outbox driver runs here. Facts this device saved (the record carriers) would otherwise hold every wrap back ("facts first"), so they are reported
  // through the publisher's own `deferred` port as held by the driver, as the lifecycle does for facts that are not due.
  let heldFacts: ReservedAttempt[] = [];
  const holdFacts = async () => { const read = await port.read();
    heldFacts = read.rows.filter(row => row.source.kind !== 'blocked').flatMap(row => read.configuration.relays.map(relay => ({ key: { type: row.row.type, ref: row.row.ref } as ReservedAttempt['key'], endpoint: relay.id }))); };
  /** Every epoch-lane preparation the publisher makes, with the lane's answer (the publisher reads the real lane through `wrapPublication()`). */
  const epochPrepares: { wrapId: string; kind: string; reason?: string }[] = [], stagings: string[] = [];
  /** Wraps whose epoch-lane answer the test replaces with a refusal (a proof held by what this device has not caught up with, which this fixture cannot raise by itself). */
  const forced = new Map<string, string>();
  const spied: typeof h.core = Object.create(h.core, {
    ensureFamilyEpochFanout: { value: async (options: Parameters<typeof h.core.ensureFamilyEpochFanout>[0]) => { const result = await h.core.ensureFamilyEpochFanout(options);
      stagings.push(result.kind === 'refused' ? 'refused:' + result.reason : result.kind); return result; } },
    ensureChildEpochFanout: { value: async (options: Parameters<typeof h.core.ensureChildEpochFanout>[0]) => { const result = await h.core.ensureChildEpochFanout(options);
      stagings.push('child:' + (result.kind === 'refused' ? 'refused:' + result.reason : result.kind) + (('failed' in result && result.failed?.length) ? ':failed=' + result.failed.join(',') : '')); return result; } },
    wrapPublication: { value: () => { const real = h.core.wrapPublication();
    return { ...real, prepareEpochPublication: async (options: Parameters<typeof real.prepareEpochPublication>[0]) => {
      const reason = forced.get(options.wrapId), result = reason === undefined ? await real.prepareEpochPublication(options) : { kind: 'refused' as const, reason: reason as never };
      epochPrepares.push({ wrapId: options.wrapId, kind: result.kind, ...(result.kind === 'refused' ? { reason: result.reason } : {}) }); return result; } }; } } });
  function publisher(answer: AttemptOutcome) {
    const waiting: (KeysWaiting | null)[] = [], errors: unknown[] = [], sent: string[] = [];
    const p = createWrapPublisher({ core: spied, live: () => true, clock, timers: clock, startDelayMs: 0, onError: error => { errors.push(error); },
      keysWaiting: why => { waiting.push(why); }, deferred: () => heldFacts,
      transport: { beginFactPublication: input => { if (input.payload.kind === 'event') sent.push(input.payload.eventId);
        return { result: Promise.resolve(answer), settled: Promise.resolve() }; } } });
    const run = async () => { await holdFacts(); p.trigger(); await p.settled(); for (let i = 0; i < 20; i++) { await new Promise(yes => setTimeout(yes, 2)); await p.settled(); } };
    return { p, run, waiting, errors, sent };
  }
  /** The old wrap's local rows as stored: its queue row and its sealed epoch intent and proof (the evidence the rotation rule and later staging read). */
  const rows = async (wrapId = oldWrap) => {
    const proofs = await h.opened('epoch-fanout:p1:'), proof = proofs.find(value => value.value.wrapId === wrapId)!, names = [proof.name, proof.value.intentName as string];
    return JSON.stringify({ queue: await queue(wrapId), event: (await h.store.events()).find(row => row.id === wrapId),
      meta: Object.fromEntries(await Promise.all(names.map(async name => [name, await h.store.meta(name)]))) });
  };
  return { h, s, mum, port, endpoint, oldWrap, headN, tablet, editName, tuples, lane, queue, clock, publisher, epochPrepares, stagings, forced, rows };
}

describe('keys line after a signed family-record edit (trial 19 diagnosis, section B)', () => {
  it('baseline before the edit: past answered cut, nothing owed, the head-N epoch wrap proves, and the line is clear', async () => {
    const f = await family({ cut: true }), snap = f.h.core.snapshot()!;
    expect(hasRemovedDevice(snap)).toBe(true);
    expect(snap.ledger.devices.get(f.tablet.pubkey)!.cut).not.toBeNull();
    expect(pendingRotations(snap, f.mum.owner, () => true)).toEqual([]);
    expect(await f.lane(f.headN)).toMatchObject({ kind: 'current-epoch-evidence', recordId: f.headN, wrapId: f.oldWrap });
    expect(await f.h.core.ensureFamilyEpochFanout({ expectedRecord: f.headN, maxWraps: 8 })).toMatchObject({ kind: 'unchanged', existing: 1, remaining: 0 });
    // Offline: the wrap is tried and not sent, so its receipt stays short of `ok`.
    const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
    expect(offline.waiting.length).toBeGreaterThan(0);
    expect(offline.waiting.every(value => value === null)).toBe(true);
    expect(offline.errors).toEqual([]);
    expect(offline.sent).toContain(f.oldWrap);
    expect((await f.queue())!.relays[f.endpoint]?.state).not.toBe('ok');
  });

  it('an unsent head-N epoch wrap, then a name edit: the old wrap is superseded and the line stays clear, on every pass and every new publisher', async () => {
    const f = await family({ cut: true });
    const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
    expect(offline.waiting.at(-1)).toBeNull();
    expect(offline.sent).toContain(f.oldWrap);
    // An `unavailable` attempt writes no receipt: the row is as staged (`relays: {}`), the same as a wrap never tried.
    expect((await f.queue())!.relays).toEqual({});
    // The record's copies are for two devices and two identities. This transport sends nothing to an identity (that takes a connection of its own, 05 §5), so those stay unsent.
    const devices = new Set(Object.values(f.s.fx.devices).map(device => device.pubkey)), forDevice = (row: { wire: string }) => devices.has((JSON.parse(row.wire) as { tags: string[][] }).tags[0]![1]!);
    const recordWrap = f.h.recordRows.find(forDevice)!.id, unsent = f.h.recordRows.filter(row => !forDevice(row)).map(row => row.id); expect(unsent).toHaveLength(2);

    const next = await f.editName('Mummy');
    // The epoch lane calls this device's old-head wrap `superseded`. The older record version's own copy still goes out: the newest is taken in only after it (05 §5).
    expect(await f.lane(next.id)).toEqual({ kind: 'refused', reason: 'superseded' });
    expect(await f.port.inspectRecordPublication({ expectedRecord: next.id, wrapId: recordWrap, endpoint: f.endpoint })).toMatchObject({ kind: 'current-record-evidence', wrapId: recordWrap });
    expect(pendingRotations(f.h.core.snapshot()!, f.mum.owner, () => true)).toEqual([]);

    const online = f.publisher({ kind: 'accepted' }); await online.run();
    // Staging under head N+1 succeeded and reported nothing: the warning is not from the staging feed.
    expect(online.errors).toEqual([]);
    expect(await f.h.core.ensureFamilyEpochFanout({ expectedRecord: next.id, maxWraps: 8 })).toMatchObject({ kind: 'unchanged', remaining: 0 });
    // The new-head wrap to the same recipient and chunk carries the same epochs; its tuple differs from the old one in `head` and in `inventoryDigest`, which
    // hashes `plan.head` (epoch-fanout-inventory.ts digest), and in nothing else. It was sent and accepted.
    const all = await f.tuples(), old = all.find(t => t.head === f.headN)!, fresh = all.find(t => t.head === next.id)!;
    expect(all).toHaveLength(2);
    expect(old && fresh).toBeTruthy();
    expect(fresh.inventoryDigest).not.toBe(old.inventoryDigest);
    expect({ ...fresh, head: f.headN, inventoryDigest: old.inventoryDigest }).toEqual(old);
    const freshWrap = (await f.h.opened('epoch-fanout:p1:')).find(value => (value.value.tuple as Tuple).head === next.id)!.value.wrapId as string;
    expect(online.sent).toContain(freshWrap);
    expect((await f.queue(freshWrap))!.relays[f.endpoint]?.state).toBe('ok');
    expect(online.sent).not.toContain(f.oldWrap);
    // Dad's phone has the keys, and the line says nothing is owed.
    expect(online.waiting.at(-1)).toBeNull();

    // Still clear after time passes (601 s, past the 600 s dead-retry) on the same publisher.
    await f.clock.advance(601_000); await online.run();
    expect(online.waiting.at(-1)).toBeNull();
    online.p.stop();
    // And on a new publisher (the lifecycle makes one per record and per return). The old epoch wrap stays queued and unsent: epoch wraps are never retired.
    const again = f.publisher({ kind: 'accepted' }); await again.run(); again.p.stop();
    expect(again.waiting.at(-1)).toBeNull();
    expect(await f.queue()).toBeDefined();
    expect((await f.queue())!.relays[f.endpoint]?.state).not.toBe('ok');
    expect(again.sent).not.toContain(f.oldWrap);
    // The record lane's old-head wrap was sent and is retired, one not sent yet stays (05 §5); the epoch lane's was not retired.
    expect(online.sent.concat(offline.sent)).toContain(recordWrap); expect(await f.queue(recordWrap)).toBeUndefined(); for (const id of unsent) expect(await f.queue(id)).toBeDefined();
    expect(again.errors).toEqual([]);
  });

  it('variant: a head-N wrap with a retrying receipt (relay error) stays clear after the edit, also once its retry time comes due', async () => {
    const f = await family({ cut: true });
    const failing = f.publisher({ kind: 'error', code: 'connection' }); await failing.run();
    // The relay is passed over for the rest of a run once a wrap found it down (spec 05 §5), and the next run starts with the wrap after that one: this wrap's turn comes.
    for (let i = 0; i < 4 && !failing.sent.includes(f.oldWrap); i++) { await f.clock.advance(6_000); await failing.run(); }
    failing.p.stop(); expect(failing.sent).toContain(f.oldWrap);
    const receipt = (await f.queue())!.relays[f.endpoint]!;
    expect(receipt.state).not.toBe('ok');
    expect(receipt.nextAt).toBeGreaterThan(f.clock.nowSeconds());
    await f.editName('Mummy');
    const online = f.publisher({ kind: 'accepted' }); await online.run();
    expect(online.sent).not.toContain(f.oldWrap);
    expect(online.waiting.at(-1)).toBeNull();
    await f.clock.advance((receipt.nextAt! - f.clock.nowSeconds() + 1) * 1000); await online.run(); online.p.stop();
    expect(online.sent).not.toContain(f.oldWrap);
    expect(online.waiting.at(-1)).toBeNull();
    expect(online.errors).toEqual([]);
  });

  it('control: the same edit after the head-N wrap was accepted by the relay leaves the line clear', async () => {
    const f = await family({ cut: true });
    const before = f.publisher({ kind: 'accepted' }); await before.run(); before.p.stop();
    expect(before.sent).toContain(f.oldWrap);
    expect((await f.queue())!.relays[f.endpoint]?.state).toBe('ok');
    const next = await f.editName('Mummy');
    // The lane would still refuse it, but a wrap with an `ok` receipt is never offered again.
    expect(await f.lane(next.id)).toEqual({ kind: 'refused', reason: 'superseded' });
    const after = f.publisher({ kind: 'accepted' }); await after.run(); after.p.stop();
    expect(after.sent).not.toContain(f.oldWrap);
    expect(after.waiting.length).toBeGreaterThan(0);
    expect(after.waiting.at(-1)).toBeNull();
    expect(after.errors).toEqual([]);
  });

  it('control: with no removed device in the ledger the same unsent old-head wrap is refused just the same, but the line is gated off', async () => {
    const f = await family({ cut: false });
    expect(hasRemovedDevice(f.h.core.snapshot()!)).toBe(false);
    const next = await f.editName('Mummy');
    expect(await f.lane(next.id)).toEqual({ kind: 'refused', reason: 'superseded' });
    const after = f.publisher({ kind: 'accepted' }); await after.run(); after.p.stop();
    expect(after.sent).not.toContain(f.oldWrap);
    expect(after.waiting.at(-1)).toBeNull();
  });

  // An old-head epoch wrap whose keys a new-head wrap has already delivered is superseded, not "can't send".
  it('after the edit, no false `cannot-send` while nothing is outstanding, also on a brand-new publisher and after the retry time', async () => {
    const f = await family({ cut: true });
    const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
    await f.editName('Mummy');
    const online = f.publisher({ kind: 'accepted' }); await online.run();
    expect(online.waiting.at(-1)).toBeNull();
    await f.clock.advance(601_000); await online.run(); online.p.stop();
    expect(online.waiting.at(-1)).toBeNull();
    const fresh = f.publisher({ kind: 'accepted' }); await fresh.run(); fresh.p.stop();
    expect(fresh.waiting.length).toBeGreaterThan(0);
    expect(fresh.waiting.at(-1)).toBeNull();
  });

  // The fix must not hide a real undelivered key: the NEW head's wrap is judged exactly as before.
  it('a new-head wrap the relay refuses is still offered (the line stays null, as for any relay answer), while the old-head wrap is superseded', async () => {
    const f = await family({ cut: true });
    const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
    const next = await f.editName('Mummy');
    const refusing = f.publisher({ kind: 'refused', note: 'relay refused' }); await refusing.run(); refusing.p.stop();
    const all = await f.h.opened('epoch-fanout:p1:');
    const freshWrap = all.find(value => (value.value.tuple as Tuple).head === next.id)!.value.wrapId as string;
    // The current-head wrap is offered, and the relay's refusal leaves a receipt that is not `ok`: Dad's phone does NOT have these keys.
    expect(refusing.sent).toContain(freshWrap);
    expect(refusing.sent).not.toContain(f.oldWrap);
    expect((await f.queue(freshWrap))!.relays[f.endpoint]?.state).not.toBe('ok');
    expect(refusing.errors).toEqual([]);
    // Finding: the panel state is `null` here, and it is `null` without the edit and without this change too (the next test): `keysWaiting` reports only what a
    // staging or a lane's refusal says (a store that cannot prove or send, or keys not yet held), never a relay's answer to a wrap the lane let through.
    expect(refusing.waiting.at(-1)).toBeNull();
    expect(f.epochPrepares.filter(value => value.wrapId === freshWrap).every(value => value.kind === 'ready')).toBe(true);
  });

  it('control for the finding: without any edit, a head-N wrap the relay refuses gives the same `null` line (no change of this fix is involved)', async () => {
    const f = await family({ cut: true });
    const refusing = f.publisher({ kind: 'refused', note: 'relay refused' }); await refusing.run(); refusing.p.stop();
    expect(refusing.sent).toContain(f.oldWrap);
    expect((await f.queue())!.relays[f.endpoint]?.state).toBe('refused');
    expect(refusing.waiting.length).toBeGreaterThan(0);
    expect(refusing.waiting.at(-1)).toBeNull();
  });

  it('does not hide a real unsendable current-head wrap: after the edit the old wrap is superseded but the refusal of the head-N+1 wrap by the lane still reports `cannot-send`', async () => {
    const f = await family({ cut: true }), v = f.mum;
    const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
    const next = await f.editName('Mummy');
    expect(await f.h.core.ensureFamilyEpochFanout({ expectedRecord: next.id, maxWraps: 8 })).toMatchObject({ kind: 'committed' });
    const freshWrap = (await f.h.opened('epoch-fanout:p1:')).find(value => (value.value.tuple as Tuple).head === next.id)!.value.wrapId as string;
    expect(await f.lane(next.id, freshWrap)).toMatchObject({ kind: 'current-epoch-evidence' });
    // Its keys can no longer be proved (this device's root is gone from the store): the current-head wrap is refused, the old-head wrap is still superseded.
    await f.h.keys.delete(rootKeyName(v.vaultId, rootFingerprint(v.root)));
    expect(await f.lane(next.id, freshWrap)).toEqual({ kind: 'refused', reason: 'invalid-local-state' });
    expect(await f.lane(next.id)).toEqual({ kind: 'refused', reason: 'superseded' });
    f.epochPrepares.length = 0; f.stagings.length = 0;
    const online = f.publisher({ kind: 'accepted' }); await online.run(); online.p.stop();
    expect(online.waiting.at(-1)).not.toBeNull();
    expect(online.waiting.at(-1)).toBe(KEYS_UNPROVABLE_CURRENT_HEAD);
    expect(online.sent).not.toContain(freshWrap);
    expect(online.sent).not.toContain(f.oldWrap);
    // Which source raises it: the lane. Staging's own answers never say `cannot-send` here (`unchanged`, or `no-root`, which says nothing), while the
    // lane refuses the current-head wrap `invalid-local-state` (`cannot-send`) and the old-head wrap `superseded` (nothing). So `cannot-send` is the lane's.
    expect(f.stagings.length).toBeGreaterThan(0);
    expect(f.stagings.some(value => value.startsWith('child:'))).toBe(true);
    expect(f.stagings.every(value => !/invalid-local-state|scope-too-large/.test(value))).toBe(true);
    expect(f.epochPrepares.filter(value => value.wrapId === freshWrap)).toEqual([{ wrapId: freshWrap, kind: 'refused', reason: 'invalid-local-state' }]);
    expect(f.epochPrepares.filter(value => value.wrapId === f.oldWrap).every(value => value.kind === 'refused' && value.reason === 'superseded')).toBe(true);
    // The pair: the same staging answers (same broken store), but the lane's answer for the current-head wrap is replaced by `retry-not-due` (it says nothing about the
    // keys). The line is then not `cannot-send`, so it was the lane's `invalid-local-state` that raised it, not staging.
    f.forced.set(freshWrap, 'retry-not-due'); f.epochPrepares.length = 0; f.stagings.length = 0;
    const paired = f.publisher({ kind: 'accepted' }); await paired.run(); paired.p.stop();
    expect(f.stagings.length).toBeGreaterThan(0);
    expect(f.stagings.every(value => !/invalid-local-state|scope-too-large/.test(value))).toBe(true);
    const looked = f.epochPrepares.filter(value => value.wrapId === freshWrap);
    expect(looked.length).toBeGreaterThan(0);
    expect(looked.every(value => value.kind === 'refused' && value.reason === 'retry-not-due')).toBe(true);
    expect(paired.waiting.length).toBeGreaterThan(0);
    expect(paired.waiting.at(-1)).not.toBe('cannot-send');
  });

  it('an edit made while the old wrap was refused as not caught up: once the lane answers `superseded` the earlier `keys waiting` answer is cleared', async () => {
    const f = await family({ cut: true });
    const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
    await f.editName('Mummy');
    // Catching up (the proof is held, so every epoch wrap answers `state-not-ready`, the old-head one included): the line says `catching-up`.
    f.forced.set(f.oldWrap, 'state-not-ready');
    const online = f.publisher({ kind: 'accepted' }); await online.run();
    expect(f.epochPrepares.filter(value => value.wrapId === f.oldWrap).at(-1)).toEqual({ wrapId: f.oldWrap, kind: 'refused', reason: 'state-not-ready' });
    expect(online.waiting.at(-1)).toBe('catching-up');
    // Caught up, with no change of basis (a fact arriving does not change it): past the 600 s dead window the lane answers `superseded` for the old wrap.
    f.forced.delete(f.oldWrap);
    await f.clock.advance(601_000); await online.run(); online.p.stop();
    expect(f.epochPrepares.filter(value => value.wrapId === f.oldWrap).at(-1)).toEqual({ wrapId: f.oldWrap, kind: 'refused', reason: 'superseded' });
    expect(online.waiting.at(-1)).toBeNull();
    expect(online.sent).not.toContain(f.oldWrap);
    expect(online.errors).toEqual([]);
  });

  it('publisher level: the lane\'s `superseded` reaches the publisher, the old wrap is not re-attempted in a tight loop, and its proof, intent and queue rows are unchanged', async () => {
    const f = await family({ cut: true });
    const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
    await f.editName('Mummy');
    const before = await f.rows();
    f.epochPrepares.length = 0;
    const online = f.publisher({ kind: 'accepted' });
    const old = () => f.epochPrepares.filter(value => value.wrapId === f.oldWrap);
    // Three passes inside the dead-retry window.
    await online.run(); await online.run(); await online.run();
    expect(old().length).toBeGreaterThan(0);
    expect(old().every(value => value.kind === 'refused' && value.reason === 'superseded')).toBe(true);
    expect(old()).toHaveLength(1);
    expect(online.sent).not.toContain(f.oldWrap);
    expect(online.waiting.at(-1)).toBeNull();
    // Past one 600 s retry time: one more look, again `superseded`, and no more than that however often it is triggered.
    await f.clock.advance(601_000); await online.run(); await online.run(); await online.run(); online.p.stop();
    expect(old()).toHaveLength(2);
    expect(old().every(value => value.kind === 'refused' && value.reason === 'superseded')).toBe(true);
    expect(online.sent).not.toContain(f.oldWrap);
    expect(online.waiting.at(-1)).toBeNull();
    expect(online.errors).toEqual([]);
    // Byte for byte: the queue row, the wrap's event row and its sealed epoch intent and proof are as they were.
    expect(await f.rows()).toBe(before);
  });
});
