import * as nip19 from 'nostr-tools/nip19';
import { type Clock, type FamilyRecord, HEX32, HEX64, itemKey, newId, PALETTE, type Rng, rootFingerprint, rootKeyName, type SaveRequest, type Snapshot, toHex } from '../core';
import type { SaveManyOptions } from '../core/session';
import { guardianJoinProofMatches, type GuardianHello, readGuardianHello } from '../core/family/guardian-join';
import { abortable } from './first-run';
import { ask, type ChildPorts, haltFlow, liveFathom, readRecordSlot, type RecordSlot, runGuarded, signAndSaveVersion, slotFits, stop, trackedFlow } from './child-profile';
import { type FamilyPorts, signChildLinks } from './family';
import { GUARDIAN_INVITE_VALID_SEC, type GuardianInvite, inviteChainBlocked } from './guardian-invite-link';
import { CorruptValue, readSealedJson, writeSealedJson } from './key-names';
import { childrenOnWire, nextRecord } from './records';
import type { PendingOutcome } from './runtime';
import type { SessionHost, Timers } from './runtime-ports';
import { childTierMembers } from './child-tiers';
import { currentRootOf } from './tier-rotation';
import { rootsOnlyRead } from '../core/keys/roots-read';

// Adding another guardian (spec 01 §6; M4 task 11c, the two-step join the owner approved on 31 October 2026), the managing guardian's side.
//
// 1. Add: the managing guardian names the other guardian (their Signet ID, a name and a colour) and confirms in Fathom (01 §2), the confirmation naming every
//    child they become a guardian of (all of them: 01 §6 step 2, 04 §1). For each child, a short session to the child's persona signs the child's guardian link
//    (kind 4465) to them (01 §5 step 2, the same session as adding a child). One record version adds them to `guardians` (and so to the managing guardian's
//    `family` tier, read by everyone in the family, 04 §1) and each child's link to `links`. Then the current root of every child's vault is locked to their
//    identity (`storeGuardianRootLocks`, 01 §6 step 3, 04 §3), published by the lane once that version is accepted. A one-time code is made and kept sealed with
//    the invite (7 days). Not offered while this device lacks a child's current root (it could not lock it).
//    Somebody the record names who has not joined is invited again the same way, with nothing to confirm or sign: the flow finds them listed and only makes up
//    for what is missing (locks to the children's current roots, their place in the member lists). An invite still open here stays; otherwise a new one is made,
//    and the record's versions are wrapped to their identity again: each went out once, and the relays may have dropped it since.
// 2. The invite reply (06 §5 (b)): `{ kind: "guardian", code, vault, proof }` from the new guardian's first device to this identity. It is acted on only when the
//    code is one of this device's open invites for a guardian the record names who has no vault yet, and the proof, opened by this person's signer with that
//    guardian as the peer, is exactly the join tuple for this family, that code, that vault and that device. It becomes an offer the person confirms ("Add
//    {name}'s vault?"); then one record version adds the vault and the invite is spent.
// 3. The new guardian's device then binds itself and sends its self-binding `devices` hello (list-device.ts); once listed, the device is attested and this
//    device's `family`-tier epochs go to it (core sync/attested-devices.ts).

export const ADD_GUARDIAN_FLOW = 'add-guardian';
export const LIST_GUARDIAN_VAULT_FLOW = 'list-guardian-vault';
const ADD_GUARDIAN_NAME = 'addguardian';
const GUARDIAN_INVITES_NAME = 'guardianinvites';
const DECLINED_NAME = 'guardiandeclined';
/** Declined replies kept at most (each costs the person one decline). */
const DECLINED_MAX = 64;
const guardianVaultName = (guardian: string): string => `guardianvault:${guardian}`;
/** Invites kept at most (the record holds at most 16 guardians, 01 §3). */
const INVITES_MAX = 16;
/** Spec 15 §3: background work never waits on the signer for long (the identity inbox's own bound). */
const PROOF_SIGNER_WAIT_MS = 60_000;
/** Tries of the children's tier member edit when a config changed between planning and saving (each try plans from the newer config). */
const TIER_MEMBER_ATTEMPTS = 4;

export interface AddGuardianInput { guardian: string; name: string; colour: string }
/** `base`: the record the person confirmed the change against; `linkTimes`/`linkWires`: per child, the `created_at` of the link template asked for and the signed
 * link (its wire text), kept so a repeat asks for the same event. */
