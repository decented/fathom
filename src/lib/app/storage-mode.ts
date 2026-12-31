import { type FamilyRecord, HEX64, type KeyStore, parseWire, syncBefore, verifySignedEvent } from '../core';
import type { EndpointCodec } from '../core/sync/outbox';
import {
  ask,
  type ChildPorts,
  haltFlow,
  liveFathom,
  readRecordSlot,
  runGuarded,
  type RecordSlot,
  signAndSaveVersion,
  stop,
  trackedFlow,
} from './child-profile';
import { canEditMembers } from './family';
import { CorruptValue, readSealedJson, STORAGE_MODE_NAME, STORAGE_TRANSITION_NAME, writeSealedJson } from './key-names';
import { nextRecord } from './records';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';

// Switching the storage mode (spec 05 §1, 01 §4 "Turning on sync"; M4 plan Task 1). The managing guardian (or the adult of a family of one) chooses mode 1 (this device
// only) or mode 2 (public relays and media servers) in Settings, Storage. The change is one family record version, confirmed in Fathom (spec 01 §2), signed with the
// same sealed-template flow as a member edit and saved as a `family` fact. When the accepted record is in mode 2, every fact and blob the device holds is put in the
// outbox (`seedOutboxHistory`, in batches until nothing is missing) so the publish lane has them; the relays the change left are kept sealed with the time of the
// switch, so they can be repaired for 30 days (spec 05 §1). Nothing here connects to a relay.

/** How long the relays a change left stay in repair (spec 05 §1, decided there). */
export const OLD_RELAY_REPAIR_DAYS = 30;
/** The most relays and the most media servers a record may name (record.ts `parseStorage`, decided in spec 01 §3). */
export const MAX_ENDPOINTS = 16;
/** The longest address a record may hold (record.ts `parseStorage`). */
const MAX_ADDRESS = 256;
/** Mode 2 needs at least this many relays: one, so a family can keep everything on a relay of its own (owner, 2026-12-14); spec 05 §1 recommends 3. */
export const MIN_RELAYS = 1;

/** What the person chose. Mode 1 carries no servers. */
export type StorageModeInput = { mode: 1 } | { mode: 2; relays: readonly string[]; media: readonly string[] };
/** A mode that the record can be changed to, with canonical addresses. */
export type ChosenStorage = { mode: 1 } | { mode: 2; relays: string[]; media: string[] };

export type StorageProblem = 'too-few-relays' | 'too-many-relays' | 'too-many-media' | 'invalid-relay' | 'invalid-media';
export type NormalizedStorage = { ok: true; storage: ChosenStorage } | { ok: false; reason: StorageProblem; /** The address that cannot be used, for the two invalid reasons. */ value?: string };

/**
 * The chosen servers as the record will hold them: spaces trimmed, blanks dropped, every address in the form the browser's endpoint codec gives it (so two spellings of
 * one server are one), sorted, no duplicates. Refuses an address the codec rejects (a relay must be wss://, a media server a bare https:// origin), too many of either
 * (16) and no relay at all for mode 2.
 */
export function normalizeStorage(codec: EndpointCodec, input: StorageModeInput): NormalizedStorage {
  if (input.mode === 1) return { ok: true, storage: { mode: 1 } };
  const clean = (list: readonly string[]): string[] => [...new Set(list.map((x) => x.trim()).filter((x) => x !== ''))];
  const relays = clean(input.relays);
  const media = clean(input.media);
  // A cheap bound before the codec sees an absurd input; the record's own limit is checked on the canonical form below, because canonicalisation can lengthen an address
  // (every non-ASCII character becomes percent-escapes, a host becomes punycode).
  const absurd = [...relays.map((v) => ['relay', v] as const), ...media.map((v) => ['media', v] as const)].find(([, v]) => v.length > MAX_ADDRESS * 4);
  if (absurd) return { ok: false, reason: absurd[0] === 'relay' ? 'invalid-relay' : 'invalid-media', value: absurd[1] };
  const found = codec.normalize({ mode: 2, relays, media });
  const bad = found.invalid[0];
  if (bad) return { ok: false, reason: bad.role === 'relay' ? 'invalid-relay' : 'invalid-media', value: bad.raw };
  const long = [...found.relays.map((t) => ['relay', t] as const), ...found.media.map((t) => ['media', t] as const)].find(([, t]) => t.id.length > MAX_ADDRESS);
  if (long) return { ok: false, reason: long[0] === 'relay' ? 'invalid-relay' : 'invalid-media', value: long[1].aliases[0] ?? long[1].id };
  const out = { relays: found.relays.map((t) => t.id), media: found.media.map((t) => t.id) };
  if (out.relays.length > MAX_ENDPOINTS) return { ok: false, reason: 'too-many-relays' };
  if (out.media.length > MAX_ENDPOINTS) return { ok: false, reason: 'too-many-media' };
  if (out.relays.length < MIN_RELAYS) return { ok: false, reason: 'too-few-relays' };
  return { ok: true, storage: { mode: 2, ...out } };
}

