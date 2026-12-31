import { render } from 'svelte/server';
import { afterEach, describe, expect, it } from 'vitest';
import { rootFingerprint } from '../core';
import { saveProblem } from '../ui/log/errors';
import { removedAs } from '../ui/shell/removed-line';
import RemovedHereLine from '../ui/settings/RemovedHereLine.svelte';
import { currentRootOf } from './tier-rotation';
import { type Family, familyOnRelay, type Phone, removeDevice, removeKidDevice } from '../../../test/fixtures/family-on-relay';

// Whole app: a parent removes a child's phone by hand, or a device of their own, and that says so (spec 15 §1, 02 §4).

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

const line = (p: Phone) => removedAs(p.session.snapshot(), { device: p.key.pubkey, role: p.name === 'sam' ? 'child' : 'guardian' });

describe('a child\'s removed phone', { timeout: 900_000 }, () => {
  it('shows the line within the usual time, refuses a save there for good, and has it after a reopening with no connection', async () => {
    const f = await familyOnRelay('says so'); open.push(f);
    const mum = await f.phone('mum'), sam = await f.phone('sam'); await f.pass(20);
    expect([line(sam), line(mum)]).toEqual([null, null]);
    await removeKidDevice(f, mum, sam.key.pubkey);
    expect(await f.until(() => line(sam) !== null, 10)).toBe(true);
    expect([line(sam), line(mum)]).toEqual(['child', null]);
    expect(render(RemovedHereLine, { props: { as: line(sam)! } }).body).toContain('connected to your family any more');
    // Nothing new is saved there, and the words for that don't ask for another try.
    const refused = await sam.session.fathom().save({ vaultOwner: f.sam.pubkey, tierName: 'own', content: { type: 'entry', item: '7'.repeat(32), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after' } } });
    expect(refused.ok ? null : saveProblem(refused)).toEqual({ id: 'errors.removedHere' });
    // Also where the item it is for has changed since.
    const stale = await sam.session.fathom().saveMany([{ vaultOwner: f.sam.pubkey, tierName: 'own', content: { type: 'entry', item: '7'.repeat(32), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after' } } }], { expectedItems: [{ vaultOwner: f.sam.pubkey, item: '7'.repeat(32), type: 'entry', factIds: ['8'.repeat(64)] }] });
    expect(stale.ok ? null : saveProblem(stale)).toEqual({ id: 'errors.removedHere' });
    await sam.close(); f.relay.away.for = () => true; f.relay.slow('facts'); f.relay.slow('wraps'); f.relay.slow('notices');
    await sam.open();
    expect(line(sam)).toBe('child');
    // Let what was held back be answered, so that the phones can be closed.
    f.relay.away.for = null; f.relay.answer('facts'); f.relay.answer('wraps'); f.relay.answer('notices');
  });
});

describe('a parent\'s removed device', { timeout: 900_000 }, () => {
  it('says so of a save also where it has no key for the vault any more, instead of sending the person to another device', async () => {
    const f = await familyOnRelay('says so too'); open.push(f);
    const mum = await f.phone('mum'), tablet = await f.phone('tablet'); await f.pass(20);
    expect((await removeDevice(f, mum, tablet.key.pubkey)).minutes).not.toBeNull();
    const vault = () => tablet.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === f.mum.pubkey)!, root = () => currentRootOf(tablet.session.snapshot()!, vault()), first = f.sc.fx.vaults.mum;
    // It has read that the vault has a new root, which it doesn't get.
    expect(await f.until(() => line(tablet) !== null && !root().startsWith(rootFingerprint(first.root)))).toBe(true);
    expect([line(tablet), await tablet.session.fathom().holdsRoot(vault().vaultId, root())]).toEqual(['parent', false]);
    const refused = await tablet.session.fathom().save({ vaultOwner: f.mum.pubkey, tierName: 'family', content: { type: 'entry', item: '7'.repeat(32), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after' } } });
    expect(refused.ok ? null : saveProblem(refused)).toEqual({ id: 'errors.removedHere' });
  });
});
