import { expect } from 'vitest';
import type { Confirmation } from '../../src/lib/app/confirm';
import { beginChildProfile, profileRequests, runChildProfile, unlistedChildProfile } from '../../src/lib/app/child-profile';
import { beginRemoveChildProfile, beginSetUpAgain, runRemoveChildProfile } from '../../src/lib/app/child-removal';
import { type AddChildInput, addChildStatus, beginAddChild, runAddChild } from '../../src/lib/app/family';
import { childProfileKeyName } from '../../src/lib/app/key-names';
import type { ProfileRow } from '../../src/lib/app/profiles';
import type { PendingOutcome, ProfileSession } from '../../src/lib/app/runtime';
import { guardianLinkTemplate, latestRecordEvent, vaultConfigFact } from '../../src/lib/app/records';
import { createVault, newId, type VaultEntry, wireJson } from '../../src/lib/core';
import { type FamilyWorld, familyWorld, receiveRecordHead, SAM } from './family-world';

type Json = Record<string, unknown>;
type Asked = Extract<Confirmation, { kind: 'remove-child-profile' }>;
export const crash = (): never => { throw Object.assign(new Error('the app stopped'), { name: 'AbortError' }); };

/** A guardian with a finished profile of Sam's on the same device (`added` false: Sam is still to be added), every step of the family flows run by hand, and everything Sam writes kept count of (spec 15 §3). */
export async function samHere(input: AddChildInput | ((w: FamilyWorld) => AddChildInput) = SAM, added = true) {
  const w = familyWorld(), g = await w.setUpGuardian();
  const signal = new AbortController().signal, sam = w.persona('sam').key.pubkey, answers = typeof input === 'function' ? input(w) : input;
  let s: ProfileSession = await w.open(w.main.runtime, g);
  const time = async (rounds = 3): Promise<void> => { for (let i = 0; i < rounds; i++) { await w.clock.advance(60_000); s.retry(); await s.settled(); } };
  const written: { id: string; device: string; text: string }[] = [], drafts: { id: string; device: string }[] = [];
  let n = 0;
  const id = (): string => (++n).toString(16).padStart(32, '7');
  /** Sam opens the profile and saves an entry: `ok`, or why not. */
  const write = async (row: ProfileRow, text: string): Promise<string> => {
    for (let i = 0; i < 5; i++) { const got = await writeOnce(row, text); if (got !== 'not-writer') return got; await time(1); } // the guardian's child pass has the profile open for a moment
    return 'not-writer';
  };
  const writeOnce = async (row: ProfileRow, text: string): Promise<string> => {
    const c = await w.open(w.tab().runtime, row);
    const r = await c.fathom().saveMany([{ vaultOwner: sam, tierName: 'own', content: { type: 'entry', item: id(), op: 'create', set: { date: '2026-01-02', mode: 'write', text } } }]);
    if (r.ok) written.push({ id: r.events[0]!.id, device: row.device, text });
    await c.settled(); await c.close();
    return r.ok ? 'ok' : r.reason;
  };
  const draft = async (row: ProfileRow): Promise<void> => {
    const store = await w.familyPorts.openStore(row.device), d = id();
    await store.putDraft({ id: d, savedAt: 1, iv: new Uint8Array(12), data: new Uint8Array(16) } as unknown as Parameters<typeof store.putDraft>[0]);
    await store.close(); drafts.push({ id: d, device: row.device });
  };
  const rows = async (): Promise<ProfileRow[]> => (await w.db.profiles()).filter((p) => p.person === sam);
  /** What is making a profile of Sam's here. */
  const requests = (): ReturnType<typeof profileRequests> => s.withHost((h) => profileRequests(h, w.db, sam));
  const texts = (): unknown[] => [...s.snapshot()!.model.items.values()].map((x) => x.result.state?.fields['text']).filter(Boolean).sort();
  const asked = (): Asked[] => w.confirms.filter((c): c is Asked => c.kind === 'remove-child-profile');
  // A removal whose question and last look count differently would ask for ever: a test then fails here instead of hanging.
  const heard = w.confirms.push.bind(w.confirms);
  w.confirms.push = (...req) => { const n = heard(...req); if (asked().length > 10) throw new Error('asked about removing a profile more than ten times'); return n; };
  const untilDone = async (run: () => Promise<PendingOutcome>, rounds = 12): Promise<PendingOutcome> => {
    let out = await run();
    for (let i = 0; i < rounds && out.status === 'waiting'; i++) { await time(1); out = await run(); }
    return out;
  };
  /** Runs a flow until the app stops at `point`. */
  const stopAt = async (point: string, run: () => Promise<PendingOutcome>): Promise<void> => {
    let stopped = false;
    w.control.checkpoint = async (at) => { if (at === point && !stopped) { stopped = true; w.control.checkpoint = null; crash(); } };
    for (let i = 0; i < 12 && !stopped; i++) { await run(); if (!stopped) await time(1); }
    expect(stopped, `reaches ${point}`).toBe(true);
  };
  const reopen = async (): Promise<void> => { w.control.checkpoint = null; await s.settled(); await s.close(); s = await w.open(w.main.runtime, (await w.db.profile(g.id))!); };
  const host = <T>(f: Parameters<ProfileSession['withHost']>[0]): Promise<T> => s.withHost(f) as Promise<T>;
  const add = { begin: () => s.withHost((h) => beginAddChild(h, w.familyPorts, answers)), run: () => s.withHost((h) => runAddChild(h, w.familyPorts, signal)) };
  const remove = { begin: (profileId: string, dropUnconfirmed = false) => s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId, dropUnconfirmed })), run: (profileId: string) => s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, profileId, signal)) };
  const again = { begin: (profileId: string) => s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId, label: 'Tablet', platform: 'web' })), run: remove.run };
  const toDevice = { begin: () => s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: sam, label: 'Tablet', platform: 'web' })), run: (profileId: string) => s.withHost((h) => runChildProfile(h, w.familyPorts, profileId, signal)) };
  w.control.nextPersona = 'sam';
  if (added) {
    expect(await add.begin()).toEqual({ ok: true });
    expect(await add.run()).toEqual({ status: 'done' });
  }
  let had: Json = {};
  const start = JSON.parse(latestRecordEvent(s.snapshot()!)!.content) as Json;
  /** Another of the guardian's devices makes its own version of the record, with `change` over it, and it wins (01 §3). */
  const receive = (change: (c: Json) => Json): Promise<string> => s.withHost((h) => receiveRecordHead(w, h, change));
  const lose = (): Promise<string> => receive((c) => {
    had = c;
    const others = (l: unknown) => (l as { pubkey: string }[]).filter((x) => x.pubkey !== sam);
    return { ...c, children: others(c['children']), vaults: others(c['vaults']), devices: Object.fromEntries(Object.entries(c['devices'] as Json).filter(([p]) => p !== sam)) };
  });
  /** A version with what the record said before the last change to Sam's place in it (or as this began) wins after all. */
  const older = (): Promise<string> => { const was = Object.keys(had).length > 0 ? had : start; return receive((c) => ({ ...c, children: was['children'], vaults: was['vaults'], devices: was['devices'] })); };
  const listAgain = (): Promise<string> => receive((c) => ({ ...c, children: had['children'], vaults: had['vaults'], devices: had['devices'] }));
  /**
   * Another of the guardian's devices has added Sam, after the record lost them or instead of this one, under a vault of its own with a device of Sam's there (01 §5). Its version wins, and
   * brings the vault's root and settings to this guardian.
   */
  const addElsewhere = async (): Promise<string> => {
    const rec = s.snapshot()!.records.at(-1)!, id = (): string => newId(w.familyPorts.rng), there = id() + id();
    const link = await w.persona('sam').signer.signEvent(guardianLinkTemplate({ guardian: g.person, familyId: rec.familyId, createdAt: w.clock.nowSeconds() }));
    const entry = await host<VaultEntry>(async (h) => (await createVault({ rng: w.familyPorts.rng, keyStore: h.keyStore, owner: sam, tierNames: ['own', 'keepers'], vaultId: id(), tierIds: { own: id(), keepers: id() } })).entry);
    const head = await receive((c) => {
      const others = (l: unknown) => (l as { pubkey: string }[]).filter((x) => x.pubkey !== sam);
      return { ...c, children: [...others(c['children']), { pubkey: sam, name: 'Sam', colour: 'teal', birth: '2016-04', links: [JSON.parse(wireJson(link as never))] }],
        vaults: [...others(c['vaults']), { pubkey: sam, vault_id: entry.vaultId, root_fp: entry.rootFp, root_n: entry.rootN, tiers: entry.tiers }], devices: { ...(c['devices'] as Json), [sam]: [there] } };
    });
    const guardians = rec.guardians.map((x) => x.pubkey);
    expect((await s.fathom().saveMany([vaultConfigFact(entry, { own: [sam, ...guardians], keepers: guardians }, entry.rootFp, '2026-01-02T00:00:00.000Z')])).ok).toBe(true);
    return head;
  };
  /** Sam's writing that is gone: deleted with its profile, with no accepted copy in the family. All of it was named in the last question about that profile. */
  const judged = new Set<string>();
  const nothingLostUnnamed = (): void => {
    for (const device of new Set(w.deletedStores)) {
      if (judged.has(device)) continue; // what the family had when it went counts, not what a later version of the record lost
      const q = asked().filter((c) => c.device === device).at(-1);
      const gone = written.filter((x) => x.device === device && s.snapshot()!.ledger.status.get(x.id)?.kind !== 'accepted').map((x) => x.text);
      if (gone.length > 0 && q?.unlisted !== true) expect(q?.lost ?? 0, `items lost: ${gone.join()}`).toBeGreaterThanOrEqual(gone.length);
      const lost = drafts.filter((d) => d.device === device);
      if (lost.length > 0) expect(q?.drafts ?? 0, 'drafts lost').toBeGreaterThanOrEqual(lost.length);
      judged.add(device);
    }
  };
  return { w, g, sam, row: (await rows())[0]!, get s() { return s; }, set s(next: ProfileSession) { s = next; }, time, write, draft, rows, requests, texts, asked, untilDone, stopAt, reopen, host, add, remove, again, toDevice, receive, lose, listAgain, older, addElsewhere, written, nothingLostUnnamed };
}
export type ChildWorld = Awaited<ReturnType<typeof samHere>>;

