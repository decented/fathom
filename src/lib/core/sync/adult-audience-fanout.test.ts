import { afterEach, describe, expect, it } from 'vitest';
import { adultAudienceWorld, AUDIENCE_EVENT, audienceWrapsTo, openAdult, reopenAdult } from '../../../../test/fixtures/adult-audience';
import { rootKeyName, rootsIndexName, storeEpochKey } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { seedAdultKeys } from '../../../../test/fixtures/adult-audience';
import { utf8 } from '../bytes';
import { readFactTags } from '../events/fact-event';
import { itemKey } from '../model/context';
import type { Fathom } from '../session';
import type { Store } from '../store/store';
import type { SessionOutbox } from './outbox-session';

// Ruling 6 (09 §3, 06 §6, 04 §5): a guardian's devices deliver every epoch of each of that guardian's audience tiers to every other guardian's live devices,
// whatever the audience's frozen config lists, and the other guardian's device accepts them and writes in that tier. Real sessions on both sides: the
// sender's ordinary fan-out (`ensureChildEpochFanout`) and publish-lane proof, and the receiver's `acceptDeviceEpochEnvelope`.

const opened: { f: Fathom; store: Store }[] = [];
afterEach(async () => { for (const { f, store } of opened.splice(0)) { await f.close(); await store.close(); } });
async function open(w: ReturnType<typeof adultAudienceWorld>, who: 'mum' | 'dad', extra: Parameters<typeof openAdult>[2] = [], seed?: Parameters<typeof openAdult>[4]) { const value = await openAdult(w, who, extra, undefined, seed); opened.push(value); return value; }
const head = (f: Fathom): string => f.snapshot()!.ledger.record.eventId;

