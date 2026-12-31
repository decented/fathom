import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../test/fakes/family-world';
import { deviceItemId } from '../core/facts/fields';
import { newDeviceKey } from '../core/events/fact-event';
import type { Snapshot } from '../core/pipeline/rebuild';
import { DEVICE_REMOVAL_NAME, readDeviceKey, writeSealedJson } from './key-names';
import { rootsApartName } from '../core/keys/roots-read';
import { rootKeyName } from '../core/keys/keyring';
import { tierKey } from '../core/keys/vault';
import { sealFact } from '../core/events/seal';
import { wireJson } from '../core/events/wire';
import { toHex } from '../core/bytes';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import { convertToSignerOnly, isSignerOnly, signerOnlyOffer } from './signer-only';

// A guardian's signer-only profile on a shared tablet (02 §3, 01 §4; M4 task 10).

const hex = (c: string): string => c.repeat(64);
/** A synthetic accepted state: Mum (a guardian) with `devices`, Sam a child; `marked` devices carry an accepted `signer_only: true`. */
function state(devices: readonly string[], marked: readonly string[] = [], mode: 1 | 2 = 2): Snapshot {
  const mum = hex('a'), sam = hex('b');
  const binding = (device: string) => ({ device, person: mum, bindingFactId: 'f' + device.slice(1), cut: null, cuts: [] });
  const facts = new Map<string, unknown>(), status = new Map<string, unknown>();
  for (const device of devices) facts.set('f' + device.slice(1), { id: 'f' + device.slice(1), vaultOwner: mum, content: { type: 'device', item: deviceItemId(device), set: { device } } });
  for (const device of marked) { const id = 'm' + device.slice(1); facts.set(id, { id, author: device, vaultOwner: mum, content: { type: 'device', item: deviceItemId(device), set: { signer_only: true } } }); status.set(id, { kind: 'accepted' }); }
  return { ledger: { record: { storage: { mode }, guardians: [{ pubkey: mum }], children: [{ pubkey: sam }] }, devices: new Map(devices.map((d) => [d, binding(d)])), conflicts: new Set(), facts, status } } as unknown as Snapshot;
}