interface AddGuardianProgress {
  v: 1; guardian: string; name: string; colour: string; code: string; base: string | null; record: RecordSlot | null;
  linkTimes: Record<string, number>; linkWires: Record<string, string>;
}
/** One invite this device issued: the guardian, the one-time code, when it was issued (seconds), whether a vault was added on it, and (once spent) the id of the
 * reply's inner event that added it, so the invitee's retry, the same reply in a fresh wrap, is known without asking the signer (01 §6). */
export interface IssuedInvite { guardian: string; code: string; issuedAt: number; spent: boolean; hello?: string }

/** The other guardian's key from what the person typed: an `npub`, or 64 hex. Null otherwise. */
export function guardianKeyOf(text: string): string | null {
  const value = text.trim();
  if (HEX64.test(value)) return value;
  try {
    const decoded = nip19.decode(value);
    return decoded.type === 'npub' && typeof decoded.data === 'string' && HEX64.test(decoded.data) ? decoded.data : null;
  } catch { return null; }
}

const validName = (name: string): boolean => name.trim().length >= 1 && name.trim().length <= 40;

async function readProgress(host: Pick<SessionHost, 'keyStore'>): Promise<AddGuardianProgress | null> {
  const raw = await readSealedJson(host.keyStore, ADD_GUARDIAN_NAME);
  if (raw === null) return null;
  const { guardian, name, colour, code, base } = raw;
  // Progress written before links were kept has none (that build refused families with children).
  const linkTimes = raw['linkTimes'] ?? {}, linkWires = raw['linkWires'] ?? {};
  const keyed = (x: unknown, ok: (v: unknown) => boolean): boolean => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.entries(x).every(([k, v]) => HEX64.test(k) && ok(v));
  if (raw['v'] !== 1 || typeof guardian !== 'string' || !HEX64.test(guardian) || typeof name !== 'string' || !validName(name) || typeof colour !== 'string'
    || !(PALETTE as readonly string[]).includes(colour) || typeof code !== 'string' || !HEX32.test(code) || (base !== null && (typeof base !== 'string' || !HEX64.test(base)))
    || !keyed(linkTimes, (v) => Number.isSafeInteger(v)) || !keyed(linkWires, (v) => typeof v === 'string')) {
    throw new CorruptValue(ADD_GUARDIAN_NAME);
  }
  return { v: 1, guardian, name, colour, code, base: base as string | null, record: readRecordSlot(raw['record']),
    linkTimes: linkTimes as Record<string, number>, linkWires: linkWires as Record<string, string> };
}

/** The invites this device issued (spent or not; open ones that expired are dropped when the list is next written, spent ones are kept for the invitee's retry). */
export async function readIssuedInvites(host: Pick<SessionHost, 'keyStore'>): Promise<IssuedInvite[]> {
  const raw = await readSealedJson(host.keyStore, GUARDIAN_INVITES_NAME);
  if (raw === null || raw['v'] !== 1 || !Array.isArray(raw['invites'])) return [];
  const out: IssuedInvite[] = [];
  for (const entry of raw['invites'] as unknown[]) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { guardian, code, issuedAt, spent, hello } = entry as Record<string, unknown>;
    if (typeof guardian === 'string' && HEX64.test(guardian) && typeof code === 'string' && HEX32.test(code) && Number.isSafeInteger(issuedAt) && (issuedAt as number) >= 0 && typeof spent === 'boolean'
      && (hello === undefined || typeof hello === 'string' && HEX64.test(hello))) {
      out.push({ guardian, code, issuedAt: issuedAt as number, spent, ...(typeof hello === 'string' ? { hello } : {}) });
    }
  }
  return out;
}
export async function writeIssuedInvites(host: Pick<SessionHost, 'keyStore'>, clock: Clock, invites: readonly IssuedInvite[]): Promise<void> {
  const now = clock.nowSeconds();
  const kept = invites.filter((invite) => invite.spent || now - invite.issuedAt <= GUARDIAN_INVITE_VALID_SEC).slice(-INVITES_MAX);
  await writeSealedJson(host.keyStore, GUARDIAN_INVITES_NAME, { v: 1, invites: kept.map((invite) => ({ ...invite })) });
}

/** The inner event ids of the invite replies the person declined ("Let X join?"), kept sealed so a restart does not ask again for a reply the invitee sends again
 * (01 §6); a new invite has a new code and so a new reply. */
