import { describe, expect, it, vi } from 'vitest';
import { samHere } from '../../../test/fakes/child-world';
import { ADA, addChild, familyWorld, GUARDIAN_ANSWERS, SAM } from '../../../test/fakes/family-world';
import { deviceItemId, type VerifiedEvent, wireJson } from '../core';
import type { Fathom } from '../core/session';
import { handRecord, prepareChildKeys, profileOf, unlistedChildProfile } from './child-profile';
import { setUpAgainLoss } from './child-removal';
import { childProfileKeyName } from './key-names';
import { createProfile, updateProfile } from './profiles';
import { acceptedRecordChain, guardianLinkTemplate } from './records';

// The rules a child's profile on a device follows (spec 01 §5, 02 §4, 15 §3): nothing a child wrote goes without having been named, the guardian always has a way on, and the child can save.

describe('a child the record has lost is added again while their old profile is here (01 §5)', () => {
  it.each(['added, then removed', 'removed, added, then removed again'])('%s: the new profile saves, the old one opens and says what it is, and goes with everything in it named', async (order) => {
    const c = await samHere(), { w, row } = c;
    expect(await c.write(row, 'before')).toBe('ok');
    await c.time();
    await c.lose();
    expect(await c.write(row, 'while lost')).toBe('ok');
    await c.draft(row);
    if (order.startsWith('removed')) { await c.remove.begin(row.id); expect(await c.untilDone(() => c.remove.run(row.id), 2)).not.toEqual({ status: 'done' }); }
    expect(await c.add.begin()).toEqual({ ok: true });
    expect(await c.untilDone(c.add.run)).toEqual({ status: 'done' });
    const [fresh, ...more] = (await c.rows()).filter((p) => p.id !== row.id);
    expect(more).toEqual([]);
    expect(await c.write(fresh!, 'after')).toBe('ok');
    await c.time();
    expect(c.s.snapshot()!.ledger.status.get(c.written.at(-1)!.id)).toMatchObject({ kind: 'accepted' });
    await (await w.open(w.tab().runtime, row)).close(); // still opens (what it shows once it has taken the new record is a known limit, 01 §5)
    expect(unlistedChildProfile(c.s.snapshot()!, (await w.db.profile(row.id))!)).toBe(true);
    expect(unlistedChildProfile(c.s.snapshot()!, (await w.db.profile(fresh!.id))!)).toBe(false);
    await c.remove.begin(row.id);
    expect(await c.untilDone(() => c.remove.run(row.id))).toEqual({ status: 'done' });
    expect((await c.rows()).map((p) => p.id)).toEqual([fresh!.id]);
    expect(c.asked().at(-1)).toMatchObject({ unlisted: true, drafts: 1 });
    c.nothingLostUnnamed();
    await c.s.close();
  });

  it.each(['another family\'s', 'an adult\'s'])('%s profile of the same person is not listed as the child\'s, nor marked', async (whose) => {
    const w = familyWorld(), g = await w.setUpGuardian(GUARDIAN_ANSWERS), person = w.persona('sam').key.pubkey, device = 'd1'.repeat(32);
    const other = await createProfile(w.db, { rng: w.familyPorts.rng, clock: w.clock }, { id: '1a'.repeat(16), person, device, role: whose === 'an adult\'s' ? 'adult' : 'child', name: 'Sam', colour: 'teal', lock: 'none', setup: null, familyId: whose === 'an adult\'s' ? g.familyId! : 'fa'.repeat(16), anchor: 'aa'.repeat(32) });
    const s = await w.open(w.main.runtime, g);
    await addChild(w, s, 'sam', SAM);
    const listed = s.snapshot()!.records.at(-1)!.devices[person]!;
    expect(listed).toHaveLength(1); expect(listed).not.toContain(device);
    expect((await w.db.profiles()).filter((p) => p.person === person).map((p) => p.device).sort()).toEqual([device, listed[0]].sort());
    expect((await w.db.profile(other.id))!.unlisted).toBeUndefined();
    expect((await profileOf(w.db, s.snapshot()!, person))?.device).toBe(listed[0]);
    await s.close();
  });
});