// ---- sealed progress --------------------------------------------------------------------------------------------------------------------------

/** The storage a change leaves, kept for the old-relay repair (mode 3 is never replaced from here). */
export interface PreviousStorage { mode: 1 | 2; relays: string[]; media: string[] }

/** Sealed progress, so a lock, reload or signer timeout repeats the same signed template and a seeding stopped half-way is finished. */
export interface StorageModeProgress {
  v: 1;
  mode: 1 | 2;
  relays: string[];
  media: string[];
  /** The accepted record the approved template was built on; null until the person has confirmed. */
  base: string | null;
  /** What that record held, for the transition note; when it had sync off, what the last version with sync on held. */
  previous: PreviousStorage | null;
  record: RecordSlot | null;
}

export const STORAGE_MODE_FLOW = 'storage-mode';

const isList = (x: unknown): x is string[] => Array.isArray(x) && x.length <= MAX_ENDPOINTS && x.every((v) => typeof v === 'string' && v.length <= MAX_ADDRESS);

function readPrevious(x: unknown, name: string): PreviousStorage | null {
  if (x === null || x === undefined) return null;
  if (typeof x !== 'object' || Array.isArray(x)) throw new CorruptValue(name);
  const o = x as Record<string, unknown>;
  if ((o['mode'] !== 1 && o['mode'] !== 2) || !isList(o['relays']) || !isList(o['media'])) throw new CorruptValue(name);
  return { mode: o['mode'], relays: o['relays'], media: o['media'] };
}

export async function readStorageMode(ks: KeyStore): Promise<StorageModeProgress | null> {
  const raw = await readSealedJson(ks, STORAGE_MODE_NAME);
  if (raw === null) return null;
  const base = raw['base'] ?? null;
  if (raw['v'] !== 1 || (raw['mode'] !== 1 && raw['mode'] !== 2) || !isList(raw['relays']) || !isList(raw['media'])) throw new CorruptValue(STORAGE_MODE_NAME);
  if (raw['mode'] === 1 && (raw['relays'].length > 0 || raw['media'].length > 0)) throw new CorruptValue(STORAGE_MODE_NAME);
  if (base !== null && (typeof base !== 'string' || !HEX64.test(base))) throw new CorruptValue(STORAGE_MODE_NAME);
  return { v: 1, mode: raw['mode'], relays: raw['relays'], media: raw['media'], base, previous: readPrevious(raw['previous'], STORAGE_MODE_NAME), record: readRecordSlot(raw['record']) };
}

/** Progress that cannot be read is not worth keeping: it is dropped, so one bad value can never wedge the profile's family flows. Only a writer calls this. */
async function readOrDrop(ks: KeyStore): Promise<StorageModeProgress | null> {
  try {
    return await readStorageMode(ks);
  } catch (e) {
    if (!(e instanceof CorruptValue)) throw e;
    await ks.delete(STORAGE_MODE_NAME);
    return null;
  }
}

/** For screens that only look: unreadable progress reads as none (the next begin, cancel or run drops it). */
export async function peekStorageMode(ks: KeyStore): Promise<StorageModeProgress | null> {
  try {
    return await readStorageMode(ks);
  } catch (e) {
    if (e instanceof CorruptValue) return null;
    throw e;
  }
}