export async function readDeclinedReplies(host: Pick<SessionHost, 'keyStore'>): Promise<string[]> {
  const raw = await readSealedJson(host.keyStore, DECLINED_NAME).catch(() => null);
  return raw !== null && raw['v'] === 1 && Array.isArray(raw['ids']) ? (raw['ids'] as unknown[]).filter((id): id is string => typeof id === 'string' && HEX64.test(id)) : [];
}
async function declineReply(host: Pick<SessionHost, 'keyStore'>, id: string): Promise<void> {
  const ids = (await readDeclinedReplies(host)).filter((value) => value !== id);
  await writeSealedJson(host.keyStore, DECLINED_NAME, { v: 1, ids: [...ids, id].slice(-DECLINED_MAX) });
}

/** The managing guardian may add a guardian now: this person manages (no hand-over pending), the family syncs (mode 2), and, given the accepted chain (`records`),
 * this device holds version 1 and the chain is no longer than a joining device keeps (the invite pins version 1). A family with children also needs this device to
 * hold every child's current root (`missingChildRoots`). */
export type AddGuardianBlocked = 'no-family' | 'not-managing-guardian' | 'needs-sync' | 'full' | 'no-first-version' | 'chain-too-long';
export function addGuardianBlocked(record: FamilyRecord | undefined, person: string, records?: readonly FamilyRecord[]): AddGuardianBlocked | null {
  if (!record) return 'no-family';
  if (record.managing !== person || record.handoverTo !== null) return 'not-managing-guardian';
  if (record.storage.mode !== 2) return 'needs-sync';
  if (record.guardians.length >= 16) return 'full';
  return records ? inviteChainBlocked(records) : null;
}

/** The children whose vault's current root (the record's `root_fp`, or the successor the accepted `vault.config` names, 06 §6) this device does not hold (01 §6
 * step 3: the new guardian gets each child's root locked to them). */
export async function missingChildRoots(host: Pick<SessionHost, 'keyStore'>, snap: Snapshot): Promise<string[]> {
  const record = snap.ledger.record, missing: string[] = [];
  for (const child of record.children) {
    const entry = record.vaults.find((v) => v.pubkey === child.pubkey);
    if (!entry) continue;
    const rootFp = currentRootOf(snap, entry);
    const bytes = await host.keyStore.get(rootKeyName(entry.vaultId, rootFp));
    try {
      // One that is here only to be read with is none to give (04 §6).
      if (!bytes || bytes.length !== 32 || rootFingerprint(toHex(bytes)) !== rootFp || rootFp !== entry.rootFp && (await rootsOnlyRead(host.keyStore, entry.vaultId)).has(rootFp)) missing.push(child.pubkey);
    } finally { bytes?.fill(0); }
  }
  return missing;
}

/** A guardian the record names whose vault it doesn't list yet: added, and not joined (01 §6). */
const notJoined = (record: FamilyRecord, person: string): boolean => record.guardians.some((g) => g.pubkey === person) && !record.vaults.some((v) => v.pubkey === person);

export type BeginAddGuardianResult = { ok: true } | { ok: false; reason: AddGuardianBlocked | 'child-root-missing' | 'invalid' | 'already-member' | 'running' | 'read-only' };

/** Starts adding a guardian, or inviting again one who has not joined: checks the record and the input, then saves the progress (with the invite's one-time code) before anything is asked or signed. */
export async function beginAddGuardian(host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>, rng: Rng, input: AddGuardianInput): Promise<BeginAddGuardianResult> {
  const f = host.fathom();
  if (!f.writable) return { ok: false, reason: 'read-only' };
  const records = f.snapshot()?.records, record = records?.at(-1);
  const guardian = guardianKeyOf(input.guardian), again = record !== undefined && guardian !== null && notJoined(record, guardian);
  const first = addGuardianBlocked(record, host.profile.person, records);
  // One who is invited again has their place already, so a full family refuses only somebody new.
  const blocked = first === 'full' && again ? inviteChainBlocked(records!) : first;
  if (blocked) return { ok: false, reason: blocked };
  if (!guardian || !validName(input.name) || !(PALETTE as readonly string[]).includes(input.colour)) return { ok: false, reason: 'invalid' };
  if (!again && [...record!.guardians, ...record!.children].some((m) => m.pubkey === guardian)) return { ok: false, reason: 'already-member' };
  if ((await readProgress(host)) !== null) return { ok: false, reason: 'running' };
  // For one the record names already, a root this device can't give is left to the child root lock sweep, as at the end of an add (`finish`).
  if (!again && (await missingChildRoots(host, f.snapshot()!)).length > 0) return { ok: false, reason: 'child-root-missing' };
  await writeSealedJson(host.keyStore, ADD_GUARDIAN_NAME, { v: 1, guardian, name: input.name.trim(), colour: input.colour, code: newId(rng), base: null, record: null, linkTimes: {}, linkWires: {} });
  return { ok: true };
}

