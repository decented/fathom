import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import * as nip44 from 'nostr-tools/nip44';
import { HEX64, toHex, utf8 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { liveBinding } from '../keys/device-root';
import { buildConcernNote } from '../keys/root-lock';
import { itemKey } from '../model/context';
import type { Snapshot } from '../pipeline/rebuild';
import type { Clock, Rng } from '../ports';
import { isConcernNote, judgeConcern, type ConcernDecision, type ConcernNote } from './concern';

export interface LocalRecipient {
  person: string;
  device: string;
  familyId?: string;
}
export interface LocalCopy {
  person: string;
  device: string;
  binding: string;
  id: string;
  wire: string;
}

/** The sealed sidecar is local to the child's profile. Its name does not disclose an entry id. */
export function localConcernName(device: DeviceKey, entry: string) {
  return 'local-concern:p1:' + toHex(hmac(sha256, device.secretKey, utf8('local-concern-entry-v1:' + entry)));
}

function address(family: string, child: string, senderBinding: string, guardian: LocalRecipient, binding: string) {
  return [
    ['p', guardian.device],
    ['family', family],
    ['child', child, senderBinding],
    ['guardian', guardian.person, binding],
  ];
}

export function localCopies(
  snap: Snapshot,
  child: string,
  device: DeviceKey,
  value: ConcernNote,
  profiles: readonly LocalRecipient[],
  rng: Rng,
  clock: Clock,
): LocalCopy[] {
  const record = snap.ledger.record;
  const sender = liveBinding(snap, device.pubkey, child);
  if (record.storage.mode !== 1 || !sender) return [];
  const copies: LocalCopy[] = [];
  for (const target of profiles) {
    if (target.familyId !== record.familyId || !record.guardians.some((g) => g.pubkey === target.person)) continue;
    const bound = liveBinding(snap, target.device, target.person);
    if (!bound || copies.some((copy) => copy.device === target.device)) continue;
    const wrap = buildConcernNote({
      device,
      recipient: target.device,
      ...value,
      rng,
      clock,
      localAddress: address(record.familyId, child, sender.binding, target, bound.binding),
    });
    copies.push({
      person: target.person,
      device: target.device,
      binding: bound.binding,
      id: wrap.id,
      wire: wireJson(wrap),
    });
  }
  return copies;
}

/** Only the on-device profile key opens these layers. No identity signer, connection or outbox is involved. */
export function judgeLocalConcern(
  snap: Snapshot,
  guardian: string,
  device: DeviceKey,
  id: string,
  wire: string,
): ConcernDecision {
  const discard = { kind: 'discard' } as const;
  const record = snap.ledger.record;
  if (record.storage.mode !== 1 || !record.guardians.some((g) => g.pubkey === guardian) || wire.length > 24000)
    return discard;
  const open = (peer: string, contents: string) => {
    const shared = nip44.getConversationKey(device.secretKey, peer);
    try {
      return verifySignedEvent(parseWire(nip44.decrypt(contents, shared)));
    } finally {
      shared.fill(0);
    }
  };
  try {
    const wrap = verifySignedEvent(parseWire(wire));
    if (
      !wrap ||
      wrap.id !== id ||
      wrap.kind !== 1059 ||
      JSON.stringify(wrap.tags) !== JSON.stringify([['p', device.pubkey]])
    )
      return discard;
    const seal = open(wrap.pubkey, wrap.content);
    if (!seal || seal.kind !== 13 || seal.tags.length) return discard;
    const inner = open(seal.pubkey, seal.content);
    if (!inner || inner.kind !== 4466 || inner.pubkey !== seal.pubkey || inner.content.length > 4096) return discard;
    const value: unknown = JSON.parse(inner.content);
    if (!isConcernNote(value)) return discard;
    const child = inner.tags[2]?.[1];
    if (!child || !record.children.some((c) => c.pubkey === child)) return discard;
    const senderId = inner.tags[2]?.[2],
      recipientId = inner.tags[3]?.[2];
    if (
      !senderId ||
      !recipientId ||
      !HEX64.test(senderId) ||
      !HEX64.test(recipientId) ||
      JSON.stringify(inner.tags) !==
        JSON.stringify(
          address(record.familyId, child, senderId, { person: guardian, device: device.pubkey }, recipientId),
        )
    )
      return discard;
    const sender = liveBinding(snap, seal.pubkey, child);
    const recipient = liveBinding(snap, device.pubkey, guardian);
    for (const key of [seal.pubkey, device.pubkey]) {
      if (snap.ledger.conflicts.has(key)) return discard;
      if (!snap.ledger.devices.has(key)) return { kind: 'await-binding', device: key };
    }
    if (sender?.binding !== senderId || recipient?.binding !== recipientId) return discard;
    return judgeConcern(snap, guardian, device.pubkey, seal.pubkey, value);
  } catch {
    return discard;
  }
}

export function localEntry(snap: Snapshot, device: DeviceKey, child: string, factId: string) {
  const fact = snap.ledger.facts.get(factId);
  if (
    snap.ledger.record.storage.mode !== 1 ||
    fact?.author !== device.pubkey ||
    fact.vaultOwner !== child ||
    fact.content.type !== 'entry' ||
    fact.content.op !== 'create' ||
    !liveBinding(snap, device.pubkey, child)
  )
    return null;
  const entry = snap.model.items.get(itemKey(child, fact.content.item, 'entry'))?.result.state;
  return entry && !entry.tombstoned && entry.creatorFactId === factId && entry.fields.mode === 'guided_ai'
    ? fact.content.item
    : null;
}
