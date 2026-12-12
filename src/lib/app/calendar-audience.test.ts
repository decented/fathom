import { describe, expect, it } from 'vitest';
import { addChild, ADA, familyWorld, SAM, until } from '../../../test/fakes/family-world';
import { signDeterministic } from '../../../test/deterministic-sign';
import { epochKeyName, itemKey, type Snapshot } from '../core';
import { audienceRecordContent, beginCalendarAudience, cancelCalendarAudience, CALENDAR_AUDIENCE_FLOW, canCreateCalendarEvents, readCalendarAudience, readyCalendarAudiences, runCalendarAudience } from './calendar-audience';
import { familyFact, latestRecordEvent, nextRecord } from './records';
import { childProfileKeyName, writerLockName } from './key-names';
import { beginChildProfile, runChildProfile, withChildSession } from './child-profile';
import { pruneBarrier, publishOwn, takeFor } from './exchange';
import { calendarAccess } from './audience-access';
import { calendarEventDetail } from '../views/calendar';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { beginStorageMode, runStorageMode } from './storage-mode';
import { t } from '../ui/t';
import { waitingReason } from '../ui/settings/errors';
import { waitingItem } from '../ui/settings/flow-errors';
import { createCalendarRequest, moveCalendarRequests, overrideCalendarRequest, type CalendarValues } from '../ui/calendar/requests';

const signal = () => new AbortController().signal;
const fieldsOf = (snap: Snapshot, owner: string, vault: string) => snap.model.items.get(itemKey(owner, vault, 'vault.config'))!.result.state!.fields;