/** Cancels before the record version was signed (a signed template may be on its way to the signer and is finished instead). */
export async function cancelAddGuardian(host: Pick<SessionHost, 'keyStore' | 'fathom'>): Promise<boolean> {
  if (!host.fathom().writable) return false;
  const resume = await haltFlow(host.keyStore, ADD_GUARDIAN_FLOW);
  try {
    const p = await readProgress(host);
    if (p !== null && p.record !== null) return false;
    await host.keyStore.delete(ADD_GUARDIAN_NAME);
    return true;
  } finally { resume(); }
}

/** What the Family screen shows: the add under way (its name), if any, and, once confirmed, the child whose guardian link is asked for now (so the child persona's
 * code is shown with their name). */
export async function addGuardianStatus(host: Pick<SessionHost, 'keyStore' | 'fathom'>): Promise<{ name: string; linking: string | null } | null> {
  const p = await readProgress(host).catch(() => null);
  if (!p) return null;
  let children: FamilyRecord['children'] = [];
  try { children = host.fathom().snapshot()?.records.at(-1)?.children ?? []; } catch { children = []; }
  const linking = p.base === null || p.record !== null ? null : children.find((c) => p.linkWires[c.pubkey] === undefined)?.name ?? null;
  return { name: p.name, linking };
}

/** The invites still open (not spent, not expired) for guardians the record names without a vault, as links can be made from them. Each pins the family's
 * version 1 (its event id and author, the trust anchor), so none is made by a device that does not hold it. */
export async function openInvites(host: Pick<SessionHost, 'keyStore' | 'fathom'>, clock: Clock): Promise<(GuardianInvite & { name: string; expires: number })[]> {
  const records = host.fathom().snapshot()?.records ?? [], record = records.at(-1), storage = record?.storage, first = records[0];
  if (!record || !first || storage?.mode !== 2 || inviteChainBlocked(records)) return [];
  const now = clock.nowSeconds();
  return (await readIssuedInvites(host)).flatMap((invite) => {
    const member = record.guardians.find((g) => g.pubkey === invite.guardian);
    if (invite.spent || !member || record.vaults.some((v) => v.pubkey === invite.guardian) || now - invite.issuedAt > GUARDIAN_INVITE_VALID_SEC) return [];
    return [{ relays: [...storage.relays], familyId: record.familyId, managing: record.managing, code: invite.code, anchor: first.author, first: first.eventId,
      name: member.name, expires: invite.issuedAt + GUARDIAN_INVITE_VALID_SEC }];
  });
}

/**
 * The add flow: the person confirms in Fathom (`add-guardian`, naming the children), each child's persona signs its guardian link to them, one record version adds
 * the guardian and the links, every child's current root is locked to their identity; then the invite is kept (its code was fixed at the start). Resumes from the
 * sealed progress; a record that moved on is confirmed again against the current one (links already signed are kept: they name the family, not a version).
 */