type Run = () => Promise<PendingOutcome>;
export interface Flow { world: () => Promise<ChildWorld>; begin: (c: ChildWorld) => Promise<Run> }
const { profile: _here, ...NO_PROFILE } = SAM;
void _here;
/** Sam's profile with one entry the guardian has confirmed, one that nobody has taken yet, and a draft. */
const writtenIn = async (): Promise<ChildWorld> => {
  const c = await samHere();
  expect(await c.write(c.row, 'confirmed')).toBe('ok'); await c.time();
  expect(await c.write(c.row, 'waiting')).toBe('ok'); await c.draft(c.row);
  return c;
};
const begun = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => { expect(r).toMatchObject({ ok: true }); return r as Extract<T, { ok: true }>; };
const add = async (c: ChildWorld): Promise<Run> => { begun(await c.add.begin()); return c.add.run; };
/** The flows that make or remove a child's profile, each from the world it starts in. */
export const FLOWS: Record<string, Flow> = {
  'adding a child': { world: () => samHere(SAM, false), begin: add },
  'adding a child the record lost': { world: async () => { const c = await writtenIn(); await c.lose(); return c; }, begin: add },
  'removing': { world: writtenIn, begin: async (c) => { begun(await c.remove.begin(c.row.id)); return () => c.remove.run(c.row.id); } },
  'setting up again': { world: async () => { const c = await writtenIn(); await c.host((h) => h.keyStore.delete(childProfileKeyName(c.row.id))); return c; }, begin: async (c) => { begun(await c.again.begin(c.row.id)); return () => c.again.run(c.row.id); } },
  '"Add a child to this device"': { world: () => samHere(NO_PROFILE), begin: async (c) => { const r = begun(await c.toDevice.begin()); return () => c.toDevice.run(r.profileId); } },
};