describe('fixed calendar audiences', () => {
  it('confirms and atomically registers an opaque tier/config without changing signed links or existing config metadata', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    const before = session.snapshot()!;
    const previous = latestRecordEvent(before)!;
    const vault = before.records.at(-1)!.vaults.find((entry) => entry.pubkey === row.person)!;
    const config = fieldsOf(before, row.person, vault.vaultId);
    let tierId = '';
    await session.withHost(async (host) => {
      const begun = await beginCalendarAudience(host, w.familyPorts, { children: [] });
      expect(begun).toMatchObject({ ok: true, pending: true, reused: false });
      if (!begun.ok) throw new Error('not begun');
      tierId = begun.tierId;
      expect(JSON.parse(audienceRecordContent(previous, row.person, tierId))).toEqual({ ...JSON.parse(previous.content), version: before.records.at(-1)!.version + 1,
        vaults: JSON.parse(previous.content).vaults.map((entry: { pubkey: string; tiers: Record<string, string> }) => entry.pubkey === row.person ? { ...entry, tiers: { ...entry.tiers, [`a:${tierId}`]: tierId } } : entry),
      });
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readCalendarAudience(host.keyStore)).toBeNull();
    });
    const after = session.snapshot()!;
    const next = after.records.at(-1)!;
    expect(next.version).toBe(before.records.at(-1)!.version + 1);
    expect(next.vaults.find((entry) => entry.pubkey === row.person)!.tiers[`a:${tierId}`]).toBe(tierId);
    const finalConfig = fieldsOf(after, row.person, vault.vaultId);
    expect(finalConfig.roots).toEqual(config.roots);
    for (const [id, value] of Object.entries(config.tiers as object)) expect((finalConfig.tiers as Record<string, unknown>)[id]).toEqual(value);
    expect(readyCalendarAudiences(after, row.person)).toEqual([{ tierId, members: [row.person], children: [] }]);
    expect(w.confirms.at(-1)).toEqual({ kind: 'calendar-audience', members: ['Alex'] });
    expect(w.errors).toEqual([]);
    await session.close();
  });

  it('leaves device set-up working: the family that holds an audience can still issue a set-up code', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    await session.withHost(async (host) => {
      expect(await beginStorageMode(host, { mode: 2, relays: ['wss://relay.one.example', 'wss://relay.two.example'], media: [] }, browserEndpointCodec)).toMatchObject({ ok: true });
      expect(await runStorageMode(host, w.familyPorts, signal())).toEqual({ status: 'done' });
    });
    expect(await session.withHost((host) => host.fathom().issueDeviceSetupSource())).toMatchObject({ kind: 'issued' });
    await session.withHost(async (host) => {
      expect(await beginCalendarAudience(host, w.familyPorts, { children: [] })).toMatchObject({ ok: true, pending: true });
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
    });
    const after = await session.withHost((host) => host.fathom().issueDeviceSetupSource());
    expect(after.kind === 'refused' ? after.reason : after.kind).toBe('issued');
    await session.close();
  });

  it('provisions only selected local children, keeps audiences fixed, and reuses an exact set without another signature', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    await addChild(w, session, 'sam', SAM);
    await addChild(w, session, 'ada', ADA);
    const record = session.snapshot()!.records.at(-1)!;
    const sam = record.children.find((child) => child.name === 'Sam')!;
    const ada = record.children.find((child) => child.name === 'Ada')!;
    const profiles = await w.db.profiles();
    const samProfile = profiles.find((profile) => profile.person === sam.pubkey)!;
    const adaProfile = profiles.find((profile) => profile.person === ada.pubkey)!;
    await session.withHost(async (host) => {
      const first = await beginCalendarAudience(host, w.familyPorts, { children: [sam.pubkey] });
      if (!first.ok) throw new Error('not begun');
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      // Registering never gives keys to a child profile on this phone (09 §3, ruling C1): the child pass does, here a manual round (Try again).
      session.retry();
      await session.settled();
      const audience = readyCalendarAudiences(session.snapshot(), row.person).find((value) => value.tierId === first.tierId)!;
      const vault = session.snapshot()!.records.at(-1)!.vaults.find((entry) => entry.pubkey === row.person)!;
      const epoch = `e1-${vault.rootFp.slice(0, 8)}`;
      expect(await w.innerOf(samProfile.id).get(epochKeyName(first.tierId, epoch))).not.toBeNull();
      expect(await w.innerOf(adaProfile.id).get(epochKeyName(first.tierId, epoch))).toBeNull();
      expect(audience.members).toEqual([row.person, sam.pubkey].sort());
      const second = await beginCalendarAudience(host, w.familyPorts, { children: [ada.pubkey] });
      if (!second.ok) throw new Error('not begun');
      expect(second.tierId).not.toBe(first.tierId);
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(readyCalendarAudiences(session.snapshot(), row.person).find((value) => value.tierId === first.tierId)).toEqual(audience);
      const count = w.count(w.guardianSigner, 'sign_event', 4464);
      const reused = await beginCalendarAudience(host, w.familyPorts, { children: [sam.pubkey] });
      // Reuse is not pending even though Sam has a profile on this phone: saving an event never waits for delivery to a child profile on this device
      // (trial 23 stall, ruling C1). It writes no progress, so the run finds nothing to do.
      expect(reused).toEqual({ ok: true, tierId: first.tierId, reused: true, pending: false });
      expect(await readCalendarAudience(host.keyStore)).toBeNull();
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
    });
    expect(w.errors).toEqual([]);
    await session.close();
  });

  it('rejects invalid/unauthorized/read-only starts and serializes two simultaneous starts before allocating progress', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    await session.withHost(async (host) => {
      const f = host.fathom();
      expect(await beginCalendarAudience({ ...host, fathom: () => ({ ...f, writable: false }) }, w.familyPorts, { children: [] })).toEqual({ ok: false, reason: 'read-only' });
      expect(await beginCalendarAudience({ ...host, profile: { ...host.profile, person: 'ab'.repeat(32) } }, w.familyPorts, { children: [] })).toEqual({ ok: false, reason: 'not-guardian' });
      for (const children of [[row.person], ['bad'], ['ab'.repeat(32), 'ab'.repeat(32)]]) expect(await beginCalendarAudience(host, w.familyPorts, { children })).toEqual({ ok: false, reason: 'invalid' });
      const starts = await Promise.all([beginCalendarAudience(host, w.familyPorts, { children: [] }), beginCalendarAudience(host, w.familyPorts, { children: [] })]);
      expect(starts.every((result) => result.ok)).toBe(true);
      expect(starts[0]).toMatchObject({ reused: false });
      expect(starts[1]).toMatchObject({ reused: true, tierId: (starts[0] as { tierId: string }).tierId });
      const snap = f.snapshot()!;
      const record = { ...snap.records.at(-1)!, managing: 'ab'.repeat(32) };
      expect(await runCalendarAudience({ ...host, fathom: () => ({ ...f, snapshot: () => ({ ...snap, records: [...snap.records.slice(0, -1), record] }) }) }, w.familyPorts, signal())).toEqual({ status: 'refused', detail: 'not-managing-guardian' });
    });
    expect(w.confirms).toEqual([]);
    await session.close();
  });

  it('recovers a stranded registration after reopen and lets a different audience finish', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    let session = await w.open(w.main.runtime, row);
    await addChild(w, session, 'sam', { ...SAM, profile: undefined });
    const sam = session.snapshot()!.records.at(-1)!.children[0]!;
    const before = session.snapshot()!.records.at(-1)!.version;
    const first = await session.withHost((host) => beginCalendarAudience(host, w.familyPorts, { children: [], draftId: 'old-event' }));
    if (!first.ok) throw new Error('registration did not begin');
    await session.close();
    session = await w.open(w.main.runtime, row);
    await session.withHost(async (host) => {
      expect(await readCalendarAudience(host.keyStore)).toMatchObject({ draftId: 'old-event', tierId: first.tierId });
      const start = () => beginCalendarAudience(host, w.familyPorts, { children: [sam.pubkey], draftId: 'next-event' });
      const refused = await runCalendarAudience({ ...host, fathom: () => ({ ...host.fathom(), snapshot: () => null }) }, w.familyPorts, signal());
      expect(refused).toEqual({ status: 'refused', detail: 'no-family-record' });
      expect(await start()).toEqual({ ok: false, reason: 'running' });
      expect(await cancelCalendarAudience(host, { draftId: 'next-event' })).toBe(false);
      expect(await cancelCalendarAudience(host, { draftId: 'old-event' })).toBe(true);
      expect(session.snapshot()!.records.at(-1)!.version).toBe(before);
      expect(await start()).toMatchObject({ ok: true, pending: true });
      expect(await cancelCalendarAudience(host, { tierId: first.tierId })).toBe(false);
      expect(await readCalendarAudience(host.keyStore)).toMatchObject({ draftId: 'next-event', children: [sam.pubkey] });
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(readyCalendarAudiences(session.snapshot(), row.person).map((a) => a.children)).toEqual([[sam.pubkey]]);
    });
    await session.close();
  });

  it('keeps shared registration with its originating draft and lets a guardian stop legacy setup', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    await session.withHost(async (host) => {
      for (const draftId of ['first-draft', undefined]) {
        const first = await beginCalendarAudience(host, w.familyPorts, { children: [], draftId });
        if (!first.ok) throw new Error('registration did not begin');
        expect(await beginCalendarAudience(host, w.familyPorts, { children: [], draftId: 'second-draft' })).toMatchObject({ tierId: first.tierId, reused: true });
        expect(await cancelCalendarAudience(host, { draftId: 'second-draft' })).toBe(false);
        expect((await readCalendarAudience(host.keyStore))?.tierId).toBe(first.tierId);
        const target = draftId ? { draftId } : { tierId: first.tierId };
        expect(await cancelCalendarAudience(host, target)).toBe(true);
        expect(await readCalendarAudience(host.keyStore)).toBeNull();
      }
    });
    await session.close();
  });

  it('declines without mutation and keeps an aborted confirmation resumable', async () => {
    const w = familyWorld({ confirm: () => false });
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    const version = session.snapshot()!.records.at(-1)!.version;
    await session.withHost(async (host) => {
      await beginCalendarAudience(host, w.familyPorts, { children: [] });
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readCalendarAudience(host.keyStore)).toBeNull();
      await beginCalendarAudience(host, w.familyPorts, { children: [] });
      const controller = new AbortController();
      w.control.confirm = () => { controller.abort(); return false; };
      expect(await runCalendarAudience(host, w.familyPorts, controller.signal)).toEqual({ status: 'waiting', cause: 'working' });
      expect(await readCalendarAudience(host.keyStore)).not.toBeNull();
    });
    expect(session.snapshot()!.records.at(-1)!.version).toBe(version);
    expect(readyCalendarAudiences(session.snapshot(), row.person)).toEqual([]);
    await session.close();
  });

  it.each(['after-persist:calendar-audience-template', 'after-persist:calendar-audience-delivery'])('reopens after %s without duplicating a tier, signature or confirmation', async (checkpoint) => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    let session = await w.open(w.main.runtime, row);
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    w.control.checkpoint = (point) => { if (point === checkpoint) throw Object.assign(new Error('asleep'), { name: 'SignerUnavailable' }); };
    let tierId = '';
    await session.withHost(async (host) => {
      const begun = await beginCalendarAudience(host, w.familyPorts, { children: [] });
      if (!begun.ok) throw new Error('not begun');
      tierId = begun.tierId;
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'signer' });
    });
    await session.close();
    w.control.checkpoint = null;
    session = await w.open(w.main.runtime, (await w.db.profile(row.id))!);
    expect(await session.withHost((host) => runCalendarAudience(host, w.familyPorts, signal()))).toEqual({ status: 'done' });
    expect(readyCalendarAudiences(session.snapshot(), row.person).map((value) => value.tierId)).toEqual([tierId]);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count + 1);
    expect(w.confirms.filter((request) => request.kind === 'calendar-audience')).toHaveLength(1);
    await session.close();
  });

  it.each(['after-persist:calendar-audience-template', 'after-sign:calendar-audience'])('reconfirms exact-base replacement at %s and preserves the intervening guardian', async (checkpoint) => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    const prev = latestRecordEvent(session.snapshot()!)!;
    const original = JSON.parse(prev.content);
    const bob = { pubkey: 'ab'.repeat(32), name: 'Bob', colour: 'green' };
    let replaced = false;
    await session.withHost(async (host) => {
      await beginCalendarAudience(host, w.familyPorts, { children: [] });
      w.control.checkpoint = async (point) => {
        if (point !== checkpoint || replaced) return;
        replaced = true;
        let replacement;
        for (let i = 1; i < 100; i++) {
          const candidate = signDeterministic({ kind: 4464, tags: [], created_at: prev.created_at - i, content: JSON.stringify({ ...original, guardians: [...original.guardians, bob] }) }, w.identity.secretKey);
          if (candidate.id < prev.id) { replacement = candidate; break; }
        }
        expect(replacement).toBeDefined();
        expect((await host.fathom().saveMany([familyFact(replacement!)])).ok).toBe(true);
      };
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect(readyCalendarAudiences(session.snapshot(), row.person)).toEqual([]);
      expect((await readCalendarAudience(host.keyStore))!.base).toBe(prev.id);
      w.control.checkpoint = null;
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(readyCalendarAudiences(session.snapshot(), row.person)[0]?.members).toEqual([row.person, bob.pubkey].sort());
    });
    expect(session.snapshot()!.records.at(-1)!.guardians).toContainEqual(bob);
    expect(w.confirms.filter((request) => request.kind === 'calendar-audience')).toHaveLength(2);
    await session.close();
  });

  it('keeps an audience ready after another guardian joins: guardians come from the record, and the same choice reuses it without signing (Ruling 6)', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    const bob = { pubkey: 'ab'.repeat(32), name: 'Bob', colour: 'green' };
    let tierId = '';
    await session.withHost(async (host) => {
      const begun = await beginCalendarAudience(host, w.familyPorts, { children: [] });
      if (!begun.ok) throw new Error('not begun');
      tierId = begun.tierId;
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      // Bob joins after the audience exists: its frozen config lists Alex only.
      const prev = latestRecordEvent(host.fathom().snapshot()!)!;
      const joined = signDeterministic({ kind: 4464, tags: [], created_at: prev.created_at + 1, content: nextRecord(prev, { guardians: [...JSON.parse(prev.content).guardians, bob] }) }, w.identity.secretKey);
      expect((await host.fathom().saveMany([familyFact(joined)])).ok).toBe(true);
    });
    const snap = session.snapshot()!;
    expect(snap.records.at(-1)!.guardians.map((guardian) => guardian.pubkey)).toContain(bob.pubkey);
    expect(readyCalendarAudiences(snap, row.person)).toEqual([{ tierId, members: [row.person, bob.pubkey].sort(), children: [] }]);
    // The managing guardian creates events; Bob, who has no audience of his own, cannot in this version (09 §11).
    expect(canCreateCalendarEvents(snap, row.person)).toBe(true);
    expect(canCreateCalendarEvents(snap, bob.pubkey)).toBe(false);
    const signed = w.count(w.guardianSigner, 'sign_event', 4464);
    await session.withHost(async (host) => {
      expect(await beginCalendarAudience(host, w.familyPorts, { children: [] })).toEqual({ ok: true, tierId, reused: true, pending: false });
    });
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(signed);
    await session.close();
  });

  it('does not hold a new audience for a busy selected local child: registration finishes, nothing is signed again, and the progress is gone', async () => {
    // Was 'retains delivery progress while a selected local child is busy and retries': before the trial 23 stall fix the run waited at stage `deliver` until
    // the local give succeeded. Now only registration gates a new tier (09 §3); the child pass delivers when the child's session is free, so a busy child
    // changes nothing here. Its delivery is pinned in calendar-audience-delivery.test.ts (test 5).
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    await addChild(w, session, 'sam', SAM);
    const sam = session.snapshot()!.records.at(-1)!.children[0]!;
    const childRow = (await w.db.profiles()).find((profile) => profile.person === sam.pubkey)!;
    const held = await w.locks.tryHold(writerLockName(childRow.device));
    expect(held).not.toBeNull();
    await session.withHost(async (host) => {
      expect(await beginCalendarAudience(host, w.familyPorts, { children: [sam.pubkey] })).toMatchObject({ ok: true, reused: false, pending: true });
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(await readCalendarAudience(host.keyStore)).toBeNull();
      const count = w.count(w.guardianSigner, 'sign_event', 4464);
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count);
    });
    held!.release();
    await session.close();
  });

  it('retains its signature when a queued record wins and reconfirms before registering on that base', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    const previous = latestRecordEvent(session.snapshot()!)!;
    await session.withHost(async (host) => {
      await beginCalendarAudience(host, w.familyPorts, { children: [] });
      w.control.checkpoint = async (point) => {
        if (point !== 'before-save:calendar-audience') return;
        w.control.checkpoint = null;
        const progress = (await readCalendarAudience(host.keyStore))!;
        const own = JSON.parse(progress.record!.wire!);
        let winner;
        for (let i = 1; i < 100; i++) {
          const candidate = signDeterministic({ kind: 4464, tags: [], created_at: progress.record!.createdAt - i, content: nextRecord(previous, {}) }, w.identity.secretKey);
          if (candidate.id < own.id) { winner = candidate; break; }
        }
        expect(winner).toBeDefined();
        expect((await host.fathom().saveMany([familyFact(winner!)])).ok).toBe(true);
      };
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect((await readCalendarAudience(host.keyStore))?.record?.wire).not.toBeNull();
      expect(readyCalendarAudiences(session.snapshot(), row.person)).toEqual([]);
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(readyCalendarAudiences(session.snapshot(), row.person)).toHaveLength(1);
      expect(w.confirms.filter((request) => request.kind === 'calendar-audience')).toHaveLength(2);
    });
    await session.close();
  });

  // Wait ruling C7 (the trial 23 path is gone at this build: the flow no longer waits on a local give). The registered flow ends at its final check, the audience is not
  // ready in the accepted record after the save, because a same-version record that wins the tie replaces it. Nothing was asked of the signer after that point.
  it('the registered flow that ends at its final check says working in the Sync panel row, never that Signet has not answered, after the run and in the marked round after it', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    const previous = latestRecordEvent(session.snapshot()!)!;
    const rows = (): string[] => session.state().scheduler.waiting.filter((x) => x.what === CALENDAR_AUDIENCE_FLOW).map((x) => `${t(waitingItem(x.what))}: ${t(waitingReason(x.reason))}`);
    const everSeen: string[] = [];
    session.subscribe((state) => { for (const x of state.scheduler.waiting) if (x.what === CALENDAR_AUDIENCE_FLOW) everSeen.push(x.reason); });
    await session.withHost(async (host) => {
      await beginCalendarAudience(host, w.familyPorts, { children: [] });
      w.control.checkpoint = async (point) => {
        if (point !== 'after-persist:calendar-audience-delivery') return;
        w.control.checkpoint = null;
        const progress = (await readCalendarAudience(host.keyStore))!;
        const own = JSON.parse(progress.record!.wire!);
        let winner;
        for (let i = 1; i < 100; i++) {
          const candidate = signDeterministic({ kind: 4464, tags: [], created_at: progress.record!.createdAt - i, content: nextRecord(previous, {}) }, w.identity.secretKey);
          if (candidate.id < own.id) { winner = candidate; break; }
        }
        expect(winner).toBeDefined();
        expect((await host.fathom().saveMany([familyFact(winner!)])).ok).toBe(true);
      };
    });
    session.addHostPending(CALENDAR_AUDIENCE_FLOW, (host, signal) => runCalendarAudience(host, w.familyPorts, signal));
    await session.settled();
    expect(w.control.checkpoint).toBeNull(); // the flow reached the delivery checkpoint, and so the final check
    expect(readyCalendarAudiences(session.snapshot(), row.person)).toEqual([]);
    expect(rows()).toEqual(['Some work: working on it']);
    expect(session.state().scheduler.waiting.find((x) => x.what === CALENDAR_AUDIENCE_FLOW)?.reason).toBe('working');
    expect(everSeen.at(-1)).toBe('working');
    const endOfRun = everSeen.length; // while the flow signed, a request was out and the row said so, truly
    // A change round that is no outside event: the run is marked, and the row is still true.
    session.addHostPending('calendar-nudge', async () => ({ status: 'done' }));
    await session.settled();
    expect(rows()).toEqual(['Some work: working on it']);
    expect(everSeen.slice(endOfRun)).not.toContain('signer-asleep');
    await session.close();
  });

  it('remerges a concurrent config edit under the same approved signature', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    const vault = session.snapshot()!.records.at(-1)!.vaults.find((entry) => entry.pubkey === row.person)!;
    const count = w.count(w.guardianSigner, 'sign_event', 4464);
    await session.withHost(async (host) => {
      await beginCalendarAudience(host, w.familyPorts, { children: [] });
      w.control.checkpoint = async (point) => {
        if (point !== 'before-save:calendar-audience') return;
        w.control.checkpoint = null;
        const fields = fieldsOf(session.snapshot()!, row.person, vault.vaultId);
        const tiers = fields.tiers as Record<string, object>;
        expect((await host.fathom().save({ vaultOwner: row.person, tierName: 'private', content: { type: 'vault.config', item: vault.vaultId, op: 'edit', set: { tiers: { ...tiers, [vault.tiers.private!]: { ...tiers[vault.tiers.private!]!, future_marker: 'preserve me' } } } } })).ok).toBe(true);
      };
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(count + 1);
      expect(w.confirms.filter((request) => request.kind === 'calendar-audience')).toHaveLength(1);
      expect((fieldsOf(session.snapshot()!, row.person, vault.vaultId).tiers as Record<string, unknown>)[vault.tiers.private!]).toMatchObject({ future_marker: 'preserve me' });
    });
    await session.close();
  });

  it('accepts owner reissue plus occurrence purge and cold reopens only the new audience history', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    let session = await w.open(w.main.runtime, row);
    await addChild(w, session, 'sam', { ...SAM, profile: undefined });
    const sam = session.snapshot()!.records.at(-1)!.children[0]!;
    const series = 'd1'.repeat(16);
    let oldIds: string[] = [];
    let target = '';
    await session.withHost(async (host) => {
      const first = await beginCalendarAudience(host, w.familyPorts, { children: [] });
      if (!first.ok) throw new Error('not begun');
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      const second = await beginCalendarAudience(host, w.familyPorts, { children: [sam.pubkey] });
      if (!second.ok) throw new Error('not begun');
      expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
      target = second.tierId;
      const values: CalendarValues = { summary: 'A visit', description: '', location: '', start: { date: '2026-10-19' }, rrule: 'FREQ=DAILY;COUNT=2', participants: [], reminders: [], status: 'confirmed', audience: first.tierId };
      const create = createCalendarRequest(session.snapshot()!, row.person, series, values)!;
      expect((await host.fathom().save(create)).ok).toBe(true);
      const override = overrideCalendarRequest(session.snapshot()!, row.person, row.person, series, '2026-10-20', { status: 'cancelled' }, w.rng)!;
      expect((await host.fathom().save(override)).ok).toBe(true);
      oldIds = [...session.snapshot()!.ledger.facts.values()].filter((fact) => fact.content.type.startsWith('cal.')).map((fact) => fact.id);
      const requests = moveCalendarRequests(session.snapshot()!, row.person, row.person, series, { ...values, audience: target }, w.rng);
      const saved = await host.fathom().saveMany(requests);
      expect(saved.ok, JSON.stringify(saved)).toBe(true);
      expect(oldIds.every((id) => session.snapshot()!.model.deleted.has(id))).toBe(true);
      await host.fathom().requestBatch();
    });
    await session.close();
    // Physical erasure additionally needs the authenticated purge batch and seven-day settle hold.
    await w.clock.advance(7 * 86_400_000 + 1000);
    session = await w.open(w.main.runtime, (await w.db.profile(row.id))!);
    const rows = await w.store(row).events();
    expect(oldIds.every((id) => rows.every((event) => event.id !== id))).toBe(true);
    const state = session.snapshot()!.model.items.get(itemKey(row.person, series, 'cal.event'))!.result;
    expect(state.refused).toEqual([]);
    expect(state.state?.fields.audience).toBe(target);
    expect(state.state?.factIds).toHaveLength(1);
    const occurrence = [...session.snapshot()!.model.items.values()].find((item) => item.type === 'cal.override' && item.result.state?.fields.event_id === series)!.result;
    expect(occurrence.refused).toEqual([]);
    expect(occurrence.state?.fields.status).toBe('cancelled');
    expect(occurrence.state?.factIds).toHaveLength(1);
    expect(w.errors).toEqual([]);
    await session.close();
  });
});

