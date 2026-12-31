import { afterEach, describe, expect, it } from 'vitest';
import { addChild, familyWorld, type FamilyWorld, SAM } from '../../../test/fakes/family-world';
import { readDeviceRemoval } from './device-removal';
import { readDeviceKey } from './key-names';
import { type RekeyPorts, rekeyProfile } from './rekey';
import { rootsOwed } from './roots-after-restore';
import type { ProfileSession } from './runtime';
import type { SessionKeyStore } from './runtime-ports';
import { currentRootOf } from './tier-rotation';

// A new sign-in in a family that keeps everything on one device (mode 1): the new roots are made as a removal by hand makes them there (spec 04 §6), with nothing to read or to wait for first.

const PIN = '123456', closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of closes.splice(0)) await c().catch(() => undefined); });
const entry = (owner: string, n: number, tierName: 'private' | 'own') => ({ vaultOwner: owner, tierName, content: { type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } } });
const shows = (s: ProfileSession, n: number): boolean => [...s.snapshot()!.model.items.values()].some((i) => i.item === n.toString(16).padStart(32, '0') && i.result.state !== null);
const saves = async (s: ProfileSession, ...e: Parameters<typeof entry>): Promise<void> => { const r = await s.fathom().save(entry(...e)); if (!r.ok) throw new Error(JSON.stringify(r)); await s.settled(); };
const ports = (w: FamilyWorld, lost: string): RekeyPorts => ({ db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, pairSigner: w.signInPorts.pairSigner, reconnectSigner: w.main.ports.reconnectSigner, checkAllowAlways: async () => undefined,
  onError: (e: unknown) => w.errors.push(e), chooseLock: async () => ({ secret: PIN, kind: 'pin' as const }),
  keyStoreFor: (id: string): SessionKeyStore => { const ks = w.keyStoreFor(id); return Object.assign(ks, { keyState: async () => (id === lost ? 'lost' as const : w.pins.has(id) ? 'protected' as const : 'grace' as const),
    profileKeyCopy: () => w.childKeys.get(id)!.slice(), setPin: async (secret: string) => { w.pins.set(id, secret); } }); } }) as unknown as RekeyPorts;

describe('a new sign-in on the one device a family uses', { timeout: 120_000 }, () => {
  it('the parent\'s vault and the child\'s get one new root each, both go on writing and reading, and nothing is asked again', async () => {
    const w = familyWorld(), g0 = await w.setUpGuardian(), first = await w.open(w.main.runtime, g0); await addChild(w, first, 'sam', SAM); await saves(first, g0.person, 1, 'private'); await first.close();
    const child = (await w.db.profiles()).find((p) => p.person === w.persona('sam').key.pubkey)!;
    const made = await rekeyProfile((await w.db.profile(g0.id))!, ports(w, g0.id), { onUri: () => undefined, deviceLabel: 'Tablet', platform: 'web' }); if (!made.ok) throw new Error(JSON.stringify(made));
    const signed = w.count(w.guardianSigner, 'sign_event', 4469), s = await w.open(w.tab().runtime, made.profile, { pin: PIN }); closes.push(() => s.close());
    const me = (await readDeviceKey(w.innerOf(made.profile.id)))!.pubkey, at = (v: { pubkey: string }) => currentRootOf(s.snapshot()!, s.snapshot()!.records.at(-1)!.vaults.find((x) => x.pubkey === v.pubkey)!);
    const before = new Map(first.snapshot()?.records.at(-1)?.vaults.map((v) => [v.pubkey, v.rootFp]) ?? s.snapshot()!.records[0]!.vaults.map((v) => [v.pubkey, v.rootFp]));
    for (let i = 0; i < 40 && (rootsOwed(s.snapshot()!, made.profile.person, me) !== null || await s.withHost((h) => readDeviceRemoval(h.keyStore)) !== null); i++) { await w.clock.advance(30_000); await s.settled(); }
    expect(rootsOwed(s.snapshot()!, made.profile.person, me)).toBeNull();
    const vaults = s.snapshot()!.records.at(-1)!.vaults; expect(vaults.map((v) => v.rootN)).toEqual(vaults.map(() => 2)); for (const v of vaults) expect(at(v)).not.toBe(before.get(v.pubkey));
    expect(w.count(w.guardianSigner, 'sign_event', 4469)).toBe(signed); await saves(s, made.profile.person, 2, 'private'); expect([shows(s, 1), shows(s, 2)]).toEqual([true, true]); await s.close();
    const sam = await w.open(w.tab().runtime, (await w.db.profile(child.id))!); closes.push(() => sam.close()); await saves(sam, child.person, 3, 'own'); expect(shows(sam, 3)).toBe(true); await sam.close();
    const again = await w.open(w.tab().runtime, (await w.db.profile(made.profile.id))!, { pin: PIN }); closes.push(() => again.close()); expect([shows(again, 1), shows(again, 2), shows(again, 3)]).toEqual([true, true, true]); expect(w.errors).toEqual([]);
  });
});
