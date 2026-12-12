import { HEX32, HEX64, itemKey, loadKeyRing, newId, parseEpochId, parseFamilyRecord, parseWire, type FamilyRecord, type KeyStore, type SaveRequest, type Snapshot, type VaultEntry, type VerifiedEvent, verifySignedEvent, wireJson } from '../core';
import { isPlainObject } from '../core/facts/content';
import { ask, haltFlow, liveFathom, readRecordSlot, runGuarded, saved, stop, trackedFlow, type ChildPorts, type RecordSlot } from './child-profile';
import { CALENDAR_AUDIENCE_NAME, CorruptValue, readSealedJson, writeSealedJson } from './key-names';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import { tierIn } from './readership';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';

export const CALENDAR_AUDIENCE_FLOW = 'calendar-audience';
export type CalendarAudiencePorts = Pick<ChildPorts, 'db' | 'locks' | 'clock' | 'rng' | 'openChildKeyStore' | 'openStore' | 'confirm' | 'checkpoint' | 'onError' | 'timers' | 'env'>;
export interface CalendarAudience { tierId: string; members: readonly string[]; children: readonly string[] }
export interface CalendarAudienceProgress extends CalendarAudience {
  v: 1;
  draftId?: string;
  owner: string;
  vaultId: string;
  stage: 'register' | 'deliver';
  base: string | null;
  record: RecordSlot | null;
}
export type BeginCalendarAudienceResult = { ok: true; tierId: string; reused: boolean; pending: boolean }
  | { ok: false; reason: 'read-only' | 'no-family' | 'not-guardian' | 'not-managing-guardian' | 'no-vault' | 'invalid' | 'running' };

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, index) => value === b[index]);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string' && HEX64.test(item)) && new Set(value).size === value.length;
const canRegister = (record: FamilyRecord, person: string) => record.managing === person && record.handoverTo === null && record.guardians.some((guardian) => guardian.pubkey === person);
const configState = (snap: Snapshot, owner: string, vaultId: string) => snap.model.items.get(itemKey(owner, vaultId, 'vault.config'))?.result.state ?? null;

/** Only authenticated, unambiguous a:<id> mappings with complete fixed membership/epoch metadata are ready.
 * Delivery to a child profile on this device never gates a save (09 §3): the child pass gives that profile every audience tier of this guardian that lists it
 * (15 §3, 04 §5), F8-guarded. Only registration gates a new tier: a matching pending flow must register before the editor uses its tier.
 * Guardians come from the accepted record (Ruling 6, 09 §3): every guardian is a member of every guardian's audience tiers, so an audience registered before a
 * guardian joined stays ready, and its `members` here are the record's guardians plus the children its config lists (the config decides only the children). */
export function readyCalendarAudiences(snap: Snapshot | null, owner: string): readonly CalendarAudience[] {
  const record = snap?.records.at(-1);
  const vault = record?.vaults.find((entry) => entry.pubkey === owner);
  if (!snap || !record || !vault || !record.guardians.some((guardian) => guardian.pubkey === owner)) return [];
  const state = configState(snap, owner, vault.vaultId);
  if (!state || state.tombstoned || state.fields.vault !== vault.vaultId || !isPlainObject(state.fields.tiers)) return [];
  const family = new Set([...record.guardians, ...record.children].map((member) => member.pubkey));
  const result: CalendarAudience[] = [];
  for (const [name, tierId] of Object.entries(vault.tiers)) {
    if (name !== `a:${tierId}` || !HEX32.test(tierId) || tierIn(record, tierId)?.owner !== owner) continue;
    const tier = state.fields.tiers[tierId];
    if (!isPlainObject(tier) || tier.name !== name || !strings(tier.members) || !tier.members.every((member) => family.has(member)) || !Array.isArray(tier.epochs) || tier.epochs.length === 0) continue;
    if (!tier.epochs.every((epoch) => isPlainObject(epoch) && typeof epoch.id === 'string' && typeof epoch.root_fp === 'string' && HEX64.test(epoch.root_fp) && parseEpochId(epoch.id)?.fp8 === epoch.root_fp.slice(0, 8))) continue;
    const listed = tier.members, children = record.children.filter((child) => listed.includes(child.pubkey)).map((child) => child.pubkey).sort();
    result.push({ tierId, members: [...record.guardians.map((guardian) => guardian.pubkey), ...children].sort(), children });
  }
  return result.sort((a, b) => a.tierId < b.tierId ? -1 : a.tierId > b.tierId ? 1 : 0);
}

