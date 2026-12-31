import type { VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { liveBinding } from '../keys/device-root';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Clock, Rng } from '../ports';
import { outboxKeyOf, type EventRow, type OutboxRow } from '../store/store';
import { chainMarkerName, helloNamingKey, helloProofName, type HelloProof } from './hello-publication-evidence';
import { buildRecordWrap, wireDigest } from './record-wrap';

// The accepted chain for a guardian who is joining (spec 01 §3, §6; M4 task 11c).
//
// A device trusts a self-bound binding only by judging the record version its `device` fact names and every later one (02 §2), so a device whose accepted chain
// starts after that version can never fold it. A joining guardian's device must therefore start from the family's first version, like a device set up by camera
// (whose code pins the whole chain). Record envelopes reach a guardian's identity only from the version that names them, so the managing guardian's device sends
// a copy of every accepted version to the identity of each guardian the record lists no device for: one ordinary record envelope per version, through the
// publish lane's hello purpose (a sealed origin per wrap and a marker per guardian and version, hello-publication-evidence.ts). A copy is superseded once the
// record lists a device for the guardian, the guardian leaves, or this person no longer manages (hello-publication.ts `helloSuperseded`); its marker stays, so
// each version goes to each guardian identity once from this device (a guardian whose devices are all removed later is not sent the chain again). There is no
// cap on the chain: at most `GUARDIAN_CHAIN_PER_CALL` copies are stored a call, and the publish lane calls again before each staging round until none is owed.
// A version goes again in two cases (spec 01 §6): the invitee's retry (`planGuardianChainRewrap`), and a new invitation to the same guardian.

export type EnsureGuardianChainsResult =
  | { kind: 'stored'; count: number }
  | { kind: 'refused'; reason: 'not-writer' | 'no-family' | 'stale-record' | 'not-mode2' | 'not-managing' | 'sender-not-bound' };

/** Copies stored per call at most; the publish lane asks again before each staging round. */
export const GUARDIAN_CHAIN_PER_CALL = 64;
const PER_CALL = GUARDIAN_CHAIN_PER_CALL;

/** The copies this device owes (see the top); returns the rows to commit, nothing is written here. */
export async function planGuardianChains(args: {
  snapshot: Snapshot; chain: readonly VerifiedEvent[]; device: DeviceKey; person: string; rng: Rng; clock: Clock;
  marker(name: string): Promise<string | null>;
}): Promise<{ events: EventRow[]; queue: OutboxRow[]; meta: Record<string, string> } | EnsureGuardianChainsResult> {
  const { snapshot, chain, device, person } = args, record = snapshot.ledger.record;
  if (record.storage.mode !== 2) return { kind: 'refused', reason: 'not-mode2' };
  if ((record.handoverTo ?? record.managing) !== person) return { kind: 'refused', reason: 'not-managing' };
  const out = { events: [] as EventRow[], queue: [] as OutboxRow[], meta: {} as Record<string, string> };
  const joining = record.guardians.filter(guardian => guardian.pubkey !== person && (record.devices[guardian.pubkey] ?? []).length === 0);
  if (joining.length === 0) return out;
  if (chain.length !== snapshot.records.length || chain.some((event, index) => event.id !== snapshot.records[index]!.eventId)) return { kind: 'refused', reason: 'stale-record' };
  const sender = liveBinding(snapshot, device.pubkey, person);
  if (!sender) return { kind: 'refused', reason: 'sender-not-bound' };
  const key = helloNamingKey(device.secretKey), scope = new OpeningScope();
  try {
    for (const guardian of joining) for (const version of chain) {
      if (out.events.length >= PER_CALL) return out;
      const marker = chainMarkerName(key, guardian.pubkey, version.id);
      if (await args.marker(marker) !== null) continue;
      const built = buildRecordWrap({ record: version, device, recipient: guardian.pubkey, rng: args.rng, clock: args.clock, scope });
      const now = args.clock.nowSeconds();
      out.events.push({ id: built.event.id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: now });
      out.queue.push({ id: outboxKeyOf({ type: 'event', ref: built.event.id }), type: 'event', ref: built.event.id, relays: {}, createdAt: now });
      const proof: HelloProof = { v: 1, tuple: ['guardian-chain', 1, record.familyId, person, device.pubkey, guardian.pubkey, version.id], wrapId: built.event.id,
        wireDigest: wireDigest(built.wire), senderBinding: sender.binding };
      out.meta[helloProofName(key, built.event.id)] = JSON.stringify(proof);
      out.meta[marker] = JSON.stringify(built.event.id);
    }
  } finally { key.fill(0); scope.cancel(); }
  return out;
}

export type RewrapGuardianChainResult =
  | { kind: 'cleared'; count: number }
  | { kind: 'refused'; reason: 'not-writer' | 'no-family' | 'stale-record' | 'not-mode2' | 'not-managing' | 'not-joining' };

/**
 * The invitee retried (spec 01 §6: the managing guardian re-wraps the record whenever they retry; add-guardian.ts judges the retry): the markers of the copies for
 * `guardian` whose wrap is no longer waiting here are cleared, so `planGuardianChains` stores a fresh copy of each of those versions. A copy still waiting (`queued`:
 * its queue row has not reached the publish quorum on the family's relays) is not published yet, so there is nothing to redo for it (and a second retry before the fresh copies go out clears nothing more). Only while this person manages and
 * the record lists no device for the guardian. Returns the marker names to clear (null each); nothing is written here.
 */
export async function planGuardianChainRewrap(args: {
  snapshot: Snapshot; chain: readonly VerifiedEvent[]; device: DeviceKey; person: string; guardian: string;
  marker(name: string): Promise<string | null>; queued(wrapId: string): boolean;
}): Promise<{ meta: Record<string, null> } | RewrapGuardianChainResult> {
  const { snapshot, chain, device, person, guardian } = args, record = snapshot.ledger.record;
  if (record.storage.mode !== 2) return { kind: 'refused', reason: 'not-mode2' };
  if ((record.handoverTo ?? record.managing) !== person) return { kind: 'refused', reason: 'not-managing' };
  if (guardian === person || !record.guardians.some(value => value.pubkey === guardian) || (record.devices[guardian] ?? []).length > 0) return { kind: 'refused', reason: 'not-joining' };
  const key = helloNamingKey(device.secretKey), meta: Record<string, null> = {};
  try {
    for (const version of chain) {
      const name = chainMarkerName(key, guardian, version.id), held = await args.marker(name);
      if (held === null) continue;
      let wrapId: unknown = null;
      try { wrapId = JSON.parse(held); } catch { /* an unreadable marker is cleared */ }
      if (typeof wrapId === 'string' && args.queued(wrapId)) continue;
      meta[name] = null;
    }
  } finally { key.fill(0); }
  return { meta };
}