/** Whether the accepted record already holds the chosen storage. */
function holds(rec: FamilyRecord, p: Pick<StorageModeProgress, 'mode' | 'relays' | 'media'>): boolean {
  const s = rec.storage;
  if (p.mode === 1) return s.mode === 1;
  // The same servers in another order are the same choice: it must not be signed again as a record version that changes nothing.
  const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && new Set(a).size === new Set(b).size && a.every((x) => b.includes(x));
  return s.mode === 2 && same(s.relays, p.relays) && same(s.media, p.media);
}

/** Turning sync on again leaves the relays of the last version that had it on: the family's other phones look there (spec 05 §1). */
const previousOf = (records: readonly FamilyRecord[]): PreviousStorage | null => {
  const rec = records.at(-1)!, before = syncBefore(records);
  return before ? { mode: 2, relays: [...before.relays], media: [...before.media] } : heldBy(rec);
};
const heldBy = (rec: FamilyRecord): PreviousStorage | null => (rec.storage.mode === 1 ? { mode: 1, relays: [], media: [] } : rec.storage.mode === 2 ? { mode: 2, relays: [...rec.storage.relays], media: [...rec.storage.media] } : null);

export type BeginStorageModeResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: 'read-only' | 'no-family' | 'not-managing-guardian' | 'unsupported-mode' | 'running' | StorageProblem; value?: string };

/** Start one change: the authorization is the accepted record's, checked before any progress is saved or the signer is asked. Then register `runStorageMode`. */
export async function beginStorageMode(host: Pick<SessionHost, 'profile' | 'fathom' | 'keyStore'>, input: StorageModeInput, codec: EndpointCodec): Promise<BeginStorageModeResult> {
  if (!host.fathom().writable) return { ok: false, reason: 'read-only' };
  const rec = host.fathom().snapshot()?.records.at(-1);
  if (!rec) return { ok: false, reason: 'no-family' };
  if (!canEditMembers(rec, host.profile.person)) return { ok: false, reason: 'not-managing-guardian' };
  // Mode 3 (own backend) is not changed from here.
  if (rec.storage.mode === 3) return { ok: false, reason: 'unsupported-mode' };
  const chosen = normalizeStorage(codec, input);
  if (!chosen.ok) return chosen;
  if ((await readOrDrop(host.keyStore)) !== null) return { ok: false, reason: 'running' };
  const next = chosen.storage;
  const progress = { mode: next.mode, relays: next.mode === 2 ? next.relays : [], media: next.mode === 2 ? next.media : [] };
  if (holds(rec, progress)) return { ok: true, changed: false };
  await writeSealedJson(host.keyStore, STORAGE_MODE_NAME, { v: 1, ...progress, base: null, previous: null, record: null });
  return { ok: true, changed: true };
}

/** Cancel before signing. A kept template may have reached the signer already and must be finished. */
export async function cancelStorageMode(host: Pick<SessionHost, 'keyStore' | 'fathom'>): Promise<boolean> {
  if (!host.fathom().writable) return false;
  const resume = await haltFlow(host.keyStore, STORAGE_MODE_FLOW);
  try {
    const p = await readOrDrop(host.keyStore);
    if (p !== null && p.record !== null) return false;
    await host.keyStore.delete(STORAGE_MODE_NAME);
    return true;
  } finally { resume(); }
}

// ---- the relays a change left -----------------------------------------------------------------------------------------------------------------

/** One change that left relays behind: the record that made it, when, what the family used before. */
export interface StorageTransition { record: string; at: number; mode: 1 | 2; relays: string[]; media: string[] }