/** Whether `person` can create a calendar event in this version (09 §11): the managing guardian (who may register a new audience), or a guardian with an
 * audience of their own vault ready to reuse. Another guardian, once joined, has none, so cannot; they read and edit others' events (Ruling 6). */
export function canCreateCalendarEvents(snap: Snapshot | null, person: string): boolean {
  const record = snap?.records.at(-1);
  if (!record || !record.guardians.some((guardian) => guardian.pubkey === person)) return false;
  return canRegister(record, person) || readyCalendarAudiences(snap, person).length > 0;
}

export async function readCalendarAudience(keyStore: KeyStore): Promise<CalendarAudienceProgress | null> {
  const raw = await readSealedJson(keyStore, CALENDAR_AUDIENCE_NAME);
  if (raw === null) return null;
  if (raw.v !== 1 || typeof raw.owner !== 'string' || !HEX64.test(raw.owner) || typeof raw.vaultId !== 'string' || !HEX32.test(raw.vaultId)
    || typeof raw.tierId !== 'string' || !HEX32.test(raw.tierId) || !strings(raw.children) || !strings(raw.members)
    || (raw.stage !== 'register' && raw.stage !== 'deliver') || !(raw.base === null || (typeof raw.base === 'string' && HEX64.test(raw.base)))) throw new CorruptValue(CALENDAR_AUDIENCE_NAME);
  return { v: 1, ...(typeof raw.draftId === 'string' ? { draftId: raw.draftId } : {}), owner: raw.owner, vaultId: raw.vaultId, tierId: raw.tierId, children: [...raw.children].sort(), members: [...raw.members].sort(), stage: raw.stage, base: raw.base, record: readRecordSlot(raw.record) };
}
const write = (keyStore: KeyStore, progress: CalendarAudienceProgress) => writeSealedJson(keyStore, CALENDAR_AUDIENCE_NAME, { ...progress });

function freshTier(record: FamilyRecord, ports: Pick<ChildPorts, 'rng'>): string {
  const used = new Set(record.vaults.flatMap((entry) => [entry.vaultId, ...Object.values(entry.tiers)]));
  for (let attempt = 0; attempt < 8; attempt++) { const id = newId(ports.rng); if (!used.has(id)) return id; }
  throw new Error('could not allocate a distinct audience tier');
}

const beginnings = new WeakMap<object, Promise<void>>();
/** Serialize local starts before sealed progress exists; the profile writer lock excludes starts in other tabs. */
async function serialStart<T>(keyStore: KeyStore, body: () => Promise<T>): Promise<T> {
  const previous = beginnings.get(keyStore) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  beginnings.set(keyStore, pending);
  await previous;
  try { return await body(); } finally { release(); if (beginnings.get(keyStore) === pending) beginnings.delete(keyStore); }
}

/** Stop only the registration shown to the guardian. A completed record and its audience remain usable. */
export function cancelCalendarAudience(host: SessionHost, target: { tierId: string } | { draftId: string }): Promise<boolean> {
  return serialStart(host.keyStore, async () => {
    const matches = async () => {
      const pending = await readCalendarAudience(host.keyStore);
      if (!host.fathom().writable) throw new Error('Calendar sharing setup is read-only');
      return pending !== null && pending.owner === host.profile.person &&
        ('tierId' in target ? pending.tierId === target.tierId : pending.draftId === target.draftId);
    };
    if (!(await matches())) return false;
    const resume = await haltFlow(host.keyStore, CALENDAR_AUDIENCE_FLOW);
    try {
      if (!(await matches())) return false;
      await host.keyStore.delete(CALENDAR_AUDIENCE_NAME);
      return true;
    } finally { resume(); }
  });
}

/** Start a fixed audience for this guardian's own vault. Other guardians can reuse a previously registered exact set.
 * New registrations require the managing guardian; no membership edit or rotation is performed. */
