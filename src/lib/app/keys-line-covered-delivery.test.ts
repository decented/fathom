/**
 * Keys line, part 2 (R1 and R1-P) at the publisher: a device removal and its rotation under the SAME record version, while this device's earlier delivery to
 * Dad's phone was unsent. The fresh delivery carries the full current key set; the earlier one is covered by it and answers `superseded`, so the Sync panel's
 * keys line never says `cannot-send`. R1-P: when the staging round that stages the fresh delivery is cut short (`busy`), the earlier delivery is proved before
 * its replacement exists (`invalid-local-state`); once staging completes under the same basis, the publisher forgets that answer and proves it again on that
 * pass, so nothing false is reported. Real Core (synthetic keys, in-memory store), real wrap publisher, fake transport and clock.
 */
import { afterEach, expect, it } from 'vitest';
import { fakeClock } from '../../../test/fake-signer/clock';
import { prepareWrapOriginFixture } from '../../../test/fixtures/wrap-origin';
import type { AttemptOutcome, ReservedAttempt } from '../core/sync/outbox';
import { newDeviceKey } from '../core/events/fact-event';
import { deviceItemId } from '../core/facts/fields';
import { epochId, rootFingerprint } from '../core/keys/vault';
import { insecureSeededRng } from '../core/ports';
import type { SessionOutbox } from '../core/sync/outbox-session';
import { hasRemovedDevice, type KeysWaiting } from './keys-waiting';
import { familyFact } from './records';
import { createWrapPublisher } from './wrap-publisher';
import { boundDevicesKey, wrapBasis } from './wrap-router';

const NOW = 1800000000;
const fixtures: Awaited<ReturnType<typeof prepareWrapOriginFixture>>[] = [];
afterEach(async () => { for (const h of fixtures.splice(0)) await h.close(); });