describe('a guardian who did not make it', () => {
  it('removes a profile the family doesn\'t have, holding neither its key nor anything of the add, after a question that names what goes', async () => {
    const c = await samHere(), { w, g, row } = c, bob = w.persona('bob').key.pubkey;
    await c.write(row, 'mine'); await c.draft(row);
    await c.receive((r) => ({ ...r, guardians: [...(r['guardians'] as unknown[]), { pubkey: bob, name: 'Bob', colour: 'green' }] }));
    await c.lose();
    expect(await c.add.begin()).toEqual({ ok: true });
    expect(await c.untilDone(c.add.run)).toEqual({ status: 'done' });
    // Bob's profile on the same device, as a guardian joined to the family: it has the record, and none of this guardian's keys.
    const id = 'b0'.repeat(16), device = await c.host<string>((h) => prepareChildKeys(h.keyStore, w.familyPorts, id));
    const { records, familyId } = await c.host<{ records: VerifiedEvent[]; familyId: string }>(async (h) => ({ records: await acceptedRecordChain(h.store, h.keyStore, h.fathom().snapshot()!), familyId: h.fathom().snapshot()!.records.at(-1)!.familyId }));
    await createProfile(w.db, { rng: w.familyPorts.rng, clock: w.clock }, { id, person: bob, device, role: 'guardian', name: 'Bob', colour: 'green', lock: 'none', setup: null, familyId, anchor: g.person });
    await c.s.settled(); await c.s.close();
    c.s = await w.open(w.tab().runtime, (await w.db.profile(id))!);
    await c.s.fathom().setFamily({ anchor: g.person, familyId, records });
    expect(await c.host((h) => h.keyStore.get(childProfileKeyName(row.id)))).toBeNull();
    expect(await c.remove.begin(row.id)).toEqual({ ok: true });
    expect(await c.untilDone(() => c.remove.run(row.id))).toEqual({ status: 'done' });
    expect(c.asked()).toHaveLength(1); expect(c.asked()[0]).toMatchObject({ unlisted: true, drafts: 1 });
    expect((await c.rows()).map((p) => p.id)).not.toContain(row.id);
    await c.s.close();
  });
});

describe('which cut will apply to a child\'s device (02 §4)', () => {
  const removal = (c: Awaited<ReturnType<typeof samHere>>, cut: string) => c.s.fathom().saveMany([{ vaultOwner: c.sam, tierName: 'own', content: { type: 'device', item: deviceItemId(c.row.device), op: 'edit', set: { removal: { cut, by: 'device' } } } }]);
  const cutAt = (c: Awaited<ReturnType<typeof samHere>>, n: number): string => `${n}:${c.s.snapshot()!.ledger.chainFor(c.row.device, c.sam)[n - 1]!.eventId}`;
  it.each([[1, 2], [2, 1]])('two removals, at batch %i and then at batch %i: the question counts from the earlier one', async (first, second) => {
    const c = await samHere(), { row } = c;
    for (const [i, text] of ['one', 'two'].entries()) {
      await c.write(row, text);
      for (let h = 0; h < 30 && c.s.snapshot()!.ledger.chainFor(row.device, c.sam).length <= i; h++) { await c.w.clock.advance(3_600_000); c.s.retry(); await c.s.settled(); }
    }
    expect(c.s.snapshot()!.ledger.chainFor(row.device, c.sam).length).toBeGreaterThanOrEqual(2);
    expect((await removal(c, cutAt(c, first))).ok).toBe(true);
    expect((await removal(c, cutAt(c, second))).ok).toBe(true);
    await c.remove.begin(row.id);
    expect(await c.untilDone(() => c.remove.run(row.id))).toEqual({ status: 'done' });
    await c.time();
    expect(c.s.snapshot()!.ledger.status.get(c.written[1]!.id)?.kind).not.toBe('accepted');
    expect(c.asked().at(-1)).toMatchObject({ removed: true, lost: 1 });
    c.nothingLostUnnamed();
    await c.s.close();
  });
});

