import { afterEach, describe, expect, it } from 'vitest';
import { closeSessions, ENTRY, recordBy, type RemovalWorld, removalWorld, rootsOf, TODO, TOP, under, wires } from '../../../test/fixtures/removal-world';
import { type Fathom, parseFamilyRecord, rootFingerprint, type VerifiedEvent, wireJson } from '../core';
import { beginRemoveDevice, runRemoveDevice } from './device-removal';
import { latestRecordEvent, nextRecord } from './records';
import { routeDeviceWrap } from './wrap-router';

// A version of the family record that gives a vault's root a number no next one could follow (spec 01 §3 "A root's number"): every phone takes the same one for it, and each vault gets its next root.

afterEach(closeSessions);
const signal = () => new AbortController().signal, NOBODYS = rootFingerprint('e7'.repeat(32)), fp8 = (root: string) => rootFingerprint(root).slice(0, 8);
type Phone = Pick<RemovalWorld['phone'], 'f' | 'store'>;
/** Keeps a version of the record in the family's own place, as the phone that signs it does. */
const keep = async (f: Fathom, mum: string, familyId: string, record: VerifiedEvent) => {
  expect(await f.save({ vaultOwner: mum, tierName: 'family', content: { type: 'family', item: familyId, op: 'edit', set: { record: JSON.parse(wireJson(record)) as unknown } } })).toMatchObject({ ok: true });
};
/** What one phone made comes to another: its writing, its roots for the person's own devices and its keys for the others'. */
async function delivers(from: Phone, to: Pick<Phone, 'f'>) {
  await to.f.receive(await wires(from));
  for (let pass = 0; pass < 3; pass++) for (const row of await from.store.events()) if (row.kind === 1059) { await to.f.acceptDeviceRootEnvelope(row.wire).catch(() => undefined); await routeDeviceWrap(to.f, row.wire, signal()); }
}

describe('a record that gives the vaults\' roots a number that can\'t be theirs', () => {
  it.each([['the highest number there is, for the same roots', false, TOP], ['the highest number there is, for a root that nobody has too', true, TOP], ['number 1, for a root that nobody has too', true, 1]] as const)('%s: removing a device gives each vault its next root, and every phone writes under it', async (_name, nobodys, n) => {
    const w = await removalWorld(), { mum, sam } = { mum: w.mum, sam: w.s.fx.people.sam.pubkey }, kid = await w.child(), owners = [mum, sam];
    const v4 = recordBy(w, (v) => (owners.includes(v['pubkey'] as string) ? { ...v, root_n: n, ...(nobodys && v['pubkey'] === sam ? { root_fp: NOBODYS } : {}) } : v));
    await keep(w.lap.f, mum, w.s.fx.familyId, v4); expect((await w.lap.f.requestBatch())?.state).toBe('signed');
    // The next version changes something else and repeats the numbers as they were signed.
    const body = JSON.parse(nextRecord(v4, { guardians: parseFamilyRecord(v4)!.guardians.map((g) => (g.pubkey === mum ? { ...g, colour: 'red' } : g)) })) as { vaults: { pubkey: string; root_n: number }[] };
    expect(owners.map((owner) => body.vaults.find((v) => v.pubkey === owner)!.root_n)).toEqual([n, n]);
    const v5 = w.s.fx.signAs('mum', { kind: 4464, created_at: v4.created_at + 10, tags: [], content: JSON.stringify(body) });
    await keep(w.lap.f, mum, w.s.fx.familyId, v5); expect((await w.lap.f.requestBatch())?.state).toBe('signed');
    // One phone gets the newest first, the other the oldest.
    const its = await wires(w.lap); await w.phone.f.receive(its);
    for (const event of [...its].reverse()) for (const f of [w.tab.f, kid.f]) await f.receive([event]);
    for (const f of [w.phone.f, w.tab.f, w.lap.f, kid.f]) expect([rootsOf(f, mum).record, rootsOf(f, sam).record]).toEqual([[fp8(w.s.fx.vaults.mum.root), 1], nobodys ? [NOBODYS.slice(0, 8), 2] : [fp8(w.s.fx.vaults.sam.root), 1]]);

    expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    await delivers(w.phone, w.tab); await delivers(w.phone, kid);
    const now = owners.map((owner) => rootsOf(w.phone.f, owner).current), old = [fp8(w.s.fx.vaults.mum.root), fp8(w.s.fx.vaults.sam.root), NOBODYS.slice(0, 8)];
    for (const fp of now) expect(old).not.toContain(fp);
    // What was signed has the numbers that count, and a phone that is opened again goes by the same.
    const signed = JSON.parse(latestRecordEvent(w.phone.f.snapshot()!)!.content) as { vaults: { pubkey: string; root_n: number }[] };
    expect(owners.map((owner) => signed.vaults.find((v) => v.pubkey === owner)!.root_n)).toEqual([2, nobodys ? 3 : 2]);
    const again = await w.phone.reopen();
    for (const [i, f] of [again, w.tab.f].entries()) {
      expect(owners.map((owner) => rootsOf(f, owner).record)).toEqual([[now[0], 2], [now[1], nobodys ? 3 : 2]]);
      expect(under(await f.save({ vaultOwner: mum, tierName: 'private', content: ENTRY(20 + i) }))).toBe(`e1-${now[0]}`);
      expect(under(await f.save({ vaultOwner: sam, tierName: 'own', content: TODO(sam, 30 + i) }))).toBe(`e1-${now[1]}`);
    }
    expect(under(await kid.f.save({ vaultOwner: sam, tierName: 'own', content: ENTRY(40) }))).toBe(`e1-${now[1]}`);
  });

  it('the parent who doesn\'t manage gets the next roots too', async () => {
    const w = await removalWorld({ who: 'dad' }), dad = w.s.fx.people.dad.pubkey, mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum');
    const v4 = recordBy(w, (v) => ({ ...v, root_n: TOP }));
    await keep(mum.f, w.s.fx.people.mum.pubkey, w.s.fx.familyId, v4); expect((await mum.f.requestBatch())?.state).toBe('signed'); await w.phone.f.receive(await wires(mum));
    expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    const now = rootsOf(w.phone.f, dad).current; expect(now).not.toBe(fp8(w.s.fx.vaults.dad.root));
    expect(under(await w.phone.f.save({ vaultOwner: dad, tierName: 'private', content: ENTRY(50) }))).toBe(`e1-${now}`);
  });
});
