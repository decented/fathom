import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { scenario } from '../../../../test/fixtures/scenario';
import { buildBatchTemplate } from '../batches/batch';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { parseFamilyRecord } from '../family/record';
import { rebuild } from '../pipeline/rebuild';
import { attestedRecipient, judgeAttestation, readAttested, selfBindingWasAllowed } from './attested-devices';

// The two-step join, step 3 (M4 task 11c): the managing guardian (mum) attests a new guardian's self-bound device from the hello's evidence.
const joinerKey = generateSecretKey(), joiner = getPublicKey(joinerKey);
const deviceKey = generateSecretKey(), device = getPublicKey(deviceKey);
const otherKey = generateSecretKey();

function family(listDevice = true) {
  const s = scenario(); s.standardFamily();
  const push = (change: (body: Record<string, unknown>) => void) => {
    const last = s.fx.recordEvents.at(-1)!, body = JSON.parse(last.content) as Record<string, unknown>;
    body.version = (body.version as number) + 1; change(body);
    s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, created_at: last.created_at + 1, tags: [], content: JSON.stringify(body) }));
  };
  push(body => { (body.guardians as unknown[]).push({ pubkey: joiner, name: 'Robin', colour: (body.guardians as { colour: string }[])[0]!.colour }); });
  if (listDevice) push(body => { (body.devices as Record<string, string[]>)[joiner] = [device]; });
  return s;
}
async function snapshotOf(s: ReturnType<typeof family>) {
  return (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId,
    keys: async () => ({ keyFor: () => null, tierIndex: () => null }), caches: { verify: new Set(), open: new Map() } }))!;
}
const deviceFact = (key = deviceKey): VerifiedEvent => verifySignedEvent(finalizeEvent({ kind: 4460, created_at: 1_800_000_000, tags: [['v', 'cd'.repeat(16)]], content: 'sealed' }, key))!;
const batchOf = (factId: string, key = joinerKey, forDevice = device): VerifiedEvent => verifySignedEvent(finalizeEvent(buildBatchTemplate({ device: forDevice, n: 1, prev: null, range: [1, 1], factIds: [factId],
  saltHex: 'ee'.repeat(16), createdAt: 1_800_000_000 }), key))!;

describe('attesting a new guardian\'s self-bound device', () => {
  it('attests a listed first device from its own device fact and the identity batch covering it, on the managing guardian\'s device only', async () => {
    const s = family(), snap = await snapshotOf(s), fact = deviceFact(), batch = batchOf(fact.id);
    expect(judgeAttestation(snap, s.fx.people.mum.pubkey, joiner, fact, batch)).toEqual({ ok: true, value: { person: joiner, device, binding: fact.id, batch: batch.id } });
    expect(judgeAttestation(snap, s.fx.people.dad.pubkey, joiner, fact, batch)).toEqual({ ok: false, reason: 'not-managing' });
  });
  it('refuses evidence that does not stand', async () => {
    const s = family(), snap = await snapshotOf(s), fact = deviceFact(), mum = s.fx.people.mum.pubkey;
    expect(judgeAttestation(snap, mum, joiner, fact, batchOf(fact.id, otherKey)), 'batch signed by someone else').toEqual({ ok: false, reason: 'bad-evidence' });
    expect(judgeAttestation(snap, mum, joiner, fact, batchOf('aa'.repeat(32))), 'batch covering another fact').toEqual({ ok: false, reason: 'bad-evidence' });
    expect(judgeAttestation(snap, mum, joiner, deviceFact(otherKey), batchOf(deviceFact(otherKey).id)), 'another device, not listed').toEqual({ ok: false, reason: 'not-listed' });
    expect(judgeAttestation(snap, mum, s.fx.people.sam.pubkey, fact, batchOf(fact.id)), 'a child').toEqual({ ok: false, reason: 'not-a-guardian' });
    expect(judgeAttestation(snap, mum, mum, fact, batchOf(fact.id)), 'the managing guardian itself').toEqual({ ok: false, reason: 'not-a-guardian' });
    const unlisted = family(false);
    expect(judgeAttestation(await snapshotOf(unlisted), mum, joiner, fact, batchOf(fact.id)), 'not confirmed (listed) yet').toEqual({ ok: false, reason: 'not-listed' });
  });
  it('judges self-binding on the versions before the one that lists the device', async () => {
    const s = family(), snap = await snapshotOf(s);
    const records = s.fx.recordEvents.map(event => parseFamilyRecord(event)!);
    expect(selfBindingWasAllowed(records, snap.ledger, joiner, device)).toBe(true);
    // Dad's phone was listed and never removed by his identity: a device of dad's cannot have bound itself.
    expect(selfBindingWasAllowed(records, snap.ledger, s.fx.people.dad.pubkey, device)).toBe(false);
  });
  it('is a delivery target only while it stands and its binding has not folded to anything else', async () => {
    const s = family(), snap = await snapshotOf(s), mum = s.fx.people.mum.pubkey;
    const value = { person: joiner, device, binding: 'ab'.repeat(32), batch: 'cd'.repeat(32) };
    expect(attestedRecipient(snap.ledger, mum, value, new Set(), new Set())).toBe(true);
    expect(attestedRecipient(snap.ledger, s.fx.people.dad.pubkey, value, new Set(), new Set()), 'not the managing guardian').toBe(false);
    expect(attestedRecipient(snap.ledger, mum, value, new Set([device]), new Set()), 'a removal names it').toBe(false);
    expect(attestedRecipient(snap.ledger, mum, value, new Set(), new Set([device])), 'signer-only').toBe(false);
    expect(attestedRecipient(snap.ledger, mum, { ...value, person: s.fx.people.dad.pubkey }, new Set(), new Set()), 'listed for someone else').toBe(false);
  });
  it('reads only well-formed entries from the sealed list', () => {
    const good = { person: joiner, device, binding: 'ab'.repeat(32), batch: 'cd'.repeat(32) };
    expect(readAttested(JSON.stringify([good, { ...good, binding: 'x' }, null, 'junk']))).toEqual([good]);
    expect(readAttested('not json')).toEqual([]);
    expect(readAttested(null)).toEqual([]);
  });
});