async function family() {
  const h = await prepareWrapOriginFixture({ count: 1 }); fixtures.push(h);
  const s = h.s, mum = s.fx.vaults.mum, port = h.core.outbox() as SessionOutbox;
  const endpoint = (await port.read()).configuration.relays[0]!.id, oldWrap = h.epochRow.id, headN = h.head;
  // The family item's carriers as this device's own first run saved them (app/records.ts `familyFact`).
  for (const record of h.s.fx.recordEvents) expect(await h.core.saveMany([familyFact(record)], { expectedRecord: headN }), `carrier v${JSON.parse(record.content).version}`).toMatchObject({ ok: true });
  const clock = fakeClock(NOW * 1000);
  // No outbox driver runs here: facts this device saved are reported through the publisher's `deferred` port as held, so they never hold the wraps back.
  let heldFacts: ReservedAttempt[] = [];
  const holdFacts = async () => { const read = await port.read();
    heldFacts = read.rows.filter(row => row.source.kind !== 'blocked').flatMap(row => read.configuration.relays.map(relay => ({ key: { type: row.row.type, ref: row.row.ref } as ReservedAttempt['key'], endpoint: relay.id }))); };
  const epochPrepares: { wrapId: string; kind: string; reason?: string }[] = [], recordPrepares: { wrapId: string; kind: string; reason?: string }[] = [];
  const recordRefused = new Set<string>();
  /** Staging answers the test replaces, in order (a round cut short), before the real staging runs again. */
  const cutShort: string[] = [];
  const spied: typeof h.core = Object.create(h.core, {
    ensureFamilyEpochFanout: { value: async (options: Parameters<typeof h.core.ensureFamilyEpochFanout>[0]) => {
      const reason = cutShort.shift();
      return reason === undefined ? h.core.ensureFamilyEpochFanout(options) : { kind: 'refused' as const, reason: reason as never };
    } },
    wrapPublication: { value: () => { const real = h.core.wrapPublication();
      return { ...real, prepareEpochPublication: async (options: Parameters<typeof real.prepareEpochPublication>[0]) => {
        const result = await real.prepareEpochPublication(options);
        epochPrepares.push({ wrapId: options.wrapId, kind: result.kind, ...(result.kind === 'refused' ? { reason: result.reason } : {}) }); return result; },
      prepareRecordPublication: async (options: Parameters<typeof real.prepareRecordPublication>[0]) => {
        // A wrap the test marks refused by the record lane (a dead mark another lane sets).
        const result = recordRefused.has(options.wrapId) ? { kind: 'refused' as const, reason: 'invalid-local-state' as const } : await real.prepareRecordPublication(options);
        recordPrepares.push({ wrapId: options.wrapId, kind: result.kind, ...(result.kind === 'refused' ? { reason: result.reason } : {}) }); return result; } }; } } });
  function publisher(answer: AttemptOutcome) {
    const waiting: (KeysWaiting | null)[] = [], errors: unknown[] = [], sent: string[] = [];
    const p = createWrapPublisher({ core: spied, live: () => true, clock, timers: clock, startDelayMs: 0, onError: error => { errors.push(error); },
      keysWaiting: why => { waiting.push(why); }, deferred: () => heldFacts,
      transport: { beginFactPublication: input => { if (input.payload.kind === 'event') sent.push(input.payload.eventId);
        return { result: Promise.resolve(answer), settled: Promise.resolve() }; } } });
    const run = async () => { await holdFacts(); p.trigger(); await p.settled(); for (let i = 0; i < 20; i++) { await new Promise(yes => setTimeout(yes, 2)); await p.settled(); } };
    return { p, run, waiting, errors, sent };
  }
  /** Dad binds and removes a tablet (batched); Mum's phone answers with the rotation (her config adds e2 with `removed: [tablet]`). Same record version. */
  async function removalThenRotation() {
    const tablet = newDeviceKey(insecureSeededRng('covered-delivery-app-tablet'));
    const bound = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'create', set: { device: tablet.pubkey, label: 'Device', platform: 'web' } });
    const boundBatch = s.batch('dadPhone');
    const removal = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(tablet.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
    const removalBatch = s.batch('dadPhone');
    const rotation = s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'edit', set: { tiers: { [mum.tiers.family!]: { name: 'family', epochs: [
      { id: epochId(1, mum.root), root_fp: rootFingerprint(mum.root) }, { id: epochId(2, mum.root), root_fp: rootFingerprint(mum.root), removed: [tablet.pubkey] }] } } } });
    expect((await h.core.receive([bound, boundBatch, removal, removalBatch, rotation])).dropped).toEqual([]);
    for (const event of [bound, removal, rotation]) expect(h.core.snapshot()!.ledger.status.get(event.id), event.id).toEqual({ kind: 'accepted' });
    expect(hasRemovedDevice(h.core.snapshot()!)).toBe(true);
    expect(h.core.snapshot()!.ledger.record.eventId).toBe(headN);
  }
  /** Dad binds one more device (batched): only the device bindings change, not the record, key access or any vault config. */
  async function bindDevice(seed: string) {
    const added = newDeviceKey(insecureSeededRng(seed));
    const bound = s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(added.pubkey), op: 'create', set: { device: added.pubkey, label: 'Device', platform: 'web' } });
    const boundBatch = s.batch('dadPhone');
    const before = h.core.snapshot()!;
    expect((await h.core.receive([bound, boundBatch])).dropped).toEqual([]);
    const after = h.core.snapshot()!;
    expect(after.ledger.status.get(bound.id)).toEqual({ kind: 'accepted' });
    expect(after.ledger.devices.get(added.pubkey)!.cut).toBeNull();
    expect(wrapBasis(after, h.core.keyAccessRevision)).toBe(wrapBasis(before, h.core.keyAccessRevision));
    expect(boundDevicesKey(after)).not.toEqual(boundDevicesKey(before));
    return added.pubkey;
  }
  const queue = async (wrapId: string) => (await h.store.outbox()).find(row => row.ref === wrapId);
  const freshWrap = async () => (await h.opened('epoch-fanout:p1:')).map(value => value.value).find(value => value.wrapId !== oldWrap) as { wrapId: string; tuple: { epochs: string[]; head: string } } | undefined;
  /** This device's staged epoch deliveries to `recipient` other than the earlier one. */
  const freshTo = async (recipient: string) => (await h.opened('epoch-fanout:p1:')).map(value => value.value as { wrapId: string; tuple: { epochs: string[]; head: string; recipientDevice: string } })
    .filter(value => value.wrapId !== oldWrap && value.tuple.recipientDevice === recipient);
  return { h, mum, endpoint, oldWrap, headN, clock, publisher, epochPrepares, recordPrepares, recordRefused, cutShort, removalThenRotation, bindDevice, queue, freshWrap, freshTo };
}