describe('a request whose old profile is gone (15 §3)', () => {
  const gone = async (c: Awaited<ReturnType<typeof samHere>>): Promise<void> => {
    await c.w.familyPorts.deleteStore(c.row.device);
    await c.w.familyPorts.keyStoreFor(c.row.id).destroy();
    await c.w.db.removeProfile(c.row.id);
  };
  it('a plain removal ends', async () => {
    const c = await samHere();
    expect(await c.remove.begin(c.row.id)).toEqual({ ok: true });
    await gone(c);
    expect(await c.untilDone(() => c.remove.run(c.row.id))).toEqual({ status: 'done' });
    await c.s.close();
  });
  it('a set-up-again goes on to the new profile, and "Add a child to this device" says meanwhile that it is under way', async () => {
    const c = await samHere();
    expect(await c.again.begin(c.row.id)).toEqual({ ok: true });
    await gone(c);
    expect(await c.toDevice.begin()).toEqual({ ok: false, reason: 'running' });
    expect(await c.untilDone(() => c.again.run(c.row.id))).toEqual({ status: 'done' });
    expect(c.w.confirms.filter((x) => x.kind === 'child-device')).toHaveLength(1);
    const [fresh] = await c.rows();
    expect(await c.write(fresh!, 'in the new one')).toBe('ok');
    await c.s.close();
  });
});

describe('the mark on a profile an add left', () => {
  it('outlasts a version of the record that lists the profile and is then replaced: it can still be removed, with what is in it named', async () => {
    const c = await samHere(), { w, row } = c;
    await c.write(row, 'mine');
    await c.lose();
    await updateProfile(w.db, row.id, { unlisted: true });
    await c.listAgain(); await c.time();
    await c.lose(); await c.time();
    expect(unlistedChildProfile(c.s.snapshot()!, (await w.db.profile(row.id))!)).toBe(true);
    await c.remove.begin(row.id);
    expect(await c.untilDone(() => c.remove.run(row.id), 3)).toEqual({ status: 'done' });
    expect(c.asked().at(-1)).toMatchObject({ unlisted: true });
    c.nothingLostUnnamed();
    await c.s.close();
  });
});

describe('a guardian link that comes after the yes (15 §3)', () => {
  it('the guardian is asked again, and what the link lets their profile confirm is kept', async () => {
    const c = await samHere((x) => ({ ...SAM, links: 'skip', persona: x.persona('sam').key.pubkey })), { w, row } = c;
    await c.write(row, 'unconfirmed'); await c.time();
    await c.host((h) => h.keyStore.delete(childProfileKeyName(row.id)));
    expect(await c.again.begin(row.id)).toEqual({ ok: true });
    const rec = c.s.snapshot()!.records.at(-1)!;
    const link = await w.persona('sam').signer.signEvent(guardianLinkTemplate({ guardian: c.g.person, familyId: rec.familyId, createdAt: w.clock.nowSeconds() }));
    w.control.checkpoint = async (at) => {
      if (at !== 'after-persist:remove-child:confirmed') return;
      w.control.checkpoint = null;
      await c.receive((r) => ({ ...r, children: (r['children'] as object[]).map((x) => ({ ...x, links: [JSON.parse(wireJson(link as never))] })) }));
    };
    expect(await c.untilDone(() => c.again.run(row.id))).toEqual({ status: 'done' });
    expect(c.asked().map((q) => q.lost ?? 0)).toEqual([1, 0]);
    expect(c.s.snapshot()!.ledger.status.get(c.written[0]!.id)).toMatchObject({ kind: 'accepted' });
    await c.s.close();
  });
});