export function beginCalendarAudience(host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>, ports: Pick<CalendarAudiencePorts, 'rng'>, input: { children: readonly string[]; draftId?: string }): Promise<BeginCalendarAudienceResult> {
  return serialStart(host.keyStore, async () => {
    const f = host.fathom();
    if (!f.writable) return { ok: false, reason: 'read-only' };
    const snap = f.snapshot();
    const record = snap?.records.at(-1);
    if (!snap || !record) return { ok: false, reason: 'no-family' };
    const owner = host.profile.person;
    if (!record.guardians.some((guardian) => guardian.pubkey === owner)) return { ok: false, reason: 'not-guardian' };
    if (!strings(input.children) || !input.children.every((person) => record.children.some((child) => child.pubkey === person))) return { ok: false, reason: 'invalid' };
    const children = [...input.children].sort();
    const vault = record.vaults.find((entry) => entry.pubkey === owner && Object.hasOwn(entry.tiers, 'private'));
    if (!vault) return { ok: false, reason: 'no-vault' };
    const pending = await readCalendarAudience(host.keyStore);
    if (pending) return pending.owner === owner && same(pending.children, children)
      ? { ok: true, tierId: pending.tierId, reused: true, pending: true } : { ok: false, reason: 'running' };
    const members = [...record.guardians.map((guardian) => guardian.pubkey), ...children].sort();
    const existing = readyCalendarAudiences(snap, owner).find((audience) => same(audience.members, members));
    if (!existing && !canRegister(record, owner)) return { ok: false, reason: 'not-managing-guardian' };
    const tierId = existing?.tierId ?? freshTier(record, ports);
    // Reuse is never pending and writes no progress, whether or not a selected child has a profile on this device: that child receives the keys from the
    // child pass, not from the save (09 §3). Only a new audience waits, for its registration.
    if (existing) return { ok: true, tierId, reused: true, pending: false };
    if (!host.fathom().writable) return { ok: false, reason: 'read-only' };
    await write(host.keyStore, { v: 1, ...(input.draftId ? { draftId: input.draftId } : {}), owner, vaultId: vault.vaultId, tierId, children, members, stage: 'register', base: null, record: null });
    return { ok: true, tierId, reused: false, pending: true };
  });
}

/** Keep signed record fields (including unknown forward-compatible fields) and guardian-link events verbatim. */
export function audienceRecordContent(prev: VerifiedEvent, owner: string, tierId: string): string {
  const record = parseFamilyRecord(prev);
  if (!record || !HEX32.test(tierId)) throw new Error('invalid audience record');
  const places = record.vaults.flatMap((entry) => Object.entries(entry.tiers).filter(([, id]) => id === tierId));
  if (places.length > 1) throw new Error('ambiguous audience id');
  const existing = tierIn(record, tierId);
  if (existing && (existing.owner !== owner || existing.name !== `a:${tierId}`)) throw new Error('audience id already registered elsewhere');
  const vaults = record.vaults.map((entry) => entry.pubkey === owner ? { ...entry, tiers: { ...entry.tiers, [`a:${tierId}`]: tierId } } : entry);
  const checked = JSON.parse(nextRecord(prev, { vaults }));
  const raw = JSON.parse(prev.content);
  return JSON.stringify({ ...raw, version: checked.version, vaults: raw.vaults.map((entry: { pubkey: string; tiers: Record<string, string> }) => entry.pubkey === owner ? { ...entry, tiers: { ...entry.tiers, [`a:${tierId}`]: tierId } } : entry) });
}

// Match core keyring's current-root rule: a unique highest successor n wins; a tie keeps the signed record root.
function currentRoot(vault: VaultEntry, roots: Record<string, unknown>): string {
  let best: { fp: string; n: number }[] = [];
  for (const [fp, info] of Object.entries(roots)) {
    if (!HEX64.test(fp) || !isPlainObject(info) || info.current !== true || !Number.isInteger(info.n) || (info.n as number) <= vault.rootN || fp === vault.rootFp) continue;
    const root = { fp, n: info.n as number };
    if (!best.length || root.n > best[0]!.n) best = [root]; else if (root.n === best[0]!.n) best.push(root);
  }
  return best.length === 1 ? best[0]!.fp : vault.rootFp;
}