it('rotation, same record version: the earlier unsent delivery is `superseded`, the new delivery is accepted, and the keys line is never `cannot-send`', async () => {
  const f = await family();
  const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
  expect(offline.sent).toContain(f.oldWrap);
  expect((await f.queue(f.oldWrap))!.relays).toEqual({});
  await f.removalThenRotation();
  f.epochPrepares.length = 0;
  const online = f.publisher({ kind: 'accepted' }); await online.run();
  const fresh = (await f.freshWrap())!;
  expect(fresh.tuple.epochs).toEqual([epochId(1, f.mum.root), epochId(2, f.mum.root)]);
  expect(fresh.tuple.head).toBe(f.headN);
  expect(online.sent).toContain(fresh.wrapId);
  expect((await f.queue(fresh.wrapId))!.relays[f.endpoint]?.state).toBe('ok');
  expect(online.sent).not.toContain(f.oldWrap);
  const old = f.epochPrepares.filter(value => value.wrapId === f.oldWrap);
  expect(old.length).toBeGreaterThan(0);
  expect(old.every(value => value.kind === 'refused' && value.reason === 'superseded')).toBe(true);
  expect(online.waiting.length).toBeGreaterThan(0);
  expect(online.waiting.filter(value => value !== null)).toEqual([]);
  // Past the 600 s dead retry: proved again, again `superseded`, still nothing reported.
  await f.clock.advance(601_000); await online.run(); online.p.stop();
  expect(f.epochPrepares.filter(value => value.wrapId === f.oldWrap).every(value => value.reason === 'superseded')).toBe(true);
  expect(online.sent).not.toContain(f.oldWrap);
  expect(online.waiting.filter(value => value !== null)).toEqual([]);
  expect(online.errors).toEqual([]);
});

it('R1-P: staging cut short after the rotation, then completed under the same basis: the earlier delivery is proved again on that pass and no `cannot-send` is reported', async () => {
  const f = await family();
  const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
  await f.removalThenRotation();
  f.epochPrepares.length = 0;
  // The first staging round of the family epochs is cut short (`busy`: the snapshot moved under it), so no replacement exists on that pass.
  f.cutShort.push('busy');
  const online = f.publisher({ kind: 'accepted' }); await online.run();
  expect(f.cutShort).toEqual([]);
  expect(await f.freshWrap()).toBeUndefined();
  const old = () => f.epochPrepares.filter(value => value.wrapId === f.oldWrap).map(value => value.reason ?? value.kind);
  // Proved before its replacement exists: today's answer, which the publisher holds (dead mark and keys answer) but does not report yet.
  expect(old()).toEqual(['invalid-local-state']);
  // The staging hold (5 s) passes, well inside the 600 s dead retry: staging completes and stages the fresh delivery.
  await f.clock.advance(6_000); await online.run(); online.p.stop();
  const fresh = (await f.freshWrap())!;
  expect(fresh.tuple.epochs).toEqual([epochId(1, f.mum.root), epochId(2, f.mum.root)]);
  expect(online.sent).toContain(fresh.wrapId);
  expect(online.sent).not.toContain(f.oldWrap);
  // Proved again on the pass that completed staging, now covered.
  expect(old()).toEqual(['invalid-local-state', 'superseded']);
  expect(online.waiting.length).toBeGreaterThan(0);
  expect(online.waiting.filter(value => value !== null)).toEqual([]);
  expect(online.errors.map(String).filter(value => !value.includes('gift-wrap'))).toEqual([]);
});