describe('a set-up-again overtaken by an add (15 §3)', () => {
  it.each([['listed', false], ['rowed', false], ['replayed', true]] as const)('stopped once the new profile is %s, it still finishes: nothing is left under way, both profiles save, and both can be removed', async (at, writes) => {
    const c = await samHere(), { w, row } = c;
    await c.host((h) => h.keyStore.delete(childProfileKeyName(row.id)));
    expect(await c.again.begin(row.id)).toEqual({ ok: true });
    await c.stopAt(`${at === 'replayed' ? 'after-effect' : 'after-persist'}:child-profile:${at}`, () => c.again.run(row.id));
    await c.reopen();
    if (writes) expect(await c.write((await c.rows())[0]!, 'half made')).toBe('ok');
    await c.lose();
    expect(await c.add.begin()).toEqual({ ok: true });
    expect(await c.untilDone(c.add.run)).toEqual({ status: 'done' });
    expect(await c.untilDone(() => c.again.run(row.id))).toEqual({ status: 'done' });
    expect(await c.requests()).toEqual([]);
    const rows = await c.rows();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(unlistedChildProfile(c.s.snapshot()!, (await w.db.profile(r.id))!)).toBe(false);
      expect(await c.write(r, 'after')).toBe('ok');
    }
    await c.time();
    for (const r of rows) {
      expect(await c.remove.begin(r.id)).toEqual({ ok: true });
      expect(await c.untilDone(() => c.remove.run(r.id))).toEqual({ status: 'done' });
    }
    expect(await c.rows()).toEqual([]);
    c.nothingLostUnnamed();
    await c.s.close();
  });
});

describe('a child who is in the family again under another vault, with their old profile here (01 §5)', () => {
  const isLeft = async (c: Awaited<ReturnType<typeof samHere>>, id: string): Promise<boolean> => unlistedChildProfile(c.s.snapshot()!, (await c.w.db.profile(id))!);

  it.each(['the record had lost them, and a second tablet added them again', 'both devices added them, and the other one won'])('%s: the old profile goes with everything in it named, and a new one is made that saves', async (how) => {
    const c = await samHere(), { row } = c;
    expect(await c.write(row, 'mine')).toBe('ok'); await c.draft(row);
    if (how.startsWith('the record')) await c.lose();
    await c.addElsewhere();
    // Told from the record itself, with no round of anything in between.
    expect(await isLeft(c, row.id)).toBe(true);
    expect(await c.remove.begin(row.id)).toEqual({ ok: true });
    expect(await c.untilDone(() => c.remove.run(row.id))).toEqual({ status: 'done' });
    expect(c.asked()).toHaveLength(1); expect(c.asked()[0]).toMatchObject({ unlisted: true, drafts: 1 });
    c.nothingLostUnnamed();
    const made = await c.toDevice.begin();
    expect(made).toMatchObject({ ok: true });
    expect(await c.untilDone(() => c.toDevice.run((made as { profileId: string }).profileId))).toEqual({ status: 'done' });
    const [fresh, ...more] = await c.rows();
    expect(more).toEqual([]);
    expect(await c.write(fresh!, 'after')).toBe('ok'); await c.time();
    expect(c.s.snapshot()!.ledger.status.get(c.written.at(-1)!.id)?.kind).toBe('accepted');
    expect(await isLeft(c, fresh!.id)).toBe(false);
    await c.s.close();
  });

  it('a version of the record that lists the old vault again and wins makes it an ordinary profile; the record\'s silence alone never makes it a leftover', async () => {
    const c = await samHere(), { row } = c;
    await c.lose();
    expect(await isLeft(c, row.id)).toBe(false);
    await c.time();
    expect((await c.w.db.profile(row.id))!.unlisted).toBeUndefined();
    await c.addElsewhere();
    expect(await isLeft(c, row.id)).toBe(true);
    await c.listAgain();
    expect(await isLeft(c, row.id)).toBe(false);
    await c.s.close();
  });

  it('once seen as such it stays marked, so that it can still be removed when the record loses the child again', async () => {
    const c = await samHere(), { row } = c;
    await c.lose(); await c.addElsewhere(); await c.time();
    expect((await c.w.db.profile(row.id))!.unlisted).toBe(true);
    await c.lose();
    expect(await isLeft(c, row.id)).toBe(true);
    await c.s.close();
  });

  it('another child\'s profile is left alone', async () => {
    const c = await samHere(), { w, row } = c;
    await addChild(w, c.s, 'ada', ADA);
    const ada = (await w.db.profiles()).find((p) => p.person === w.persona('ada').key.pubkey)!;
    await c.lose(); await c.addElsewhere(); await c.time();
    expect(await isLeft(c, row.id)).toBe(true);
    expect(await isLeft(c, ada.id)).toBe(false);
    expect((await w.db.profile(ada.id))!.unlisted).toBeUndefined();
    await c.s.close();
  });

  it('a profile made before its vault was kept is given it while the family lists its device; without that nothing is guessed', async () => {
    for (const seen of [true, false]) {
      const c = await samHere(), { w, row } = c;
      if (!seen) await c.lose(); // the update came after the family had lost the child
      const { vault: _made, ...old } = (await w.db.profile(row.id))!;
      void _made;
      await w.db.removeProfile(row.id); await w.db.addProfile(old);
      await c.time();
      if (seen) await c.lose();
      await c.addElsewhere(); await c.time();
      expect(await isLeft(c, row.id)).toBe(seen);
      await c.s.close();
    }
  });

  it('another family\'s profile of the same person is not taken for one', async () => {
    const c = await samHere(), { w, row } = c;
    await updateProfile(w.db, row.id, { familyId: 'fa'.repeat(16) });
    await c.lose(); await c.addElsewhere();
    expect(await isLeft(c, row.id)).toBe(false);
    await c.s.close();
  });
});