async function configRequest(host: SessionHost, snap: Snapshot, record: FamilyRecord, p: CalendarAudienceProgress, ports: Pick<CalendarAudiencePorts, 'clock'>): Promise<SaveRequest> {
  const vault = record.vaults.find((entry) => entry.pubkey === p.owner && entry.vaultId === p.vaultId)!;
  const state = configState(snap, p.owner, p.vaultId);
  if (state && (state.tombstoned || state.fields.vault !== p.vaultId || !isPlainObject(state.fields.roots) || !isPlainObject(state.fields.tiers))) throw new CorruptValue('vault.config');
  const roots = state?.fields.roots as Record<string, unknown> | undefined;
  const tiers = { ...(state?.fields.tiers as Record<string, unknown> | undefined) };
  const held = tiers[p.tierId];
  if (held !== undefined && (!isPlainObject(held) || !strings(held.members) || !same([...held.members].sort(), p.members))) throw new Error('audience membership changed; a fixed audience cannot be edited');
  const configs = new Map<string, unknown>();
  for (const entry of record.vaults) {
    const fields = configState(snap, entry.pubkey, entry.vaultId)?.fields;
    if (fields) configs.set(entry.vaultId, fields);
  }
  const ring = await loadKeyRing({ keyStore: host.keyStore, record, vaultConfigs: configs, recipientPerson: host.profile.person, records: snap.records });
  try {
    const selected = ring.writeTier(p.owner, 'audience', p.tierId);
    if (!selected) return stop({ status: 'refused', detail: 'no-key' });
    selected.key.fill(0);
    const rootFp = currentRoot(vault, roots ?? {});
    tiers[p.tierId] = held ?? { name: `a:${p.tierId}`, members: [...p.members], epochs: [{ id: selected.epochId, root_fp: rootFp }] };
  } finally { ring.close(); }
  return { vaultOwner: p.owner, tierName: 'private', content: { type: 'vault.config', item: p.vaultId, op: state ? 'edit' : 'create', set: state ? { tiers } : {
    vault: p.vaultId, roots: { [vault.rootFp]: { current: true, n: vault.rootN, created: new Date(ports.clock.nowSeconds() * 1000).toISOString() } }, tiers,
  } } };
}