/** The changes in the last 30 days that left relays behind, oldest first, for the old-relay repair (spec 05 §1). Empty when there is none. */
export async function readStorageTransitions(ks: KeyStore, nowSeconds: number): Promise<StorageTransition[]> {
  const raw = await readSealedJson(ks, STORAGE_TRANSITION_NAME);
  if (raw === null) return [];
  const list = raw['changes'];
  if (raw['v'] !== 1 || !Array.isArray(list)) throw new CorruptValue(STORAGE_TRANSITION_NAME);
  const out: StorageTransition[] = list.map((x: unknown) => {
    const o = x as Record<string, unknown> | null;
    if (typeof o !== 'object' || o === null || typeof o['record'] !== 'string' || !HEX64.test(o['record']) || !Number.isSafeInteger(o['at']) || o['mode'] !== 2 || !isList(o['relays']) || !isList(o['media'])) throw new CorruptValue(STORAGE_TRANSITION_NAME);
    return { record: o['record'], at: o['at'] as number, mode: 2, relays: o['relays'], media: o['media'] };
  });
  return out.filter((t) => t.at + OLD_RELAY_REPAIR_DAYS * 86_400 > nowSeconds);
}

/** The notes for screens and the repair: an unreadable value reads as none (the next note replaces it), so it can never stop sync or a flow. */
export async function peekStorageTransitions(ks: KeyStore, nowSeconds: number): Promise<StorageTransition[]> {
  try {
    return await readStorageTransitions(ks, nowSeconds);
  } catch (e) {
    if (e instanceof CorruptValue) return [];
    throw e;
  }
}

/**
 * Notes that the record `record` left mode-2 storage (its predecessor's, or the last one before sync was off), once (a repeat of the same record adds nothing). Older notes past 30 days are dropped. An unreadable note is
 * replaced by this one: it is housekeeping for the old-relay repair, never a reason for the switch to stick.
 */
async function noteTransition(ks: KeyStore, record: string, at: number, previous: PreviousStorage | null): Promise<void> {
  if (previous === null || previous.mode !== 2) return;
  const held = await peekStorageTransitions(ks, at);
  if (held.some((t) => t.record === record)) return;
  await writeSealedJson(ks, STORAGE_TRANSITION_NAME, { v: 1, changes: [...held, { record, at, mode: 2, relays: previous.relays, media: previous.media }] });
}

// ---- the flow ----------------------------------------------------------------------------------------------------------------------------------

/** Puts every accepted fact and referenced blob in the outbox, in batches until none is missing. Local only: no network. Idempotent. */
async function seedStep(host: SessionHost, signal: AbortSignal): Promise<void> {
  for (;;) {
    const f = liveFathom(host, signal);
    const rec = f.snapshot()?.records.at(-1);
    if (!rec) return stop({ status: 'refused', detail: 'no-family-record' });
    // The family moved back to mode 1 meanwhile: there is nothing to seed.
    if (rec.storage.mode !== 2) return;
    const r = await f.seedOutboxHistory({ expectedRecord: rec.eventId, maxRows: 1024, signal });
    if (r.kind === 'refused') {
      if (r.reason === 'not-mode2') return;
      if (r.reason === 'not-writer' || r.reason === 'closed' || r.reason === 'aborted' || r.reason === 'stale-record') return stop({ status: 'waiting', cause: 'working' });
      return stop({ status: 'refused', detail: `seed: ${r.reason}` });
    }
    if (!r.more) return;
    // Rows were reported missing but none was added: stop rather than ask again for ever.
    if (r.inserted.events + r.inserted.blobs === 0) return stop({ status: 'refused', detail: 'seed: no-progress' });
  }
}

export const STORAGE_SEED_FLOW = 'storage-seed';

/**
 * Seeding is a step of its own, apart from the switch: once the record that turned mode 2 on is accepted the switch is done, and this finishes (or repeats, harmlessly) the
 * local outbox preparation. The screen registers it whenever a session's accepted record is mode 2, so a refusal here is shown as a blocker with a retry and a reopened
 * profile tries again. It needs no signer.
 */
export function runStorageSeed(host: SessionHost, ports: Pick<ChildPorts, 'onError'>, signal: AbortSignal): Promise<PendingOutcome> {
  return runGuarded(async () => {
    await seedStep(host, signal);
    return { status: 'done' };
  }, ports, signal);
}

/**
 * Confirm the change in Fathom, sign the record version and save its `family` fact; for mode 2 the outbox is then seeded as well, best effort (`runStorageSeed` is the retry).
 * Every later run of the same sealed progress carries on from where it stopped: a record that already holds the choice is not signed again.
 */
