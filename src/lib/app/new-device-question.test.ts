import { afterEach, describe, expect, it } from 'vitest';
import { epochId, fromHex, newDeviceKey, tierKey } from '../core';
import { insecureSeededRng } from '../core/ports';
import { addedBy, type Family, familyOnRelay, firstKey, keyMessage, OTHER_KEY, type Phone, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import type { Confirmation } from './confirm';

// Which devices the family record comes to list (spec 02 §2, 06 §5 (d)), whole app: a device that another parent's device has added is listed only after a yes on the managing guardian's phone.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

describe('a device that another parent\'s device has added', { timeout: 300_000 }, () => {
  it.each([['under a key the managing phone has', false], ['under a key only that device sent', true]] as const)('is asked about by name and listed only after a yes, also once the device that added it is removed: %s', async (what, own) => {
    const f = await familyOnRelay(`question ${what}`); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'), vault = f.sc.fx.vaults.dad, tier = vault.tiers.family!, by = f.dadLaptop, added = newDeviceKey(insecureSeededRng(`added ${what}`)), asked: Confirmation[] = [];
    const watch = (p: Phone, yes: boolean) => p.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async (c: Confirmation) => { asked.push(c); return yes; } } as never);
    const listed = () => (mum.session.snapshot()!.records.at(-1)!.devices[f.dad.pubkey] ?? []).includes(added.pubkey);
    watch(mum, false);
    await save(dad, f.dad.pubkey, 1); await f.until(() => shows(mum, 1));
    expect({ laptop: takes(mum, by.pubkey), entry: shows(mum, 1) }).toEqual({ laptop: 'live', entry: true });
    const epoch = epochId(own ? 2 : 1, vault.root);
    if (own) f.relay.publish(keyMessage({ from: by, to: mum.key.pubkey, binding: mum.session.snapshot()!.ledger.devices.get(mum.key.pubkey)!.bindingFactId, vaultId: vault.vaultId, tier, keys: { ...firstKey(f, 'dad', 'family'), [epoch]: OTHER_KEY }, at: f.w.clock.nowSeconds() }));
    await f.pass(10);
    const { binding, events } = addedBy(f, by, added, epoch, own ? fromHex(OTHER_KEY, 32) : tierKey(vault.root, epoch, tier));
    for (const e of events) f.relay.publish(e);
    await f.until(() => asked.length > 0); await f.pass(10);
    expect({ read: mum.session.snapshot()!.ledger.openedContent.has(binding.id), taken: takes(mum, added.pubkey), listed: listed() }).toEqual({ read: true, taken: 'live', listed: false });
    // Dad's own phone derives its keys, so it only knows of a device added under a real one.
    expect(takes(dad, added.pubkey)).toBe(own ? 'unknown' : 'live');
    expect(asked).toEqual([{ kind: 'list-device', name: 'Dad', person: f.dad.pubkey, device: added.pubkey, adult: true }]);

    await removeDevice(f, dad, by.pubkey); await f.until(() => takes(mum, by.pubkey) === 'removed'); await f.pass(10);
    // Under a key Dad's phone doesn't have it lies past what the removal keeps; under a real one Dad's phone has seen it, and offers it for removal by itself.
    expect({ taken: takes(mum, added.pubkey), listed: listed(), asked: asked.length }).toEqual({ taken: own ? 'unknown' : 'live', listed: false, asked: 1 });
    // A no holds for as long as the app is open. After that the question comes again, if the device still stands.
    await mum.close(); await mum.open(); watch(mum, true); if (!own) await f.until(listed); await f.pass(10);
    expect({ asked: asked.length, listed: listed() }).toEqual(own ? { asked: 1, listed: false } : { asked: 2, listed: true });
  });
});