const runs = new WeakMap<object, Promise<PendingOutcome>>();
/** Confirmation, signature and config are durable before effects. Record+config commit atomically. Nothing is delivered here: keys reach a child profile on this device through the child pass. */
export function runCalendarAudience(host: SessionHost, ports: CalendarAudiencePorts, signal: AbortSignal): Promise<PendingOutcome> {
  const running = runs.get(host.keyStore);
  if (running) return running;
  const run = trackedFlow(host.keyStore, CALENDAR_AUDIENCE_FLOW, signal, (s) => runGuarded(async () => {
    let p = await readCalendarAudience(host.keyStore);
    if (!p) return { status: 'done' };
    let snap = liveFathom(host, s).snapshot();
    let record = snap?.records.at(-1);
    if (!snap || !record) return { status: 'refused', detail: 'no-family-record' };
    if (host.profile.person !== p.owner || !record.guardians.some((guardian) => guardian.pubkey === p!.owner)) return { status: 'refused', detail: 'not-guardian' };
    if (!record.vaults.some((vault) => vault.pubkey === p!.owner && vault.vaultId === p!.vaultId)) return { status: 'refused', detail: 'no-vault' };
    if (!p.children.every((person) => record!.children.some((child) => child.pubkey === person))) return { status: 'refused', detail: 'audience-member-removed' };
    const members = [...record.guardians.map((guardian) => guardian.pubkey), ...p.children].sort();
    const ready = readyCalendarAudiences(snap, p.owner).find((audience) => same(audience.members, members));
    if (ready) {
      p = { ...p, tierId: ready.tierId, members, stage: 'deliver' };
      await write(host.keyStore, p);
    } else {
      if (!canRegister(record, p.owner)) return { status: 'refused', detail: 'not-managing-guardian' };
      if (p.stage === 'deliver' || !same(p.members, members)) {
        const fields = configState(snap, p.owner, p.vaultId)?.fields;
        const configured = isPlainObject(fields?.tiers) && Object.hasOwn(fields.tiers, p.tierId);
        p = { ...p, tierId: configured ? freshTier(record, ports) : p.tierId, members, stage: 'register', base: null, record: null };
      }
      if (!p.record || p.base !== record.eventId || p.record.version !== record.version + 1) {
        if (!(await ask(ports.confirm({ kind: 'calendar-audience', members: members.map((person) => [...record!.guardians, ...record!.children].find((member) => member.pubkey === person)!.name) }, s), s))) {
          if (s.aborted) return { status: 'waiting', cause: 'working' };
          await host.keyStore.delete(CALENDAR_AUDIENCE_NAME);
          return { status: 'done' };
        }
        if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== record.eventId) return { status: 'waiting', cause: 'working' };
        const prev = latestRecordEvent(snap);
        if (!prev) return { status: 'refused', detail: 'no-family-record' };
        p = { ...p, base: record.eventId, record: { content: audienceRecordContent(prev, p.owner, p.tierId), version: record.version + 1, createdAt: ports.clock.nowSeconds(), wire: null } };
        await write(host.keyStore, p);
        await ports.checkpoint?.('after-persist:calendar-audience-template');
      }
      if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== p.base) return { status: 'waiting', cause: 'working' };
      let signed = p.record!.wire ? verifySignedEvent(parseWire(p.record!.wire)) : null;
      if (p.record!.wire && !signed) throw new CorruptValue(CALENDAR_AUDIENCE_NAME);
      if (!signed) {
        signed = await ask(signRecord(host.signer, p.record!.content, p.record!.createdAt), s);
        await ports.checkpoint?.('after-sign:calendar-audience');
        p = { ...p, record: { ...p.record!, wire: wireJson(signed) } };
        await write(host.keyStore, p);
      }
      snap = liveFathom(host, s).snapshot();
      if (!snap || snap.records.at(-1)?.eventId !== p.base) return { status: 'waiting', cause: 'working' };
      const parsed = parseFamilyRecord(signed);
      if (!parsed) throw new CorruptValue(CALENDAR_AUDIENCE_NAME);
      const beforeConfig = configState(snap, p.owner, p.vaultId);
      const config = await configRequest(host, snap, parsed, p, ports);
      await ports.checkpoint?.('before-save:calendar-audience');
      const result = await liveFathom(host, s).saveMany([familyFact(signed), config], { expectedRecord: p.base!, expectedItems: [{ vaultOwner: p.owner, item: p.vaultId, type: 'vault.config', factIds: beforeConfig?.factIds ?? null }] });
      if (!result.ok && result.reason === 'refused' && ['stale-family-record', 'stale-item'].includes(result.detail ?? '')) return { status: 'waiting', cause: 'working' };
      saved(result);
      snap = liveFathom(host, s).snapshot();
      if (!snap?.records.some((entry) => entry.eventId === signed.id) || !readyCalendarAudiences(snap, p.owner).some((audience) => audience.tierId === p!.tierId && same(audience.members, p!.members))) return { status: 'waiting', cause: 'working' };
      p = { ...p, stage: 'deliver' };
      await write(host.keyStore, p);
      await ports.checkpoint?.('after-persist:calendar-audience-delivery');
    }
    // A late same-version losing carrier is never a reason to provision an unregistered audience.
    snap = liveFathom(host, s).snapshot();
    record = snap?.records.at(-1);
    if (!record || !readyCalendarAudiences(snap, p.owner).some((audience) => audience.tierId === p!.tierId && same(audience.members, p!.members))) return { status: 'waiting', cause: 'working' };
    // Stage `deliver` with the audience ready: nothing left to wait for. A progress sealed at this stage by a build that gated the save on a local give
    // (trial 23) is cleared by this line. The child pass is the only local delivery (read34 C1).
    await host.keyStore.delete(CALENDAR_AUDIENCE_NAME);
    return { status: 'done' };
  }, ports, s));
  runs.set(host.keyStore, run);
  void run.finally(() => { if (runs.get(host.keyStore) === run) runs.delete(host.keyStore); });
  return run;
}
