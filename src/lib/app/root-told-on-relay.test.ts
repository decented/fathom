import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, opensWith, type Phone, removeDevice, save, takes } from '../../../test/fixtures/family-on-relay';
import { buildRootHello, rootFingerprint } from '../core';
import { insecureSeededRng } from '../core/ports';
import { readSealedJson, rootHelloName, writeSealedJson } from './key-names';
import { currentRootOf } from './tier-rotation';

// Whole apps on a relay: what the managing parent's phone does with a message about the other parent's vault that names a root nobody has, and how that parent's removal of the device it came from ends
// (spec 04 §6 "Which root notes count", 06 §5 (c)). The same on core sessions, with each rule by itself, is in root-nobody-has.test.ts.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const on = (p: Phone, owner: string) => { const s = p.session.snapshot()!, e = s.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!; return { record: e.rootFp, n: e.rootN, current: currentRootOf(s, e) }; };

describe('a root that only a device being removed tells the managing parent of', { timeout: 900_000 }, () => {
  it.each([['the next number: it is listed', 2], ['a number no root can have: the record stays as it is', Number.MAX_SAFE_INTEGER]] as const)('with %s; the removal ends, the parent can save, and the removed device reads nothing the child writes from then on', async (_name, n) => {
    const f = await familyOnRelay(`root told ${n}`); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'), t = f.dadLaptop, { vaultId, root } = f.sc.fx.vaults.dad, made = rootFingerprint('e7'.repeat(32)), at = rootHelloName(vaultId); await f.pass(10);
    if (n !== 2) await writeSealedJson(mum.keys, at, { v: 1, vaultId, rootFp: made, n, record: null }); // what an earlier version of Fathom had begun for it
    f.relay.publish(buildRootHello({ device: t, recipient: f.mum.pubkey, vaultId, rootFp: made, n, rng: insecureSeededRng('told'), clock: f.w.clock }));
    let kept: unknown = 'not read'; const looks = async () => { kept = await readSealedJson(mum.keys, at); };
    if (n === 2) expect(await f.until(() => on(mum, f.dad.pubkey).record === made, 60)).toBe(true);
    else { expect(await f.until(() => { void looks(); return kept === null; }, 60)).toBe(true); expect(on(mum, f.dad.pubkey)).toEqual({ record: rootFingerprint(root), n: 1, current: rootFingerprint(root) }); }
    await f.pass(15);
    expect((await removeDevice(f, dad, t.pubkey, 120)).minutes).not.toBeNull();
    // Dad's phone tells of the root it made, and the record follows.
    expect(await f.until(() => on(mum, f.dad.pubkey).record === on(dad, f.dad.pubkey).current && [mum, dad, sam].every((p) => takes(p, t.pubkey) === 'removed'), 120)).toBe(true); await f.pass(30);
    const now = on(dad, f.dad.pubkey); expect([made, rootFingerprint(root)]).not.toContain(now.current); expect(now).toEqual({ record: now.current, n: n === 2 ? 3 : 2, current: now.current });
    await save(dad, f.dad.pubkey, 22);
    for (const k of [31, 32]) { const id = await save(sam, f.sam.pubkey, k, 'own'); await f.pass(5); expect(opensWith(f, id, [t], ['dad', 'sam', 'ada'])).toBe(false); }
    expect(f.errors).toEqual([]);
  });
});