export function runAddGuardian(host: SessionHost, ports: Pick<FamilyPorts, 'clock' | 'confirm' | 'checkpoint' | 'onError' | 'pairChildSigner' | 'onChildUri' | 'rng'>,
  signal: AbortSignal): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, ADD_GUARDIAN_FLOW, signal, (s) => runGuarded(async () => {
    let p = await readProgress(host);
    if (p === null) return { status: 'done' };
    const chain = liveFathom(host, s).snapshot()?.records, rec = chain?.at(-1);
    const save = async (patch: Partial<AddGuardianProgress>): Promise<void> => {
      if (s.aborted) return stop({ status: 'waiting', cause: 'working' });
      p = { ...p!, ...patch };
      await writeSealedJson(host.keyStore, ADD_GUARDIAN_NAME, { ...p });
    };
    const finish = async (listed: FamilyRecord): Promise<PendingOutcome> => {
      // 01 §6 step 3, 04 §3: every child's current root, locked to the new guardian's identity (once while queued or sent; the lane publishes it once the record
      // lists their vault). The guardian is listed now, so nothing about the locks stops the invite: only a moment to wait does. A lock this device cannot make
      // now (a root it lacks, a binding contested or cut, the family no longer syncing) is left to the child root lock sweep (`ensureGuardianRootLocks`), which
      // every guardian's device runs after each record, `vault.config` and key change.
      if (listed.children.length > 0) {
        const f = liveFathom(host, s);
        const locked = await f.storeGuardianRootLocks({ expectedRecord: listed.eventId, guardian: p!.guardian });
        if (!locked.ok && (locked.reason === 'not-writer' || locked.reason === 'stale-record')) return { status: 'waiting', cause: 'working' };
        await ports.checkpoint?.('after-effect:guardian-root-locks');
        // 06 §6: the new guardian joins each child's `own` and `keepers` member lists (no epoch changes). Each edit is saved against the config it was planned
        // from: one that changed meanwhile (a rotation) is planned again from the newer config (bounded), so its new epoch or `removed` list is kept. A save that
        // fails otherwise is reported; it does not stop the invite.
        let planned = false;
        for (let attempt = 0; attempt < TIER_MEMBER_ATTEMPTS; attempt++) {
          const snap = f.snapshot();
          const { reqs, expected } = snap?.ledger.record.eventId === listed.eventId ? childTierMembers(snap, p!.guardian) : { reqs: [], expected: [] };
          if (reqs.length === 0) break;
          planned = true;
          const saved = await f.saveMany(reqs, { expectedItems: expected });
          if (!saved.ok && saved.reason === 'not-writer') return { status: 'waiting', cause: 'working' };
          if (!saved.ok && saved.reason === 'refused' && saved.detail === 'stale-item' && attempt + 1 < TIER_MEMBER_ATTEMPTS) continue;
          if (!saved.ok) ports.onError(new Error(`adding a guardian: the children's tier member lists were not updated (${saved.reason})`));
          break;
        }
        if (planned) await ports.checkpoint?.('after-effect:guardian-tier-members');
      }
      // Invited again (this run signed no version): an invite for them that is still open stays as it is, and none is made for one who has joined meanwhile (the list is
      // read before the record: a vault is listed before its invite is spent). Otherwise the new invite takes the place of any before it, whose code then opens nothing
      // here (`judgeGuardianHello` knows a reply only by this list).
      const again = p!.record === null, now = ports.clock.nowSeconds();
      const stays = (invites: readonly IssuedInvite[]): boolean => again && (!notJoined(liveFathom(host, s).snapshot()?.records.at(-1) ?? listed, p!.guardian)
        || invites.some((invite) => invite.guardian === p!.guardian && !invite.spent && now - invite.issuedAt <= GUARDIAN_INVITE_VALID_SEC));
      if (again && !stays(await readIssuedInvites(host))) {
        const sent = await liveFathom(host, s).rewrapGuardianChain({ expectedRecord: listed.eventId, guardian: p!.guardian });
        if (sent.kind === 'refused' && (sent.reason === 'stale-record' || sent.reason === 'not-writer')) return { status: 'waiting', cause: 'working' };
      }
      const invites = await readIssuedInvites(host);
      if (!stays(invites)) await writeIssuedInvites(host, ports.clock, [...invites.filter((invite) => invite.guardian !== p!.guardian), { guardian: p!.guardian, code: p!.code, issuedAt: now, spent: false }]);
      await host.keyStore.delete(ADD_GUARDIAN_NAME);
      await ports.checkpoint?.('after-effect:add-guardian');
      return { status: 'done' };
    };
    if (rec?.guardians.some((g) => g.pubkey === p!.guardian)) return finish(rec);
    const blocked = addGuardianBlocked(rec, host.profile.person, chain);
    if (blocked) { if (p.record === null) await host.keyStore.delete(ADD_GUARDIAN_NAME); return { status: 'refused', detail: blocked }; }
    if (rec!.children.some((c) => c.pubkey === p!.guardian)) { await host.keyStore.delete(ADD_GUARDIAN_NAME); return { status: 'refused', detail: 'already-member' }; }
    if (p.record === null && (await missingChildRoots(host, liveFathom(host, s).snapshot()!)).length > 0) { await host.keyStore.delete(ADD_GUARDIAN_NAME); return { status: 'refused', detail: 'child-root-missing' }; }
    if (p.base !== rec!.eventId || (p.record !== null && p.record.version !== rec!.version + 1)) {
      if (!(await ask(ports.confirm({ kind: 'add-guardian', name: p.name, children: rec!.children.map((c) => c.name) }, s), s))) {
        if (s.aborted) return { status: 'waiting', cause: 'working' };
        await host.keyStore.delete(ADD_GUARDIAN_NAME);
        return { status: 'done' };
      }
      if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== rec!.eventId) return { status: 'waiting', cause: 'working' };
      await save({ base: rec!.eventId, record: null });
    }
    // 01 §6 step 2: one link per child, signed by the child's persona in a short session (01 §5 step 2), kept before the record version is asked for.
    for (const child of rec!.children) {
      if (p.linkWires[child.pubkey] !== undefined) continue;
      const guardian = p.guardian;
      const prior = p.linkTimes[child.pubkey];
      await signChildLinks(host, ports, s, {
        expected: child.pubkey, want: [guardian], familyId: rec!.familyId, times: prior === undefined ? {} : { [guardian]: prior }, wires: {},
        vet: () => undefined,
        keepTimes: (_, times) => save({ linkTimes: { ...p!.linkTimes, [child.pubkey]: times[guardian]! } }),
        keepWires: (wires) => save({ linkWires: { ...p!.linkWires, [child.pubkey]: wires[guardian]! } }),
      });
      await ports.checkpoint?.('after-effect:add-guardian-link');
      if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== p.base) return { status: 'waiting', cause: 'working' };
    }
    const added = { pubkey: p.guardian, name: p.name, colour: p.colour };
    const signed = await signAndSaveVersion(host, ports, s, {
      get: () => p!.record,
      put: async (record) => {
        await save({ record });
        if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== p!.base) stop({ status: 'waiting', cause: 'working' });
      },
    }, (prev, current) => {
      // Each child's links as signed, the new guardian's appended (01 §3: verbatim events; a version's links name only the guardians it lists).
      const children = childrenOnWire(prev).map((c) => {
        const wire = p!.linkWires[c.pubkey];
        if (wire === undefined) throw Object.assign(new Error('a child has no guardian link to the new guardian'), { name: 'BadRecord' });
        return { ...c, links: [...c.links, JSON.parse(wire) as unknown] };
      });
      return nextRecord(prev, { guardians: [...current.guardians, added], children });
    }, ADD_GUARDIAN_FLOW, p.base!);
    const after = liveFathom(host, s).snapshot()?.records;
    if (!after?.some((r) => r.eventId === signed.id)) return { status: 'waiting', cause: 'working' };
    return finish(after.at(-1)!);
  }, ports, s));
}