describe('a request whose device the record has lost (15 §3)', () => {
  /** A set-up-again stopped with its new device listed (and with its profile made, and written in), whose device a guardian then removed on purpose, before the record lost Sam and they were added again. */
  const removedMeanwhile = async (at: string): Promise<{ c: Awaited<ReturnType<typeof samHere>>; id: string }> => {
    const c = await samHere(), { w } = c;
    await c.host((h) => h.keyStore.delete(childProfileKeyName(c.row.id)));
    expect(await c.again.begin(c.row.id)).toEqual({ ok: true });
    await c.stopAt(at, () => c.again.run(c.row.id));
    await c.reopen();
    const { profileId } = (await c.requests())[0]!, device = c.s.snapshot()!.records.at(-1)!.devices[c.sam]!.at(-1)!;
    if ((await w.db.profile(profileId)) !== null) { expect(await c.write((await w.db.profile(profileId))!, 'half made')).toBe('ok'); await c.draft((await w.db.profile(profileId))!); }
    else expect((await c.s.fathom().saveMany([{ vaultOwner: c.sam, tierName: 'own', content: { type: 'device', item: deviceItemId(device), op: 'create', set: { device, label: 'Tablet', platform: 'web' } } }])).ok).toBe(true);
    expect((await c.s.fathom().saveMany([{ vaultOwner: c.sam, tierName: 'own', content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } }])).ok).toBe(true);
    await c.lose();
    expect(await c.add.begin()).toEqual({ ok: true });
    expect(await c.untilDone(c.add.run)).toEqual({ status: 'done' });
    return { c, id: profileId };
  };
  const questions = (c: Awaited<ReturnType<typeof samHere>>): number => c.w.confirms.filter((x) => x.kind === 'child-device').length;

  it('asks the ordinary question before it lists the device again', async () => {
    const { c, id } = await removedMeanwhile('after-persist:child-profile:listed'), before = questions(c);
    expect(await c.untilDone(() => c.again.run(c.row.id))).toEqual({ status: 'done' });
    expect(questions(c)).toBe(before + 1);
    expect(await c.write((await c.w.db.profile(id))!, 'after')).toBe('ok');
    await c.s.close();
  });

  it.each([['after-persist:child-profile:listed', false], ['after-effect:child-profile:replayed', true]] as const)('a no there, stopped at %s, ends it and deletes nothing the child wrote', async (at, made) => {
    const { c, id } = await removedMeanwhile(at), { w } = c;
    w.control.confirm = (q) => q.kind !== 'child-device';
    expect(await c.untilDone(() => c.again.run(c.row.id))).toMatchObject({ status: 'refused' });
    expect(await c.requests()).toEqual([]);
    const kept = await w.db.profile(id);
    expect(kept !== null).toBe(made);
    if (kept !== null) {
      await (await w.open(w.tab().runtime, kept)).close(); // its keys are there
      expect(unlistedChildProfile(c.s.snapshot()!, kept)).toBe(true);
      expect(await c.remove.begin(id)).toEqual({ ok: true });
      expect(await c.untilDone(() => c.remove.run(id))).toEqual({ status: 'done' });
      expect(c.asked().at(-1)).toMatchObject({ unlisted: true, drafts: 1 });
      c.nothingLostUnnamed();
    }
    await c.s.close();
  });
});

