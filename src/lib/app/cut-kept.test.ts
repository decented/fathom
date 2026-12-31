import { describe, expect, it } from 'vitest';
import { samHere } from '../../../test/fakes/child-world';
import type { FamilyWorld } from '../../../test/fakes/family-world';
import { inProcessLocks } from '../core';
import { openFathom } from '../core/session';
import { makeExport, restoreFromFile } from './backup';
import { publishOwn } from './exchange';
import { answerUsedBefore, signIn } from './first-run';
import { readDeviceKey } from './key-names';
import type { ProfileRow } from './profiles';
import { type RekeyPorts, rekeyProfile } from './rekey';
import type { SessionKeyStore } from './runtime-ports';

// What the screens say of an entry left out by a removal (spec 05 §6 step 3): it stays stored. Test PINs are 123456.
const PIN = '123456';

/** The ports a re-key needs, over the world (as in rekey.test.ts). */
function rekeyPorts(w: FamilyWorld): RekeyPorts {
  const keyStoreFor = (id: string): SessionKeyStore => {
    const ks = w.keyStoreFor(id);
    return Object.assign(ks, {
      keyState: async () => (w.pins.has(id) ? ('protected' as const) : ('grace' as const)),
      profileKeyCopy: () => {
        const k = w.childKeys.get(id);
        if (!k) throw new Error('no key');
        return k.slice();
      },
      setPin: async (secret: string) => void w.pins.set(id, secret),
    });
  };
  return {
    db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, pairSigner: w.signInPorts.pairSigner,
    reconnectSigner: w.main.ports.reconnectSigner, checkAllowAlways: w.signInPorts.checkAllowAlways, onError: (e) => w.errors.push(e),
    askChildPin: async () => PIN, chooseLock: async () => ({ secret: PIN, kind: 'pin' }),
  };
}

describe('an entry of the family\'s own people past a removal\'s cut', () => {
  it('is still stored after the removal, a restart, a re-key, and a restore of the backup made then', { timeout: 120_000 }, async () => {
    const c = await samHere(), { w, g, row } = c;
    await c.time();
    expect(await c.host((h) => h.fathom().closeChildDevice(h.signer, row.device))).toMatchObject({ ok: true });
    // Sam writes on, in a profile that has not heard of the removal.
    const device = (await readDeviceKey(w.innerOf(row.id)))!;
    const child = await openFathom({ store: w.store(row), keyStore: w.innerOf(row.id), locks: inProcessLocks(), clock: w.clock, rng: w.rng, device, person: c.sam, signer: null });
    const written = await child.save({ vaultOwner: c.sam, tierName: 'own', content: { type: 'entry', item: '5'.repeat(32), op: 'create', set: { date: '2026-01-02', mode: 'write', text: 'written past the cut' } } });
    if (!written.ok) throw new Error(written.reason);
    await publishOwn(w.db, row, child, w.store(row));
    await child.close();
    const id = written.event.id;
    await c.time();
    const stored = async (p: ProfileRow): Promise<boolean> => {
      const all = await w.store(p).readAll();
      return [...all.events, ...all.parked].some((r) => r.id === id);
    };
    expect(c.s.snapshot()!.ledger.status.get(id)).toEqual({ kind: 'beyond-cut' });
    expect(await stored(g), 'after the removal').toBe(true);

    await c.reopen();
    await c.time();
    expect(await stored(g), 'after a restart').toBe(true);

    await c.s.close();
    w.pins.set(g.id, PIN); // the guardian's lock is forgotten
    const rekeyed = await rekeyProfile((await w.db.profile(g.id))!, rekeyPorts(w), { onUri: () => undefined });
    if (!rekeyed.ok) throw new Error(JSON.stringify(rekeyed));
    expect(await stored(rekeyed.profile), 'after a re-key').toBe(true);

    const open = await w.open(w.tab().runtime, rekeyed.profile, { pin: PIN });
    await open.settled();
    const made = await open.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: 'fathom test' }));
    await open.close();
    if (!made.ok) throw new Error(made.reason);
    await w.db.removeProfile(rekeyed.profile.id);
    const signedIn = await signIn(w.signInPorts, { onUri: () => undefined });
    if (!signedIn.ok) throw new Error(signedIn.reason);
    await answerUsedBefore(w.db, signedIn.profile.id, true);
    const fresh = (await w.db.profile(signedIn.profile.id))!;
    const out = await restoreFromFile(fresh, made.bytes, { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError: (e) => w.errors.push(e) }, { confirmAnchor: async () => true });
    expect(out).toMatchObject({ ok: true });
    expect(await stored(fresh), 'after a restore').toBe(true);
  });
});