export function runStorageMode(host: SessionHost, ports: Pick<ChildPorts, 'clock' | 'confirm' | 'checkpoint'> & Required<Pick<ChildPorts, 'onError'>>, signal: AbortSignal): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, STORAGE_MODE_FLOW, signal, (s) => runGuarded(async () => {
    liveFathom(host, s); // a read-only tab or a closed session writes nothing, not even a drop of unreadable progress
    let p = await readOrDrop(host.keyStore);
    if (p === null) return { status: 'done' };
    const rec = liveFathom(host, s).snapshot()?.records.at(-1);
    if (!rec) return { status: 'refused', detail: 'no-family-record' };
    if (!canEditMembers(rec, host.profile.person)) return { status: 'refused', detail: 'not-managing-guardian' };
    if (rec.storage.mode === 3) return { status: 'refused', detail: 'unsupported-mode' };
    let accepted = rec.eventId;
    if (!holds(rec, p)) {
      // A record that moved on needs a fresh confirmation, with what it now holds shown.
      if (p.record === null || p.record.version !== rec.version + 1 || p.base !== rec.eventId) {
        if (!(await ask(ports.confirm({ kind: 'storage-mode', from: rec.storage.mode, mode: p.mode, relays: p.relays, media: p.media, ...(syncBefore(liveFathom(host, s).snapshot()!.records) ? { again: true as const } : {}) }, s), s))) {
          if (s.aborted) return { status: 'waiting', cause: 'working' };
          await host.keyStore.delete(STORAGE_MODE_NAME);
          return { status: 'done' };
        }
        // The snapshot may have changed while the dialog was open. Never apply an unseen change to another record version.
        if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== rec.eventId) return { status: 'waiting', cause: 'working' };
        p = { ...p, base: rec.eventId, previous: previousOf(liveFathom(host, s).snapshot()!.records), record: null };
      }
      const signed = await signAndSaveVersion(host, ports, s, {
        get: () => p!.record,
        put: async (record) => {
          p = { ...p!, record };
          await writeSealedJson(host.keyStore, STORAGE_MODE_NAME, { ...p });
          // A same-version base replacement can change members, devices or vaults while the signer is answering. Keep the returned signature, but never save its
          // stale whole-record content over that accepted base: a fresh confirmation builds against the exact winning event on the next run.
          if (liveFathom(host, s).snapshot()?.records.at(-1)?.eventId !== p.base) stop({ status: 'waiting', cause: 'working' });
        },
      }, (prev) => nextRecord(prev, { storage: p!.mode === 1 ? { mode: 1 } : { mode: 2, relays: p!.relays, media: p!.media } }), STORAGE_MODE_FLOW, p.base!);
      const after = liveFathom(host, s).snapshot();
      const latest = after?.records.at(-1);
      // Saving the carrier can succeed while a competing signed record wins the same-version tie. Keep the approved slot until the choice is accepted.
      if (!after || !latest || !after.records.some((r) => r.eventId === signed.id) || !holds(latest, p)) return { status: 'waiting', cause: 'working' };
      accepted = signed.id;
    } else if (p.record?.wire) {
      // Carried on after the record was accepted (a reload before seeding finished): the note belongs to the record this change signed.
      const kept = verifySignedEvent(parseWire(p.record.wire));
      if (kept) accepted = kept.id;
    }
    try {
      await noteTransition(host.keyStore, accepted, ports.clock.nowSeconds(), p.previous);
    } catch (e) {
      // A KeyStore that cannot write the note loses only the old-relay repair; the switch itself is done and must not stick without Cancel. It is always reported.
      try { ports.onError(e); } catch { /* A report changes nothing. */ }
    }
    // The switch is done once its record is accepted: nothing of it is left to get stuck. Seeding is tried now and, if it cannot finish, again by `runStorageSeed`.
    await host.keyStore.delete(STORAGE_MODE_NAME);
    if (p.mode === 2) {
      try {
        await seedStep(host, s);
      } catch {
        // a refusal, a stopped session or a second writer: the separate seeding step reports it and tries again
      }
    }
    return { status: 'done' };
  }, ports, s));
}