/** What another of the guardian's devices can do to the record while a flow is under way (01 §3). */
export const EVENTS: Record<string, (c: ChildWorld) => Promise<unknown>> = {
  'the record loses the child': (c) => c.lose(),
  'another device adds the child': (c) => c.addElsewhere(),
  'an older version of the record wins': (c) => c.older(),
};

/** The guardian comes back to a flow after such an event: it is run, the child is added again if the record has lost them, and it is run to its end. */
export async function finishAfter(c: ChildWorld, go: Run): Promise<void> {
  await c.time(1); // the guardian has Fathom open for a minute, so a child's profile follows the record
  await c.untilDone(go, 4);
  if (!c.s.snapshot()!.records.at(-1)!.children.some((x) => x.pubkey === c.sam)) {
    if (await c.host((h) => addChildStatus(h.keyStore)) === null) begun(await c.add.begin());
    expect(await c.untilDone(c.add.run), 'adding the child again').toEqual({ status: 'done' });
  }
  const end = await c.untilDone(go);
  expect(end.status, `the flow ends: ${JSON.stringify(end)}`).not.toBe('waiting');
}

/** Sam can save here, and it is confirmed. One the family doesn't have can be removed instead. When none is left, one can be made. */
export async function wayOn(c: ChildWorld, profiles: 'one' | 'any' = 'one'): Promise<void> {
  const left = async (id: string): Promise<boolean> => unlistedChildProfile(c.s.snapshot()!, (await c.w.db.profile(id))!);
  // A profile the family has already removed goes first, and a child who is not in the family is added.
  for (const row of await c.rows()) if ((c.s.snapshot()!.ledger.devices.get(row.device)?.cuts.length ?? 0) > 0) {
    if (!(await c.remove.begin(row.id)).ok) begun(await c.again.begin(row.id));
    expect(await c.untilDone(() => c.remove.run(row.id))).toEqual({ status: 'done' });
  }
  if (!c.s.snapshot()!.records.at(-1)!.children.some((x) => x.pubkey === c.sam)) {
    begun(await c.add.begin());
    expect(await c.untilDone(c.add.run)).toEqual({ status: 'done' });
  }
  if ((await c.rows()).length === 0) {
    const r = begun(await c.toDevice.begin());
    expect(await c.untilDone(() => c.toDevice.run(r.profileId))).toEqual({ status: 'done' });
  }
  let saves = 0;
  for (const row of await c.rows()) {
    if (await left(row.id)) continue;
    saves++;
    expect(await c.write(row, 'at the end')).toBe('ok'); await c.time();
    expect(c.s.snapshot()!.ledger.status.get(c.written.at(-1)!.id)?.kind).toBe('accepted');
  }
  if (profiles === 'one') expect(saves).toBe(1);
  else if (saves === 0) { // only one the family doesn't have is left: it doesn't stand in the way of a new one
    const r = begun(await c.toDevice.begin());
    expect(await c.untilDone(() => c.toDevice.run(r.profileId)), 'a new profile').toEqual({ status: 'done' });
    expect(await c.write((await c.rows()).find((x) => x.id === r.profileId)!, 'at the end')).toBe('ok'); await c.time();
  }
  expect(await c.requests(), 'nothing is left under way').toEqual([]);
  for (const row of await c.rows()) {
    begun(await c.remove.begin(row.id));
    expect(await c.untilDone(() => c.remove.run(row.id)), 'removing').toEqual({ status: 'done' });
  }
  expect(await c.rows()).toEqual([]);
}