describe('"Remove anyway" and a guardian link that comes after the yes (15 §3)', () => {
  it('the guardian is asked again, and nothing their profile holds is dropped any more', async () => {
    const c = await samHere((x) => ({ ...SAM, links: 'skip', persona: x.persona('sam').key.pubkey })), { w, row } = c;
    await c.write(row, 'unconfirmed'); await c.time();
    expect(await c.remove.begin(row.id, true)).toEqual({ ok: true });
    const link = await w.persona('sam').signer.signEvent(guardianLinkTemplate({ guardian: c.g.person, familyId: c.s.snapshot()!.records.at(-1)!.familyId, createdAt: w.clock.nowSeconds() }));
    w.control.checkpoint = async (at) => {
      if (at !== 'after-persist:remove-child:confirmed') return;
      w.control.checkpoint = null;
      await c.receive((r) => ({ ...r, children: (r['children'] as object[]).map((x) => ({ ...x, links: [JSON.parse(wireJson(link as never))] })) }));
    };
    expect(await c.untilDone(() => c.remove.run(row.id))).toEqual({ status: 'done' });
    expect(c.asked().map((q) => [q.dropsUnconfirmedWork, q.lost ?? 0])).toEqual([[true, 1], [false, 0]]);
    expect(c.s.snapshot()!.ledger.status.get(c.written[0]!.id)).toMatchObject({ kind: 'accepted' });
    await c.s.close();
  });
});

describe('an identity\'s removal of a child\'s device whose guardian link has gone (02 §4)', () => {
  it('is void at once, so the family has no removal of the profile', async () => {
    const c = await samHere(), { row } = c;
    await c.write(row, 'mine'); await c.time();
    expect(await c.host((h) => h.fathom().closeChildDevice(h.signer, row.device))).toMatchObject({ ok: true });
    expect(await c.host((h) => setUpAgainLoss(h, c.w.familyPorts, row.id))).toMatchObject({ removed: true });
    await c.receive((r) => ({ ...r, children: (r['children'] as object[]).map((x) => ({ ...x, links: [] })) }));
    expect(c.s.snapshot()!.ledger.devices.get(row.device)?.cuts).toEqual([]);
    expect(await c.host((h) => setUpAgainLoss(h, c.w.familyPorts, row.id))).toMatchObject({ removed: false });
    await c.s.close();
  });
});