describe('a guardian\'s audience tier reaches every other guardian (Ruling 6)', () => {
  it('stages every epoch for the guardian the config omits, the publish lane proves it, and that guardian accepts, reads and edits the event', async () => {
    const w = adultAudienceWorld(), mum = await open(w, 'mum'), dad = await open(w, 'dad'), dadPhone = w.s.fx.devices.dadPhone.pubkey;
    expect(dad.f.snapshot()!.model.items.get(itemKey(w.v.owner, AUDIENCE_EVENT, 'cal.event'))?.result.state ?? null).toBeNull();
    const staged = await mum.f.ensureChildEpochFanout({ expectedRecord: head(mum.f) });
    expect(staged).toMatchObject({ kind: 'committed' });
    const wraps = await audienceWrapsTo(mum.store, dadPhone);
    expect(wraps.length).toBeGreaterThan(0);
    // The publish lane re-proves the audience plan's targets from current state and takes the wrap's own evidence.
    const port = mum.f.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id;
    for (const wrap of wraps) expect(await port.inspectEpochPublication({ expectedRecord: head(mum.f), wrapId: wrap.id, endpoint }))
      .toMatchObject({ kind: 'current-epoch-evidence', tierId: w.tier, recipient: dadPhone });
    for (const wrap of wraps) expect(await dad.f.acceptDeviceEpochEnvelope(wrap.wire, { expectedRecord: head(dad.f) })).toMatchObject({ kind: 'accepted' });
    // The backfill: every epoch of the tier, though Dad was not a member when it was registered.
    for (const epoch of w.epochs) expect(dad.f.canReadEpoch(w.tier, epoch)).toBe(true);
    expect(dad.f.snapshot()!.model.items.get(itemKey(w.v.owner, AUDIENCE_EVENT, 'cal.event'))?.result.state?.fields.summary).toBe('Swimming');
    // Dad writes his edit into Mum's audience tier, under the highest delivered epoch of the record's root.
    const saved = await dad.f.save({ vaultOwner: w.v.owner, tierName: 'audience', tierId: w.tier, content: { type: 'cal.event', item: AUDIENCE_EVENT, op: 'edit', set: { summary: 'Swimming, edited by Dad' } } });
    if (!saved.ok) throw new Error('Dad\'s edit: ' + saved.reason);
    expect(readFactTags(saved.event)?.tierId).toBe(w.tier);
    // The epoch id sits in clear in the sealed content's header (04 §2): the highest delivered epoch of the record's root.
    const header = Buffer.from(saved.event.content, 'base64');
    expect(header.subarray(2, 2 + header[1]!).toString('ascii')).toBe(epochId(3, w.v.root));
    // Staging again adds nothing.
    expect(await mum.f.ensureChildEpochFanout({ expectedRecord: head(mum.f) })).toMatchObject({ kind: 'unchanged', created: 0 });
    // A cold reopen of Dad's device keeps the delivered keys: it still reads and edits.
    await dad.f.close();
    const again = await reopenAdult(w, 'dad', dad.store, dad.keys); opened.push({ f: again, store: dad.store });
    for (const epoch of w.epochs) expect(again.canReadEpoch(w.tier, epoch)).toBe(true);
    expect(again.snapshot()!.model.items.get(itemKey(w.v.owner, AUDIENCE_EVENT, 'cal.event'))?.result.state?.fields.summary).toBe('Swimming, edited by Dad');
    const later = await again.save({ vaultOwner: w.v.owner, tierName: 'audience', tierId: w.tier, content: { type: 'cal.event', item: AUDIENCE_EVENT, op: 'edit', set: { location: 'Leisure centre' } } });
    expect(later.ok).toBe(true);
    // Mum's device, given Dad's edit, reads it: the edit is under the highest delivered epoch of Mum's root, which Mum derives from that root.
    const mumAfter = await open(w, 'mum', [saved.event]);
    expect(mumAfter.f.canReadEpoch(w.tier, epochId(3, w.v.root))).toBe(true);
    expect(mumAfter.f.snapshot()!.model.items.get(itemKey(w.v.owner, AUDIENCE_EVENT, 'cal.event'))?.result.state?.fields.summary).toBe('Swimming, edited by Dad');
  });

  it('a sender device that no longer holds the old root sends the successor\'s epoch and says that it isn\'t all; the other guardian has the rest from one that holds both (F4)', async () => {
    const w = adultAudienceWorld(true), dadPhone = w.s.fx.devices.dadPhone.pubkey;
    // Mum's device holds the successor root only: the old root's epochs e1-e3 can then be neither derived nor read from storage.
    const lacking = await open(w, 'mum', [], async keys => {
      await seedAdultKeys(w, 'mum', keys);
      await keys.delete(rootKeyName(w.v.vaultId, rootFingerprint(w.v.root)));
      await keys.put(rootsIndexName(w.v.vaultId), utf8(JSON.stringify([rootFingerprint(w.next!)])));
      // It still holds the stored first-epoch keys it reads its own bindings (`family`) and its `vault.config` (`private`) with, as a device keeps what it was given.
      for (const tier of [w.v.tiers.family!, w.v.tiers.private!]) {
        const first = epochId(1, w.v.root), key = tierKey(w.v.root, first, tier);
        try { await storeEpochKey(keys, tier, first, key); } finally { key.fill(0); }
      }
    });
    const dad = await open(w, 'dad');
    const result = await lacking.f.ensureChildEpochFanout({ expectedRecord: head(lacking.f) });
    expect(result).toMatchObject({ kind: 'committed', lacking: 3 }); expect(result).not.toHaveProperty('failed');
    for (const wrap of await audienceWrapsTo(lacking.store, dadPhone)) expect(await dad.f.acceptDeviceEpochEnvelope(wrap.wire, { expectedRecord: head(dad.f) })).toMatchObject({ kind: 'accepted' });
    expect([dad.f.canReadEpoch(w.tier, epochId(1, w.next!)), dad.f.canReadEpoch(w.tier, epochId(1, w.v.root))]).toEqual([true, false]);
    expect(await lacking.f.ensureChildEpochFanout({ expectedRecord: head(lacking.f) })).toMatchObject({ kind: 'unchanged', created: 0, lacking: 3 });
    // A device of Mum's that does hold both roots stages every epoch, so Dad gets the ones he lacked.
    const holder = await open(w, 'mum');
    expect(await holder.f.ensureChildEpochFanout({ expectedRecord: head(holder.f) })).toMatchObject({ kind: 'committed' });
    for (const wrap of await audienceWrapsTo(holder.store, dadPhone)) expect(await dad.f.acceptDeviceEpochEnvelope(wrap.wire, { expectedRecord: head(dad.f) })).toMatchObject({ kind: 'accepted' });
    for (const epoch of w.epochs) expect(dad.f.canReadEpoch(w.tier, epoch)).toBe(true);
  });

  it('after a re-root, delivers the old root\'s epochs and the successor\'s', async () => {
    const w = adultAudienceWorld(true), mum = await open(w, 'mum'), dad = await open(w, 'dad'), dadPhone = w.s.fx.devices.dadPhone.pubkey;
    expect(await mum.f.ensureChildEpochFanout({ expectedRecord: head(mum.f) })).toMatchObject({ kind: 'committed' });
    for (const wrap of await audienceWrapsTo(mum.store, dadPhone)) expect(await dad.f.acceptDeviceEpochEnvelope(wrap.wire, { expectedRecord: head(dad.f) })).toMatchObject({ kind: 'accepted' });
    for (const epoch of w.epochs) expect(dad.f.canReadEpoch(w.tier, epoch)).toBe(true);
  });
});