// ---- the invite reply (06 §5 (b)) ---------------------------------------------------------------------------------------------------------------

/** A guardian's vault the managing guardian is asked to add (the reply checked out). `id` is the hello's inner event: a declined offer is not asked again for it. */
export interface GuardianOffer { id: string; guardian: string; name: string; code: string; vault: GuardianHello['vault']; declined: boolean }
export type GuardianOffers = Map<string, GuardianOffer>;

export { readGuardianHello };

/** `done`: acted on, or never will be from here (settled); `waiting`: an offer waiting for the person, the record has not caught up, or the proof could not be
 * opened (a counted retry of this reply only); `signer`: the signer did not answer within the wait (the inbox ends its pass). */
export type GuardianHelloOutcome = 'done' | 'waiting' | 'signer';

/** Whether an offer still stands against the record now: the guardian is named, has no vault yet, and no other vault uses those ids. */
export function guardianOfferStands(record: FamilyRecord, offer: Pick<GuardianOffer, 'guardian' | 'vault'>): boolean {
  if (!record.guardians.some((g) => g.pubkey === offer.guardian) || record.vaults.some((v) => v.pubkey === offer.guardian)) return false;
  const ids = new Set(record.vaults.flatMap((v) => [v.vaultId, ...Object.values(v.tiers)]));
  return ![offer.vault.vaultId, offer.vault.tiers.private, offer.vault.tiers.family].some((id) => ids.has(id));
}

/**
 * Judges an invite reply on the managing guardian's device (see the top). Never signs: a reply that checks out becomes an offer (`offers`), which the
 * `list-guardian-vault` flow asks the person about. The proof is opened through this person's signer (the lane), with the guardian the invite names as the peer
 * (never anything the hello claims), and compared with the exact tuple.
 */