describe('a version of the record that lists the old profile wins after the child was added again (01 §3)', () => {
  it.each(['seen by the child while they were lost', 'not seen'])('the loss %s: the old profile is an ordinary one again, saves, is confirmed and can be removed, and the one the add made goes with everything named', async (how) => {
    const c = await samHere(), { w, row } = c;
    await c.lose(); await c.time();
    if (!how.startsWith('not')) await c.write(row, 'while lost');
    expect(await c.add.begin()).toEqual({ ok: true });
    expect(await c.untilDone(c.add.run)).toEqual({ status: 'done' });
    const fresh = (await c.rows()).find((p) => p.id !== row.id)!;
    expect(await c.write(fresh, 'in the new one')).toBe('ok'); await c.time();
    await c.listAgain(); await c.time();
    expect(unlistedChildProfile(c.s.snapshot()!, (await w.db.profile(row.id))!)).toBe(false);
    expect(unlistedChildProfile(c.s.snapshot()!, (await w.db.profile(fresh.id))!)).toBe(true);
    expect(await c.write(row, 'after')).toBe('ok'); await c.time();
    expect(c.s.snapshot()!.ledger.status.get(c.written.at(-1)!.id)?.kind).toBe('accepted');
    for (const p of [row, fresh]) {
      expect(await c.remove.begin(p.id)).toEqual({ ok: true });
      expect(await c.untilDone(() => c.remove.run(p.id))).toEqual({ status: 'done' });
    }
    c.nothingLostUnnamed();
    await c.s.close();
  });
});

describe('a guardian\'s copy from before the child was lost and added again (01 §3, §5)', () => {
  it('does not take the new profile for one the family doesn\'t have; nor does a profile kept without the record\'s version', async () => {
    const c = await samHere(), { row } = c, before = c.s.snapshot()!;
    await c.lose();
    expect(await c.add.begin()).toEqual({ ok: true });
    expect(await c.untilDone(c.add.run)).toEqual({ status: 'done' });
    const fresh = (await c.rows()).find((p) => p.id !== row.id)!;
    expect(unlistedChildProfile(before, fresh)).toBe(false);
    const { vaultVersion: _none, ...kept } = (await c.w.db.profile(row.id))!;
    expect(unlistedChildProfile(c.s.snapshot()!, { ...kept, unlisted: false })).toBe(false);
    await c.s.close();
  });

  it('a profile kept without the record\'s version is given it while the record lists its device', async () => {
    const c = await samHere(), { w, row } = c;
    // As a row from before the version was kept: a patch can't take a field away, so the row is written again without it.
    const { vaultVersion: _none, cursor: _cursor, published: _published, ...kept } = (await w.db.profile(row.id))!;
    await w.db.removeProfile(row.id);
    await w.db.addProfile(kept);
    expect((await w.db.profile(row.id))!.vaultVersion).toBeUndefined();
    await c.time();
    expect((await w.db.profile(row.id))!.vaultVersion).toBe(c.s.snapshot()!.records.at(-1)!.version);
    await c.s.close();
  });
});

describe('handing a child\'s profile the newest record (01 §3, 02 §4)', () => {
  it.each(['still in the family', 'removed, though the record still lists it'])('a device %s', async (how) => {
    const c = await samHere(), { row } = c, removed = how.startsWith('removed');
    await c.write(row, 'mine'); await c.time();
    if (removed) expect(await c.host((h) => h.fathom().closeChildDevice(h.signer, row.device))).toMatchObject({ ok: true });
    const rec = c.s.snapshot()!.records.at(-1)!;
    expect(rec.devices[row.person]).toContain(row.device);
    const setFamily = vi.fn(async () => undefined);
    // A profile whose own copy is behind, and has lost the child: what `handRecord` is for.
    const to = { snapshot: () => ({ records: [{ familyId: rec.familyId, version: 0, eventId: '00'.repeat(32), children: [] }] }), setFamily } as unknown as Fathom;
    await c.host((h) => handRecord({ snap: h.fathom().snapshot(), store: h.store, keyStore: h.keyStore }, to, row));
    expect(setFamily).toHaveBeenCalledTimes(removed ? 0 : 1);
    await c.s.close();
  });
});