it('R1-P after a binding-only change: staging cut short, then a device bound, then staging completes: the earlier delivery is proved again and no `cannot-send` remains', async () => {
  const f = await family(), phone = f.h.s.fx.devices.dadPhone.pubkey;
  const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
  await f.removalThenRotation();
  f.epochPrepares.length = 0;
  f.cutShort.push('busy');
  const online = f.publisher({ kind: 'accepted' }); await online.run();
  expect(f.cutShort).toEqual([]);
  expect(await f.freshTo(phone)).toEqual([]);
  const old = () => f.epochPrepares.filter(value => value.wrapId === f.oldWrap).map(value => value.reason ?? value.kind);
  expect(old()).toEqual(['invalid-local-state']);
  // Before the completing pass, a further fact arrives that changes only who is bound (a new device of Dad's): a new staging basis, the same wrap basis.
  const added = await f.bindDevice('covered-delivery-app-added');
  await f.clock.advance(6_000); await online.run(); online.p.stop();
  const fresh = await f.freshTo(phone);
  expect(fresh).toHaveLength(1);
  expect(fresh[0]!.tuple.epochs).toEqual([epochId(1, f.mum.root), epochId(2, f.mum.root)]);
  expect(online.sent).toContain(fresh[0]!.wrapId);
  expect((await f.freshTo(added)).map(value => value.wrapId).every(id => online.sent.includes(id))).toBe(true);
  expect(online.sent).not.toContain(f.oldWrap);
  // No false line: the answer given before the bindings changed is not left standing.
  expect(online.waiting.filter(value => value !== null)).toEqual([]);
  expect(online.waiting.length).toBeGreaterThan(0);
  // Proved again on the pass that completed staging, now covered.
  expect(old()).toEqual(['invalid-local-state', 'superseded']);
  expect(online.errors.map(String).filter(value => !value.includes('gift-wrap'))).toEqual([]);
});

it('R1-P after a binding-only change forgets only epoch-lane `invalid-local-state` answers, and proves such a wrap again at most once per staging basis and once on completion', async () => {
  const f = await family(), phone = f.h.s.fx.devices.dadPhone.pubkey;
  const offline = f.publisher({ kind: 'unavailable', reason: 'offline' }); await offline.run(); offline.p.stop();
  await f.removalThenRotation();
  // One of the record wraps is refused by the record lane (a dead mark set by another lane and reason).
  const other = f.h.recordRows[0]!.id;
  f.recordRefused.add(other);
  f.epochPrepares.length = 0; f.recordPrepares.length = 0;
  const old = () => f.epochPrepares.filter(value => value.wrapId === f.oldWrap).map(value => value.reason ?? value.kind);
  const otherProofs = () => f.recordPrepares.filter(value => value.wrapId === other).length;
  // Two staging rounds in a row are cut short.
  f.cutShort.push('busy', 'busy');
  const online = f.publisher({ kind: 'accepted' }); await online.run();
  expect(old()).toEqual(['invalid-local-state']);
  expect(otherProofs()).toBe(1);
  // The other wrap is dead (no lane proved it), and not by an epoch-lane `invalid-local-state`.
  expect(f.epochPrepares.filter(value => value.wrapId === other).map(value => value.reason)).not.toContain('invalid-local-state');
  expect(online.sent).not.toContain(other);
  // A binding-only change, then a pass whose staging is cut short again: the earlier delivery's answer was given under the old staging basis, so it is proved
  // again once (still `invalid-local-state`: no replacement yet); the other wrap's dead mark stands.
  await f.bindDevice('covered-delivery-app-added');
  await f.clock.advance(6_000); await online.run();
  expect(f.cutShort).toEqual([]);
  expect(await f.freshTo(phone)).toEqual([]);
  expect(old()).toEqual(['invalid-local-state', 'invalid-local-state']);
  expect(otherProofs()).toBe(1);
  // Triggers while the cut-short staging is held, with no basis change: neither wrap is proved again (no loop).
  for (let i = 0; i < 3; i++) await online.run();
  expect(old()).toEqual(['invalid-local-state', 'invalid-local-state']);
  expect(otherProofs()).toBe(1);
  // Staging completes under that basis: proved again once, now covered. The other wrap still waits for its own 600 s.
  await f.clock.advance(6_000); await online.run();
  expect((await f.freshTo(phone))).toHaveLength(1);
  expect(old()).toEqual(['invalid-local-state', 'invalid-local-state', 'superseded']);
  expect(otherProofs()).toBe(1);
  // A further binding-only change: a `superseded` mark (another epoch-lane reason) and the record lane's mark both stand.
  await f.bindDevice('covered-delivery-app-added-2');
  // Past the 30 s and 2 minute local backoff (a store refusal would be proved again by now), well inside the 600 s dead retry.
  await f.clock.advance(150_000); await online.run();
  for (let i = 0; i < 3; i++) await online.run();
  online.p.stop();
  expect(old()).toEqual(['invalid-local-state', 'invalid-local-state', 'superseded']);
  expect(otherProofs()).toBe(1);
  expect(online.sent).not.toContain(f.oldWrap);
  expect(online.sent).not.toContain(other);
  expect(online.waiting.filter(value => value !== null)).toEqual([]);
});
