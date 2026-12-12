import { afterEach, describe, expect, it } from 'vitest';
import { adultAudienceWorld, audienceWrapsTo, openAdult } from '../../../test/fixtures/adult-audience';
import { newDeviceKey } from '../core/events/fact-event';
import { epochId, rootFingerprint } from '../core/keys/vault';
import { itemKey } from '../core/model/context';
import { insecureSeededRng } from '../core/ports';
import type { Fathom } from '../core/session';
import type { Store } from '../core/store/store';
import { pendingRotations, rotateForRemovals } from './tier-rotation';

// Ruling 6 (04 §6, 09 §3): another adult's device removed. The owner's device rotates each audience tier of its own vault naming the device (the other adult's
// other devices are readers, the removed one is not), and the new epoch reaches the other adult's live devices through the ordinary fan-out. Real sessions on
// both sides over the fixture family (mode 2).

const opened: { f: Fathom; store: Store }[] = [];
afterEach(async () => { for (const { f, store } of opened.splice(0)) { await f.close(); await store.close(); } });
async function open(w: ReturnType<typeof adultAudienceWorld>, who: 'mum' | 'dad', device?: ReturnType<typeof newDeviceKey>) {
  const value = await openAdult(w, who, [], device); opened.push(value); return value;
}
const head = (f: Fathom): string => f.snapshot()!.ledger.record.eventId;
const laptop = newDeviceKey(insecureSeededRng('adult-audience-dad-laptop'));

describe('another guardian\'s device removed: the audience tier moves on (Ruling 6)', () => {
  it('Mum\'s device rotates the audience naming Dad\'s laptop; the new epoch reaches Dad\'s phone, never the laptop, which cannot read it; a replay of the old delivery installs nothing', async () => {
    const w = adultAudienceWorld(false, laptop), mum = await open(w, 'mum'), dad = await open(w, 'dad'), dadLaptop = await open(w, 'dad', laptop);
    const mumKey = w.s.fx.people.mum.pubkey, dadPhone = w.s.fx.devices.dadPhone.pubkey, fp = rootFingerprint(w.v.root), e4 = epochId(4, w.v.root);
    expect(mum.f.snapshot()!.ledger.devices.get(laptop.pubkey)!.cut).not.toBeNull();
    expect(pendingRotations(mum.f.snapshot(), mumKey, () => true).map(step => [step.tierNames[0], step.removed])).toEqual([
      ['family', [laptop.pubkey]], [`a:${w.tier}`, [laptop.pubkey]]]);

    // The audience as first delivered to Dad's phone, before any rotation.
    expect(await mum.f.ensureChildEpochFanout({ expectedRecord: head(mum.f) })).toMatchObject({ kind: 'committed' });
    const old = (await audienceWrapsTo(mum.store, dadPhone)).map(wrap => wrap.wire);
    expect(old.length).toBeGreaterThan(0);
    for (const wire of old) expect(await dad.f.acceptDeviceEpochEnvelope(wire, { expectedRecord: head(dad.f) })).toMatchObject({ kind: 'accepted' });
    expect(dad.f.canReadEpoch(w.tier, e4)).toBe(false);

    // A full rotation run: the family tier and the audience tier each move to their next epoch, naming the laptop.
    expect(await rotateForRemovals(mum.f)).toBe(2);
    const config = mum.f.snapshot()!.model.items.get(itemKey(w.v.owner, w.v.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: unknown[] }>;
    expect(config[w.tier]!.epochs.at(-1)).toEqual({ id: e4, root_fp: fp, removed: [laptop.pubkey] });
    expect(mum.f.canReadEpoch(w.tier, e4)).toBe(true);
    expect(pendingRotations(mum.f.snapshot(), mumKey, () => true)).toEqual([]);

    // The ordinary fan-out then delivers it to Dad's phone and to nothing of the laptop's.
    expect(await mum.f.ensureChildEpochFanout({ expectedRecord: head(mum.f) })).toMatchObject({ kind: 'committed' });
    expect((await audienceWrapsTo(mum.store, laptop.pubkey)).length).toBe(0);
    const fresh = (await audienceWrapsTo(mum.store, dadPhone)).map(wrap => wrap.wire).filter(wire => !old.includes(wire));
    expect(fresh.length).toBeGreaterThan(0);
    for (const wire of fresh) expect(await dad.f.acceptDeviceEpochEnvelope(wire, { expectedRecord: head(dad.f) })).toMatchObject({ kind: 'accepted' });
    expect(dad.f.canReadEpoch(w.tier, e4)).toBe(true);

    // The removed device holds no key for the new epoch, and a delivery meant for Dad's phone is not one it takes.
    expect(dadLaptop.f.canReadEpoch(w.tier, e4)).toBe(false);
    for (const wire of fresh) expect((await dadLaptop.f.acceptDeviceEpochEnvelope(wire, { expectedRecord: head(dadLaptop.f) })).kind).not.toBe('accepted');
    expect(dadLaptop.f.canReadEpoch(w.tier, e4)).toBe(false);

    // A replay of the old deliveries, after the rotation, installs nothing and leaves the key-access revision alone.
    const revision = dad.f.keyAccessRevision;
    for (const wire of old) expect(await dad.f.acceptDeviceEpochEnvelope(wire, { expectedRecord: head(dad.f) })).toMatchObject({ kind: 'accepted', added: 0 });
    expect(dad.f.keyAccessRevision).toBe(revision);
    expect(dad.f.canReadEpoch(w.tier, e4)).toBe(true);
  });
});
