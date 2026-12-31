import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Family, familyOnRelay, openMessage, opensWith, removeKidDevice, takes } from '../../../test/fixtures/family-on-relay';
import { epochId, itemKey, readFactTags, tierKey } from '../core';
import { sealFact } from '../core/events/seal';
import { rootFingerprint } from '../core/keys/vault';
import { insecureSeededRng } from '../core/ports';
import { currentEpochOf } from './tier-rotation';

// A child's vault whose configuration lists an epoch whose number doesn't count (04 §1), on whole apps: the removal of the child's phone moves the tier on all the same, once.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

describe('a tier whose configuration lists an epoch whose number doesn\'t count', { timeout: 900_000 }, () => {
  it('moves on once when Sam\'s phone is removed, and that phone can\'t open what is written next', async () => {
    const f = await familyOnRelay('highest epoch number'); open.push(f); const mum = await f.phone('mum'), sam = await f.phone('sam'); await f.pass(5);
    const v = f.sc.fx.vaults.sam, by = f.sc.fx.devices.dadPhone, fp = rootFingerprint(v.root), e1 = epochId(1, v.root), keepers = v.tiers.keepers!, own = v.tiers.own!, top = `e999999999-${fp.slice(0, 8)}`;
    const state = () => mum.session.snapshot()!.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))?.result.state, had = state(), counter = 1 + Math.max(...f.sc.events.filter((e) => e.pubkey === by.pubkey).map((e) => readFactTags(e)!.counter));
    f.relay.publish(sealFact({ key: by, tierId: keepers, epochId: e1, tierKey: tierKey(v.root, e1, keepers), counter, createdAt: f.w.clock.nowSeconds(), rng: insecureSeededRng('highest'), content: { v: 1, l: '900001', type: 'vault.config', item: v.vaultId, op: had ? 'edit' : 'create',
      set: { ...(had ? {} : { vault: v.vaultId, roots: {} }), tiers: { [own]: { name: 'own', members: [v.owner], epochs: [{ id: e1, root_fp: fp }, { id: top, root_fp: fp }] }, [keepers]: { name: 'keepers', members: [v.owner], epochs: [{ id: e1, root_fp: fp }] } } } } as never }));
    // Sam's phone is sent that epoch's key like any other the configuration lists. Real time goes by too: made-up minutes don't wait for the app's work.
    const sent = (): boolean => [e1, top].every((epoch) => f.relay.events.some((e) => addressedTo(e, sam.key.pubkey) && Object.hasOwn(openMessage(e, sam.key)?.tiers[own] ?? {}, epoch)));
    for (let i = 0; i < 180 && !sent(); i++) { await f.pass(1); await setTimeout(100); }
    expect(sent()).toBe(true);
    const configs = (): number => [...mum.session.snapshot()!.ledger.facts.values()].filter((x) => x.author === mum.key.pubkey && x.content.type === 'vault.config' && x.vaultOwner === v.owner).length, before = configs();
    // One is right. A phone that has written ten for one removal isn't going to stop, so the wait ends there.
    await removeKidDevice(f, mum, sam.key.pubkey); await sam.close(); for (let i = 0; i < 8 && configs() - before < 10; i++) { await f.pass(1); await setTimeout(400); }
    expect(takes(mum, sam.key.pubkey)).toBe('removed');
    const r = await mum.session.fathom().save({ vaultOwner: v.owner, tierName: 'own', content: { type: 'todo', item: 'a1'.repeat(16), op: 'create', set: { title: 'After', owner: v.owner, deadline: { kind: 'soft', date: '2026-10-15' } } } });
    if (!r.ok) throw new Error(JSON.stringify(r)); f.relay.publish(r.event);
    const entry = mum.session.snapshot()!.records.at(-1)!.vaults.find((x) => x.vaultId === v.vaultId)!;
    // `opensWith` tries every key that was sent to Sam's phone, both of those above among them.
    expect({ removedPhoneReads: opensWith(f, r.event.id, [sam.key], []), configurations: configs() - before, now: currentEpochOf(mum.session.snapshot()!, entry, own) }).toEqual({ removedPhoneReads: false, configurations: 1, now: `e2-${fp.slice(0, 8)}` });
  });
});