// Reissue alone is not a withdrawal protocol. The UI restricts moves to widening;
// these lower-level moves pin why delayed/initial history cannot be treated as revoked.
for (const mode of ['existing-delayed', 'new-profile'] as const) {
  it(`documents ${mode} old-event retention that makes reader withdrawal unavailable in M3`, async () => {
    const w = familyWorld();
    const guardian = await w.setUpGuardian();
    let session = await w.open(w.main.runtime, guardian);
    await addChild(w, session, 'sam', mode === 'new-profile' ? { ...SAM, profile: undefined } : SAM);
    const child = session.snapshot()!.records.at(-1)!.children[0]!;
    let oldTier = '', newTier = '', oldId = '';
    const series = 'fa'.repeat(16);
    await session.withHost(async (host) => {
      for (const children of [[child.pubkey], []]) {
        const begun = await beginCalendarAudience(host, w.familyPorts, { children });
        if (!begun.ok) throw new Error(begun.reason);
        expect(await runCalendarAudience(host, w.familyPorts, signal())).toEqual({ status: 'done' });
        if (children.length) oldTier = begun.tierId;
        else newTier = begun.tierId;
      }
    });
    let childRow = (await w.db.profiles()).find((profile) => profile.person === child.pubkey);
    // The child pass gives the registered tier's keys (registering no longer does, ruling C1); a manual round, before the child's session is held busy.
    session.retry();
    await session.settled();
    const held = childRow ? await w.locks.tryHold(writerLockName(childRow.device)) : null;
    if (childRow) expect(held).not.toBeNull();
    await session.withHost(async (host) => {
      const values: CalendarValues = { summary: 'Original future visit', description: '', location: '', start: { date: '2027-07-01' }, rrule: '', participants: [], reminders: [], status: 'confirmed', audience: oldTier };
      const saved = await host.fathom().save(createCalendarRequest(session.snapshot()!, guardian.person, series, values)!);
      if (!saved.ok) throw new Error(saved.reason);
      oldId = saved.event.id;
      const moved = await host.fathom().saveMany(moveCalendarRequests(session.snapshot()!, guardian.person, guardian.person, series, { ...values, summary: 'New guardian-only details', audience: newTier }, w.rng));
      expect(moved.ok).toBe(true);
      expect(session.snapshot()!.model.deleted.has(oldId)).toBe(true);
      await host.fathom().requestBatch();
      await publishOwn(w.db, guardian, host.fathom(), host.store);
    });
    if (childRow) expect((await w.store(childRow).events()).some((event) => event.id === oldId)).toBe(false);
    if (mode === 'new-profile') {
      const made = await session.withHost((host) => beginChildProfile(host, w.familyPorts, { child: child.pubkey, label: 'Sam later', platform: 'web' }));
      if (!made.ok) throw new Error(made.reason);
      session.addHostPending('withdrawal-test-child-profile', (host, active) => runChildProfile(host, w.familyPorts, made.profileId, active));
      await until(async () => (await w.db.profile(made.profileId)) !== null && (await session.withHost((host) => host.keyStore.get(`childprofile:${made.profileId}`))) === null, 'profile seeded');
      await session.settled();
      childRow = (await w.db.profile(made.profileId))!;
    }
    const key = await session.withHost((host) => host.keyStore.get(childProfileKeyName(childRow!.id)));
    await session.close();
    held?.release();
    expect(key).not.toBeNull();
    const received = await withChildSession(w.familyPorts, childRow!, key!, null, async (childSession) => {
      await takeFor(w.db, childRow!, childSession.fathom);
      const snap = childSession.fathom.snapshot()!;
      const epoch = `e1-${snap.records.at(-1)!.vaults.find((vault) => vault.pubkey === guardian.person)!.rootFp.slice(0, 8)}`;
      expect(childSession.fathom.canReadEpoch(oldTier, epoch)).toBe(true);
      expect(childSession.fathom.canReadEpoch(newTier, epoch)).toBe(false);
      const detail = calendarEventDetail(snap, child.pubkey, guardian.person, series, calendarAccess(snap, childSession.fathom, null));
      expect(detail?.event.summary).toBe('Original future visit');
      expect((await childSession.store.events()).some((event) => event.id === oldId)).toBe(true);
      expect(snap.model.deleted.has(oldId)).toBe(false);
    });
    expect(received.ok).toBe(true);
    await w.clock.advance(7 * 86_400_000 + 1000);
    session = await w.open(w.main.runtime, (await w.db.profile(guardian.id))!);
    expect((await w.store(guardian).events()).some((event) => event.id === oldId)).toBe(false);
    await pruneBarrier(w.db, w.store(guardian));
    await session.close();
    const retained = await withChildSession(w.familyPorts, childRow!, key!, null, async (childSession) => {
      await takeFor(w.db, childRow!, childSession.fathom);
      const snap = childSession.fathom.snapshot()!;
      expect(calendarEventDetail(snap, child.pubkey, guardian.person, series, calendarAccess(snap, childSession.fathom, null))?.event.summary).toBe('Original future visit');
      expect((await childSession.store.events()).some((event) => event.id === oldId)).toBe(true);
    });
    expect(retained.ok).toBe(true);
    expect(w.errors).toEqual([]);
    key!.fill(0);
  });
}