export async function judgeGuardianHello(host: SessionHost, clock: Clock, timers: Timers, signal: AbortSignal, hello: GuardianHello, offers: GuardianOffers, offered: () => void): Promise<GuardianHelloOutcome> {
  let f;
  try { f = host.fathom(); } catch { return 'waiting'; }
  const record = f.snapshot()?.records.at(-1);
  if (!record || !f.writable) return 'waiting';
  if ((record.handoverTo ?? record.managing) !== host.profile.person) return 'done';
  const invites = await readIssuedInvites(host);
  let invite = invites.find((value) => value.code === hello.code);
  // An unknown code (another device's invite, a forgery, an invite long expired and dropped) is settled unread.
  if (!invite) return 'done';
  // A stop after `runListGuardianVaults` saved the version adding the vault and before it marked the invite spent: the record lists exactly this reply's vault
  // for the guardian, and the reply is the one the person confirmed (its id is in the slot that flow left). The invite is spent by it now and the slot goes,
  // so the invitee's retry below works.
  if (!invite.spent) {
    const listed = record.vaults.find((v) => v.pubkey === invite!.guardian), slot = await readSealedJson(host.keyStore, guardianVaultName(invite.guardian)).catch(() => null);
    if (listed && listed.vaultId === hello.vault.vaultId && listed.rootFp === hello.vault.rootFp && slot?.['id'] === hello.id) {
      const spent: IssuedInvite = { ...invite, spent: true, hello: hello.id };
      await writeIssuedInvites(host, clock, invites.map((value) => (value === invite ? spent : value)));
      await host.keyStore.delete(guardianVaultName(invite.guardian));
      invite = spent;
    }
  }
  // A spent invite: the reply that added the vault, sent again in a fresh wrap, is the invitee retrying (01 §6): the chain is wrapped to their identity again
  // while the record lists the vault from that reply and no device for them. Anything else for a spent invite is settled unread. The signer is never asked.
  if (invite.spent) {
    if (invite.hello !== hello.id) return 'done';
    const listed = record.vaults.find((v) => v.pubkey === invite.guardian);
    if (!listed || listed.vaultId !== hello.vault.vaultId || listed.rootFp !== hello.vault.rootFp || (record.devices[invite.guardian] ?? []).length > 0) return 'done';
    const again = await f.rewrapGuardianChain({ expectedRecord: record.eventId, guardian: invite.guardian });
    // A record that moved on, or a read-only moment: tried again on the inbox's next try of this wrap.
    return again.kind === 'refused' && (again.reason === 'stale-record' || again.reason === 'not-writer') ? 'waiting' : 'done';
  }
  const member = record.guardians.find((g) => g.pubkey === invite.guardian);
  // The record adding the guardian may not have reached this device yet (the add was confirmed on another of this person's devices): wait for it.
  if (!member) return 'waiting';
  // A reply the person declined (before a restart too) is final: settled unread, the signer not asked.
  if ((await readDeclinedReplies(host)).includes(hello.id)) return 'done';
  const existing = offers.get(invite.guardian);
  if (existing?.id === hello.id) return existing.declined ? 'done' : guardianOfferStands(record, existing) ? 'waiting' : 'done';
  if (clock.nowSeconds() - invite.issuedAt > GUARDIAN_INVITE_VALID_SEC || !guardianOfferStands(record, { guardian: invite.guardian, vault: hello.vault })) return 'done';
  let plain: string;
  try {
    const decrypting = host.signer.nip44.decrypt(invite.guardian, hello.proof);
    let cancel = (): void => {};
    const timeout = new Promise<never>((_, reject) => { cancel = timers.schedule(PROOF_SIGNER_WAIT_MS, () => reject(Object.assign(new Error('the signer did not answer'), { name: 'TimeoutError' }))); });
    try { plain = await abortable(Promise.race([decrypting, timeout]), signal); } finally { cancel(); }
  } catch (error) {
    if (signal.aborted) return 'waiting';
    // Nothing says the proof is false: the signer's refusal of a ciphertext it cannot open, a person's refusal and a transport failure look alike (14 §3 maps every
    // signer reply that is not an answer to `SignerRejected`), so this reply is tried again after the inbox's back-off (parked after 8 tries), never settled unread.
    // It must not end the pass: whoever holds the link can send a reply with the right code and a proof that does not open, and would starve every other wrap
    // (root hellos, devices hellos, the real reply). Only a signer that does not answer at all (the wait above ran out) ends the pass.
    return (error as { name?: unknown } | null)?.name === 'TimeoutError' ? 'signer' : 'waiting';
  }
  if (typeof plain !== 'string' || !guardianJoinProofMatches(plain, record.familyId, hello)) return 'done';
  // A newer reply for the same guardian replaces an older offer (the invitee started again); the person is asked about the newest.
  offers.set(invite.guardian, { id: hello.id, guardian: invite.guardian, name: member.name, code: invite.code, vault: hello.vault, declined: false });
  offered();
  return 'waiting';
}

