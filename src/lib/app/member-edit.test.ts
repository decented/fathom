import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM, until } from '../../../test/fakes/family-world';
import { familyFact, latestRecordEvent, nextRecord } from './records';
import { signDeterministic } from '../../../test/deterministic-sign';
import { itemKey } from '../core';
import { beginEditMember, cancelMemberEdit, memberEditContent, readMemberEdit, runEditMember } from './family';

const signal = () => new AbortController().signal;

describe('member names and colours (spec 01 §2–3, 15 §5)', () => {
  it('confirms a child edit, preserves signed identity and link data, advances one version and updates local picker labels', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    await addChild(w, s, 'sam', SAM);
    const before = s.snapshot()!.records.at(-1)!;
    const prev = latestRecordEvent(s.snapshot()!)!;
    const child = before.children[0]!;
    const input = { person: child.pubkey, name: '  Samuel  ', colour: 'orange' };
    const content = JSON.parse(memberEditContent(prev, input));
    const oldContent = JSON.parse(prev.content);
    expect(content).toEqual({ ...oldContent, version: before.version + 1, children: [{ ...oldContent.children[0], name: 'Samuel', colour: 'orange' }] });
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    expect(await s.withHost((h) => beginEditMember(h, input))).toEqual({ ok: true, changed: true });
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
    expect(await s.withHost((h) => runEditMember(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    expect(w.confirms.at(-1)).toEqual({ kind: 'edit-member', person: child.pubkey, name: 'Sam', colour: 'teal', nextName: 'Samuel', nextColour: 'orange' });
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count + 1);
    const after = s.snapshot()!.records.at(-1)!;
    expect(after.version).toBe(before.version + 1);
    expect(after.children[0]).toEqual({ ...child, name: 'Samuel', colour: 'orange' });
    expect(after.vaults).toEqual(before.vaults);
    expect(after.devices).toEqual(before.devices);
    expect((await w.db.profiles()).find((p) => p.person === child.pubkey)).toMatchObject({ name: 'Samuel', colour: 'orange' });
    expect(await s.withHost((h) => readMemberEdit(h.keyStore))).toBeNull();
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('lets a solo adult edit their own record and skips a normalized no-op without confirmation or a signature', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian({ kind: 'solo', style: 'journal', name: 'Alex', colour: 'teal', deviceLabel: 'Phone', platform: 'web' });
    const s = await w.open(w.main.runtime, g);
    const before = w.count(w.guardianSigner, 'sign_event', 4464);
    expect(await s.withHost((h) => beginEditMember(h, { person: g.person, name: ' Alex ', colour: 'teal' }))).toEqual({ ok: true, changed: false });
    expect(w.confirms).toEqual([]);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(before);
    expect(await s.withHost((h) => beginEditMember(h, { person: g.person, name: 'Al', colour: 'blue' }))).toEqual({ ok: true, changed: true });
    expect(await s.withHost((h) => runEditMember(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    expect(s.snapshot()!.records.at(-1)!.guardians[0]).toMatchObject({ pubkey: g.person, name: 'Al', colour: 'blue' });
    await s.close();
  });

  it('rejects unauthorized callers, unknown members and invalid fields before saving progress or asking a signer', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const input = { person: g.person, name: 'Al', colour: 'blue' };
    await s.withHost(async (h) => {
      expect(await beginEditMember({ ...h, profile: { ...h.profile, person: 'ab'.repeat(32), role: 'guardian' } }, input)).toEqual({ ok: false, reason: 'not-managing-guardian' });
      for (const patch of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(41) }, { colour: 'magenta' }, { person: 'not-a-key' }]) {
        expect(await beginEditMember(h, { ...input, ...patch })).toEqual({ ok: false, reason: 'invalid' });
      }
      expect(await beginEditMember(h, { ...input, person: 'ab'.repeat(32) })).toEqual({ ok: false, reason: 'no-member' });
      expect(await readMemberEdit(h.keyStore)).toBeNull();
    });
    expect(w.confirms).toEqual([]);
    await s.close();
  });

  it('declining confirmation saves no record, while an aborted confirmation remains resumable', async () => {
    const w = familyWorld({ confirm: () => false });
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const input = { person: g.person, name: 'Al', colour: 'blue' };
    const before = s.snapshot()!.records.at(-1)!.version;
    await s.withHost(async (h) => {
      await beginEditMember(h, input);
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readMemberEdit(h.keyStore)).toBeNull();
      await beginEditMember(h, input);
      const ctl = new AbortController();
      w.control.confirm = () => { ctl.abort(); return false; };
      expect(await runEditMember(h, w.familyPorts, ctl.signal)).toEqual({ status: 'waiting', cause: 'working' });
      expect(await readMemberEdit(h.keyStore)).not.toBeNull();
      expect(await cancelMemberEdit(h)).toBe(true);
    });
    expect(s.snapshot()!.records.at(-1)!.version).toBe(before);
    await s.close();
  });

  it('keeps an approved template over a signer timeout and reopens without another record or confirmation', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g);
    const input = { person: g.person, name: 'Al', colour: 'blue' };
    const before = w.count(w.guardianSigner, 'sign_event', 4464);
    w.control.checkpoint = (point) => { if (point === 'after-persist:edit-member-template') throw Object.assign(new Error('asleep'), { name: 'SignerUnavailable' }); };
    await s.withHost(async (h) => {
      await beginEditMember(h, input);
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'signer' });
      expect((await readMemberEdit(h.keyStore))!.record).not.toBeNull();
      expect(await cancelMemberEdit(h)).toBe(false);
    });
    await s.close();
    w.control.checkpoint = null;
    s = await w.open(w.main.runtime, (await w.db.profile(g.id))!);
    expect(await s.withHost((h) => runEditMember(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    expect(w.confirms.filter((r) => r.kind === 'edit-member')).toHaveLength(1);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(before + 1);
    expect(await s.withHost((h) => runEditMember(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(before + 1);
    await s.close();
  });

  it('rechecks authorization at execution, including a pending handover, before confirmation or signing', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const input = { person: g.person, name: 'Al', colour: 'blue' };
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    await s.withHost(async (h) => {
      await beginEditMember(h, input);
      const outsider = { ...h, profile: { ...h.profile, person: 'ab'.repeat(32) } };
      expect(await runEditMember(outsider, w.familyPorts, signal())).toEqual({ status: 'refused', detail: 'not-managing-guardian' });
      const f = h.fathom();
      const snap = f.snapshot()!;
      const record = { ...snap.records.at(-1)!, handoverTo: 'ab'.repeat(32) };
      const handover = { ...h, fathom: () => ({ ...f, snapshot: () => ({ ...snap, records: [...snap.records.slice(0, -1), record] }) }) };
      expect(await beginEditMember(handover, input)).toEqual({ ok: false, reason: 'not-managing-guardian' });
      expect(await runEditMember(handover, w.familyPorts, signal())).toEqual({ status: 'refused', detail: 'not-managing-guardian' });
      expect(await cancelMemberEdit(h)).toBe(true);
    });
    expect(w.confirms).toEqual([]);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
    await s.close();
  });

  it('asks again when the record changes during confirmation and preserves the intervening member', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    let intervened = false;
    w.control.confirm = async (req) => {
      if (req.kind === 'edit-member' && !intervened) {
        intervened = true;
        await addChild(w, s, 'sam', { ...SAM, profile: undefined });
      }
      return true;
    };
    await s.withHost(async (h) => {
      await beginEditMember(h, { person: g.person, name: 'Al', colour: 'blue' });
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect((await readMemberEdit(h.keyStore))!.record).toBeNull();
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'done' });
    });
    const rec = s.snapshot()!.records.at(-1)!;
    expect(rec.version).toBe(4);
    expect(rec.guardians[0]!.name).toBe('Al');
    expect(rec.children[0]!.name).toBe('Sam');
    expect(w.confirms.filter((r) => r.kind === 'edit-member')).toHaveLength(2);
    await s.close();
  });

  it('retains a losing signed edit and reconfirms against the winning same-version record', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const prev = latestRecordEvent(s.snapshot()!)!;
    await s.withHost(async (h) => {
      await beginEditMember(h, { person: g.person, name: 'Changed', colour: 'blue' });
      w.control.checkpoint = async (point) => {
        if (point !== 'after-persist:edit-member-template') return;
        const p = (await readMemberEdit(h.keyStore))!;
        const own = signDeterministic({ kind: 4464, tags: [], created_at: p.record!.createdAt, content: p.record!.content }, w.identity.secretKey);
        let competing;
        for (let i = 1; i < 100; i++) {
          const candidate = signDeterministic({ kind: 4464, tags: [], created_at: p.record!.createdAt - i, content: nextRecord(prev, {}) }, w.identity.secretKey);
          if (candidate.id < own.id) { competing = candidate; break; }
        }
        expect(competing).toBeDefined();
        expect((await h.fathom().saveMany([familyFact(competing!)])).ok).toBe(true);
      };
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect(s.snapshot()!.records.at(-1)!.guardians[0]!.name).toBe('Alex');
      expect((await readMemberEdit(h.keyStore))!.record!.wire).not.toBeNull();
      w.control.checkpoint = null;
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(s.snapshot()!.records.at(-1)!.guardians[0]!.name).toBe('Changed');
      expect(s.snapshot()!.records.at(-1)!.version).toBe(4);
      expect(await readMemberEdit(h.keyStore)).toBeNull();
    });
    expect(w.confirms.filter((r) => r.kind === 'edit-member')).toHaveLength(2);
    await s.close();
  });

  it.each(['after-persist:edit-member-template', 'after-sign:edit-member'])('reconfirms and preserves a same-version replacement of the approved base at %s', async (checkpoint) => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const previous = latestRecordEvent(s.snapshot()!)!;
    const content = JSON.parse(previous.content);
    const bob = { pubkey: 'ab'.repeat(32), name: 'Bob', colour: 'green' };
    let replaced = false;
    await s.withHost(async (h) => {
      await beginEditMember(h, { person: g.person, name: 'Changed', colour: 'blue' });
      w.control.checkpoint = async (point) => {
        if (point !== checkpoint || replaced) return;
        replaced = true;
        let replacement;
        for (let i = 1; i < 100; i++) {
          const candidate = signDeterministic({ kind: 4464, tags: [], created_at: previous.created_at - i, content: JSON.stringify({ ...content, guardians: [...content.guardians, bob] }) }, w.identity.secretKey);
          if (candidate.id < previous.id) { replacement = candidate; break; }
        }
        expect(replacement).toBeDefined();
        expect((await h.fathom().saveMany([familyFact(replacement!)])).ok).toBe(true);
      };
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect(s.snapshot()!.records.at(-1)!.guardians).toContainEqual(bob);
      expect(s.snapshot()!.records.at(-1)!.guardians[0]!.name).toBe('Alex');
      expect((await readMemberEdit(h.keyStore))!.base).toBe(previous.id);
      w.control.checkpoint = null;
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(s.snapshot()!.records.at(-1)!.guardians).toContainEqual(bob);
      expect(s.snapshot()!.records.at(-1)!.guardians[0]!.name).toBe('Changed');
      expect(await readMemberEdit(h.keyStore)).toBeNull();
    });
    expect(w.confirms.filter((r) => r.kind === 'edit-member')).toHaveLength(2);
    await s.close();
  });

  it('recovers the exact accepted record event when the latest family carrier holds a losing same-version event', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const previous = latestRecordEvent(s.snapshot()!)!;
    const events = ['First candidate', 'Second candidate'].map((name) => signDeterministic({ kind: 4464, tags: [], created_at: previous.created_at + 1, content: memberEditContent(previous, { person: g.person, name, colour: 'blue' }) }, w.identity.secretKey)).sort((a, b) => a.id < b.id ? -1 : 1);
    const [winner, loser] = events;
    expect((await s.fathom().saveMany([familyFact(winner!)])).ok).toBe(true);
    expect((await s.fathom().saveMany([familyFact(loser!)])).ok).toBe(true);
    const snapshot = s.snapshot()!;
    const record = snapshot.records.at(-1)!;
    expect(record.eventId).toBe(winner!.id);
    expect(snapshot.model.items.get(itemKey(g.person, record.familyId, 'family'))!.result.state!.fields['record']).toMatchObject({ id: loser!.id });
    expect(latestRecordEvent(snapshot)!.id).toBe(winner!.id);
    await s.withHost(async (h) => {
      await beginEditMember(h, { person: g.person, name: 'Final name', colour: 'green' });
      expect(await runEditMember(h, w.familyPorts, signal())).toEqual({ status: 'done' });
    });
    expect(s.snapshot()!.records.at(-1)!.guardians[0]!.name).toBe('Final name');
    await s.close();
  });

  it('a read-only tab cannot start or cancel a writer tab’s sealed edit', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const writer = await w.open(w.main.runtime, g);
    const otherTab = w.tab();
    const reader = await w.open(otherTab.runtime, g);
    expect(reader.state().readOnly).toBe(true);
    const input = { person: g.person, name: 'Changed', colour: 'blue' };
    await writer.withHost((h) => beginEditMember(h, input));
    await reader.withHost(async (h) => {
      expect(await beginEditMember(h, input)).toEqual({ ok: false, reason: 'read-only' });
      expect(await cancelMemberEdit(h)).toBe(false);
      expect(await readMemberEdit(h.keyStore)).not.toBeNull();
    });
    expect(await writer.withHost((h) => cancelMemberEdit(h))).toBe(true);
    await reader.close();
    await writer.close();
  });

  it('repairs a stale picker copy from the initial accepted snapshot without another commit', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    await w.db.updateProfile(g.id, { name: 'Stale label', colour: 'orange' });
    const s = await w.open(w.main.runtime, (await w.db.profile(g.id))!);
    await until(async () => (await w.db.profile(g.id))!.name === 'Alex', 'initial accepted labels');
    expect(await w.db.profile(g.id)).toMatchObject({ name: 'Alex', colour: 'teal' });
    await s.close();
  });

  it('a read-only tab refresh also copies the accepted snapshot’s labels without a later commit', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const writer = await w.open(w.main.runtime, g);
    const otherTab = w.tab();
    const reader = await w.open(otherTab.runtime, g);
    expect(reader.state().readOnly).toBe(true);
    await writer.withHost(async (h) => {
      await beginEditMember(h, { person: g.person, name: 'Changed', colour: 'blue' });
      await runEditMember(h, w.familyPorts, signal());
    });
    await w.db.updateProfile(g.id, { name: 'Stale label', colour: 'orange' });
    await w.clock.advance(2000);
    otherTab.env.emit('focus');
    await until(() => reader.snapshot()!.records.at(-1)!.guardians[0]!.name === 'Changed', 'read-only accepted record refresh');
    await until(async () => (await w.db.profile(g.id))!.name === 'Changed', 'read-only accepted labels');
    expect(await w.db.profile(g.id)).toMatchObject({ name: 'Changed', colour: 'blue' });
    await reader.close();
    await writer.close();
  });

  it('updates picker copies when an accepted record reaches another profile through exchange', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const guardian = await w.open(w.main.runtime, g);
    await addChild(w, guardian, 'sam', SAM);
    const childRow = (await w.db.profiles()).find((p) => p.role === 'child')!;
    const childTab = w.tab();
    const child = await w.open(childTab.runtime, childRow);
    await guardian.withHost(async (h) => {
      await beginEditMember(h, { person: childRow.person, name: 'Samuel', colour: 'blue' });
      await runEditMember(h, w.familyPorts, signal());
    });
    await guardian.settled();
    // Restore an old picker copy to prove that the receiving runtime refreshes it from its accepted record too.
    await w.db.updateProfile(childRow.id, { name: 'Old label' });
    childTab.env.set({ visible: false });
    childTab.env.set({ visible: true });
    await until(async () => (await w.db.profile(childRow.id))!.name === 'Samuel', 'exchange record labels');
    expect(child.snapshot()!.records.at(-1)!.children[0]!.name).toBe('Samuel');
    await child.close();
    await guardian.close();
  });
});