describe('signer-only profiles', () => {
  it('is offered on a guardian\'s device with a child profile beside it once another full device of the guardian is bound, and not after marking', () => {
    const mum = hex('a'), tablet = hex('1'), phone = hex('2');
    expect(signerOnlyOffer(state([tablet, phone]), mum, tablet, 1)).toBe(true);
    // Not without a child profile on this device, not in mode 1, not without another device, not for an unbound device.
    expect(signerOnlyOffer(state([tablet, phone]), mum, tablet, 0)).toBe(false);
    expect(signerOnlyOffer(state([tablet, phone], [], 1), mum, tablet, 1)).toBe(false);
    expect(signerOnlyOffer(state([tablet]), mum, tablet, 1)).toBe(false);
    expect(signerOnlyOffer(state([phone]), mum, tablet, 1)).toBe(false);
    // Once marked, it is not offered again; and when the other device is itself signer-only, nothing holds the roots: no offer.
    expect(isSignerOnly(state([tablet, phone], [tablet]), tablet)).toBe(true);
    expect(signerOnlyOffer(state([tablet, phone], [tablet]), mum, tablet, 1)).toBe(false);
    expect(signerOnlyOffer(state([tablet, phone], [phone]), mum, tablet, 1)).toBe(false);
  });

  it('refuses to save the marker on a device fact in a child\'s vault', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian(undefined, { lock: false });
    const s = await w.open(w.main.runtime, row);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    const f = s.fathom(), snap = f.snapshot()!, child = snap.ledger.record.children[0]!.pubkey;
    const device = [...snap.ledger.devices].find(([, b]) => b.person === child)?.[0];
    const item = deviceItemId(device ?? 'cd'.repeat(32));
    const saved = await f.save({ vaultOwner: child, tierName: 'own', content: { type: 'device', item, op: device ? 'edit' : 'create', set: device ? { signer_only: true } : { device: 'cd'.repeat(32), label: 'X', platform: 'web', signer_only: true } } });
    expect(saved.ok).toBe(false);
    await s.close();
  });

  it('a marked profile drops every root and tier key it holds, also a root that a removal has only made and one that nothing named, and reads nothing of the family afterwards', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian(undefined, { lock: false });
    const s = await w.open(w.main.runtime, row);
    await s.withHost(async (host) => {
      const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: ['wss://relay.one.example'], media: [] } }), w.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok) throw new Error('mode 2 refused: ' + saved.reason);
    });
    await s.settled();
    const f = s.fathom(), device = (await s.withHost((h) => readDeviceKey(h.keyStore)))!.pubkey;
    const mine = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === row.person)!, first = 'e1-' + mine.rootFp.slice(0, 8);
    expect(f.canReadEpoch(mine.tiers['private']!, first)).toBe(true);
    // Marked already (the offer's other conditions are covered above): the conversion drops the keys again.
    const marked = await f.save({ vaultOwner: row.person, tierName: 'family', content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { signer_only: true } } });
    expect(marked.ok).toBe(true);
    expect(isSignerOnly(f.snapshot(), device)).toBe(true);
    // Not on the vault's list of roots yet; a step that can't be read hides no other.
    const made = 'ed'.repeat(32), held = () => s.withHost((h) => h.keyStore.get(rootKeyName(mine.vaultId, made)));
    await s.withHost(async (h) => { await h.keyStore.put(rootKeyName(mine.vaultId, made), new Uint8Array(32).fill(7)); await writeSealedJson(h.keyStore, DEVICE_REMOVAL_NAME, { v: 1, device: 'c1'.repeat(32), confirmed: true, vaults: [{ vaultId: 'unread' }, { vaultId: mine.vaultId, owner: row.person, fp: made, n: 2, locked: true, configured: false, hello: false }], record: null, stay: [], sentFirst: true }); });
    const apart = 'fa'.repeat(32), names = [rootKeyName(mine.vaultId, apart), rootsApartName(mine.vaultId)], left = () => s.withHost(async (h) => (await Promise.all(names.map((n) => h.keyStore.get(n)))).map((x) => x !== null));
    await s.withHost(async (h) => { await h.keyStore.put(names[0]!, new Uint8Array(32).fill(8)); await h.keyStore.put(names[1]!, new TextEncoder().encode(JSON.stringify([apart]))); });
    expect(await held()).not.toBeNull(); expect(await left()).toEqual([true, true]);
    const asked: string[] = [];
    const outcome = await s.withHost((host) => convertToSignerOnly(host, { confirm: async (r) => (asked.push(r.kind), true) }, 1, new AbortController().signal));
    expect(outcome.status).not.toBe('refused');
    expect(asked).toEqual([]);
    expect(await held()).toBeNull(); expect(await left()).toEqual([false, false]);
    expect(s.fathom().canReadEpoch(mine.tiers['private']!, first)).toBe(false);
    expect(s.fathom().canReadEpoch(mine.tiers['family']!, first)).toBe(false);
    await s.close();
  });

  it('judges the offer again after the confirmation: when the other device converted meanwhile, this one is not converted', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian(undefined, { lock: false });
    const s = await w.open(w.main.runtime, row);
    await s.withHost(async (host) => {
      const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: ['wss://relay.one.example'], media: [] } }), w.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok) throw new Error('mode 2 refused: ' + saved.reason);
    });
    await s.settled();
    const f = s.fathom(), device = (await s.withHost((h) => readDeviceKey(h.keyStore)))!.pubkey, otherKey = newDeviceKey(w.rng), other = otherKey.pubkey;
    // Another device of the guardian's, bound by this one.
    const bound = await f.save({ vaultOwner: row.person, tierName: 'family', content: { type: 'device', item: deviceItemId(other), op: 'create', set: { device: other, label: 'Phone', platform: 'web' } } });
    expect(bound.ok).toBe(true);
    expect(signerOnlyOffer(f.snapshot(), row.person, device, 1)).toBe(true);
    // This device may not mark the other one: only a device marks itself.
    const forged = await f.save({ vaultOwner: row.person, tierName: 'family', content: { type: 'device', item: deviceItemId(other), op: 'edit', set: { signer_only: true } } });
    expect(forged.ok).toBe(false);
    expect(signerOnlyOffer(f.snapshot(), row.person, device, 1)).toBe(true);
    // While the confirmation is open, the other device converts itself, and its marker arrives.
    const mine = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === row.person)!, tierId = mine.tiers['family']!, epoch = 'e1-' + mine.rootFp.slice(0, 8);
    const root = (await s.withHost((h) => h.keyStore.get(rootKeyName(mine.vaultId, mine.rootFp))))!;
    const outcome = await s.withHost((host) => convertToSignerOnly(host, { confirm: async () => {
      const l = String(Number(f.snapshot()!.ledger.openedHighWater) + 1);
      const marker = sealFact({ key: otherKey, tierId, epochId: epoch, tierKey: tierKey(toHex(root), epoch, tierId), counter: 1, createdAt: w.clock.nowSeconds(), rng: w.rng,
        content: { v: 1, l, type: 'device', item: deviceItemId(other), op: 'edit', set: { signer_only: true } } });
      await f.receive([JSON.parse(wireJson(marker)) as unknown]);
      expect(isSignerOnly(f.snapshot(), other)).toBe(true);
      return true;
    } }, 1, new AbortController().signal));
    expect(outcome).toEqual({ status: 'refused', detail: 'not-offered' });
    expect(isSignerOnly(f.snapshot(), device)).toBe(false);
    expect(f.canReadEpoch(mine.tiers['private']!, 'e1-' + mine.rootFp.slice(0, 8))).toBe(true);
    await s.close();
  });
});