/** Whether `runListGuardianVaults` has anything to ask: this person manages, and an offer stands that was not declined. */
export function hasGuardianVaultsToList(record: FamilyRecord | undefined, person: string, offers: GuardianOffers): boolean {
  if (!record || (record.handoverTo ?? record.managing) !== person) return false;
  return [...offers.values()].some((offer) => !offer.declined && guardianOfferStands(record, offer));
}

/**
 * The managing guardian's profile adds the vaults of guardians whose invite reply checked out (spec 01 §6 step 6, the two-step join): for each standing
 * offer, the person is asked in Fathom (`guardian-vault`), then one record version adds the vault (`root_n` 1) and the invite is spent. A declined offer
 * is not asked again for that reply. The record version is kept sealed per guardian, so a repeat is the same event.
 */
export function runListGuardianVaults(host: SessionHost, ports: Pick<ChildPorts, 'clock' | 'confirm' | 'checkpoint' | 'onError'>, signal: AbortSignal, offers: GuardianOffers): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, LIST_GUARDIAN_VAULT_FLOW, signal, (s) => runGuarded(async () => {
    for (let n = 0; n < 16; n++) {
      const record = liveFathom(host, s).snapshot()?.records.at(-1);
      if (!record || (record.handoverTo ?? record.managing) !== host.profile.person) return { status: 'done' };
      for (const [guardian, offer] of offers) if (!guardianOfferStands(record, offer)) offers.delete(guardian);
      const next = [...offers.values()].find((offer) => !offer.declined);
      if (!next) return { status: 'done' };
      const name = guardianVaultName(next.guardian);
      const raw = await readSealedJson(host.keyStore, name).catch(() => null);
      let slot: RecordSlot | null = raw && raw['v'] === 1 && raw['id'] === next.id ? readRecordSlot(raw['record']) : null;
      const stands = (): boolean => {
        const current = liveFathom(host, s).snapshot()?.records.at(-1);
        return !!current && (current.handoverTo ?? current.managing) === host.profile.person && offers.get(next.guardian) === next && guardianOfferStands(current, next);
      };
      // The invite must still be open (not spent, at most 7 days old) when the person is asked and when the version is signed. A version already signed (`slot.wire`)
      // was confirmed in time and is finished, but only on the record it was built from: once another record took that one's place it is asked about and signed again, so the
      // invite must still be open then, or it is dropped and the guardian has to be invited again.
      const open = async (): Promise<boolean> => {
        const invite = (await readIssuedInvites(host)).find((value) => value.code === next.code && value.guardian === next.guardian);
        return !!invite && !invite.spent && ports.clock.nowSeconds() - invite.issuedAt <= GUARDIAN_INVITE_VALID_SEC;
      };
      const fresh = slot === null || !slotFits(slot, record);
      // Not yet signed (no slot, or a template whose signing was refused or interrupted): the invite must be open now, and again just before the signer is asked.
      const unsigned = fresh || slot!.wire === null;
      const expire = async (): Promise<void> => { offers.delete(next.guardian); if (slot !== null) await host.keyStore.delete(name); };
      if (unsigned && !(await open())) { await expire(); continue; }
      if (fresh) {
        const yes = await ask(ports.confirm({ kind: 'guardian-vault', name: next.name }, s), s);
        if (!yes) {
          if (s.aborted) return { status: 'waiting', cause: 'working' };
          await declineReply(host, next.id);
          next.declined = true;
          continue;
        }
      }
      if (!stands()) continue;
      if (unsigned && !(await open())) { await expire(); continue; }
      const entry = { pubkey: next.guardian, vaultId: next.vault.vaultId, rootFp: next.vault.rootFp, rootN: 1, tiers: { private: next.vault.tiers.private, family: next.vault.tiers.family } };
      const signed = await signAndSaveVersion(host, ports, s, {
        get: () => slot,
        put: async (value) => { slot = value; await writeSealedJson(host.keyStore, name, { v: 1, id: next.id, record: { ...value } }); },
      }, (prev, current) => nextRecord(prev, { vaults: [...current.vaults, entry] }), LIST_GUARDIAN_VAULT_FLOW, record.eventId);
      if (!liveFathom(host, s).snapshot()?.records.some((r) => r.eventId === signed.id)) return { status: 'waiting', cause: 'working' };
      const invites = await readIssuedInvites(host);
      await writeIssuedInvites(host, ports.clock, invites.map((invite) => (invite.code === next.code ? { ...invite, spent: true, hello: next.id } : invite)));
      await host.keyStore.delete(name);
      offers.delete(next.guardian);
      await ports.checkpoint?.('after-effect:guardian-vault');
    }
    return { status: 'done' };
  }, ports, s));
}
