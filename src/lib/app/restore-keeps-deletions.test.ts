import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone } from '../../../test/fixtures/family-on-relay';
import { type AnyPhone, backupOf, restoredPhone } from '../../../test/fixtures/restored-family';
import { type Device, editEntry, editProject, idOf, newEntry, newProject, reads, snapOf, write } from '../../../test/fixtures/two-adults';
import { deleteEntryRequest } from '../ui/log/requests';
import { entryDetail, projectDetail } from '../views';

// With sync on, what a person deleted or made private after the backup stays deleted and private when they restore it (spec 02 §2 "The relays are read before the cut"): the file still holds it as it was.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

const KEPT = idOf(0xb0), GONE = idOf(0xb1), UNLINKED = idOf(0xb2), INSIDE = idOf(0xb3), LATE = idOf(0xb4), SHARED = idOf(0xc1), TAKEN_BACK = idOf(0xc2);
/** A phone, as the forms' builders take one (`two-adults.ts`). */
const as = (p: AnyPhone): Device => ({ f: p.session.fathom(), person: p.session.profile.person }) as unknown as Device;
/** What a phone's pages show of the owner's five entries and of the project taken back. */
const pages = (p: AnyPhone, owner: string) => {
  const d = as(p), text = (id: string) => entryDetail(snapOf(d), owner, id, d.person)?.form.text ?? null;
  return { kept: text(KEPT), gone: text(GONE), unlinked: text(UNLINKED), inside: text(INSIDE), late: text(LATE), project: projectDetail(snapOf(d), owner, TAKEN_BACK, d.person)?.project.description ?? null };
};

describe('what was deleted or made private after the backup', { timeout: 900_000 }, () => {
  it.each([['managing', 'mum', 0], ['other', 'dad', 0], ['managing', 'mum', 12], ['other', 'dad', 12]] as const)('stays so when the %s parent (%s) restores it %i days later, and the other is given none of the private words', async (_name, who, later) => {
    const f = await familyOnRelay(`deleted and private: ${who} ${later}`, { oneOfDads: true }); open.push(f);
    const phones: Record<'mum' | 'dad', Phone> = { mum: await f.phone('mum'), dad: await f.phone('dad') }, old = phones[who], other = phones[who === 'mum' ? 'dad' : 'mum'], owner = f[who].pubkey, mine = as(old);
    phones.mum.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never); await f.pass(15);
    await newProject(mine, SHARED, 'Shared', 'for all', true); await newProject(mine, TAKEN_BACK, 'Taken back', 'old words', true);
    for (const [id, text, project] of [[KEPT, 'kept', SHARED], [GONE, 'deleted later', SHARED], [UNLINKED, 'old words', SHARED], [INSIDE, 'old words', TAKEN_BACK]] as const) await newEntry(mine, id, 'Title', text, [project]);
    await f.until(() => pages(other, owner).inside !== null, 60); const file = await backupOf(f, old); await f.pass(2);

    await write(mine, [deleteEntryRequest(snapOf(mine), owner, GONE)]); await editEntry(mine, { projectIds: [] }, UNLINKED); await editProject(mine, { shared: false }, TAKEN_BACK);
    await editEntry(mine, { text: 'SECRET unlinked' }, UNLINKED); await editEntry(mine, { text: 'SECRET inside' }, INSIDE); await editProject(mine, { description: 'SECRET project' }, TAKEN_BACK); await newEntry(mine, LATE, 'Title', 'after the backup', [SHARED]);
    expect(await f.until(() => pages(other, owner).late !== null && pages(other, owner).gone === null, 60)).toBe(true); await f.pass(20);
    // Twelve days on, the events those had before are erased (05 §7).
    for (let day = 0; day < later; day++) { await f.w.clock.advance(86_400_000); await f.pass(20); }
    const was = [pages(old, owner), pages(other, owner)]; expect(was[0]).toEqual({ kept: 'kept', gone: null, unlinked: 'SECRET unlinked', inside: 'SECRET inside', late: 'after the backup', project: 'SECRET project' }); expect(reads(as(other), 'SECRET')).toBe(0);
    await old.close();

    const restored = await restoredPhone(f, who, file); expect(await restored.finish()).not.toBeNull(); await f.pass(30); await setTimeout(20);
    expect([pages(restored, owner), pages(other, owner)]).toEqual(was);
    // What they write in it next is private too, and what they share still arrives.
    const [typed] = await editEntry(as(restored), { text: 'SECRET typed after' }, UNLINKED); expect(snapOf(as(restored)).ledger.facts.get(typed!)!.tierName).toBe('private');
    const next = idOf(0xb5); await newEntry(as(restored), next, 'Title', 'shared after', [SHARED]);
    expect(await f.until(() => entryDetail(snapOf(as(other)), owner, next, other.session.profile.person)?.form.text === 'shared after', 120)).toBe(true);
    expect(reads(as(other), 'SECRET')).toBe(0); expect(pages(restored, owner).unlinked).toBe('SECRET typed after');
  });
});
