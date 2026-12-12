import { childSelection } from '../../ai/child-policy';
import type { Snapshot } from '../pipeline/rebuild';
import type { SaveRequest } from '../pipeline/save';
import type { DeviceKey } from '../events/fact-event';
import { verifySignedEvent } from '../events/event';
import type { Clock, Rng } from '../ports';
import { liveBinding } from '../keys/device-root';
import { buildConcernNote } from '../keys/root-lock';
import type { MetaVault } from '../keys/meta-seal';
import { itemKey } from '../model/context';
import { parseWire, wireJson } from '../events/wire';
import { outboxKeyOf, type EventRow, type OutboxRow, type Write } from '../store/store';
import { helloNamingKey, helloProofName, type HelloProof } from './hello-publication-evidence';
import { wireDigest } from './record-wrap';
import { HEX32 } from '../bytes';
import { isPlainObject } from '../facts/content';
import { isConcernNote, type ConcernNote } from './concern';

import { localCopies, localConcernName, type LocalRecipient } from './local-concern';

export interface DraftConcern {
  entry: string;
  packet: string;
}
const purpose = (entry: string) => 'journal-concern-draft-v1:' + entry;

/** Keep the unsaved note addressed to its guardians, even in the child's sealed autosaved draft. */
export function prepareConcern(
  snap: Snapshot,
  child: string,
  device: DeviceKey,
  value: ConcernNote,
  rng: Rng,
  clock: Clock,
  vault: MetaVault,
  profiles: readonly LocalRecipient[] = [],
  feature: 'log_turn' | 'entry_wrap' = 'log_turn',
): DraftConcern | null {
  const record = snap.ledger.record,
    sender = liveBinding(snap, device.pubkey, child);
  if (
    !childSelection(snap, child, feature) ||
    !isConcernNote(value) ||
    !sender ||
    !record.children.some((c) => c.pubkey === child)
  )
    return null;
  const wraps =
    record.storage.mode === 1
      ? []
      : record.guardians.map(({ pubkey: recipient }) =>
          wireJson(buildConcernNote({ device, recipient, ...value, rng, clock })),
        );
  const local = localCopies(snap, child, device, value, profiles, rng, clock);
  const packet = vault.seal(
    purpose(value.entry),
    JSON.stringify({
      family: record.familyId,
      child,
      device: device.pubkey,
      binding: sender.binding,
      mode: record.storage.mode,
      feature,
      wraps,
      local,
    }),
  );
  return { entry: value.entry, packet };
}

/** Recheck the author, new entry, device binding and each current recipient under the write lock. */
export function concernWrite(
  snap: Snapshot,
  child: string,
  device: DeviceKey,
  requests: readonly SaveRequest[],
  draft: DraftConcern,
  clock: Clock,
  vault: MetaVault,
): Write | null {
  const record = snap.ledger.record,
    binding = liveBinding(snap, device.pubkey, child);
  if (
    !binding ||
    !record.children.some((c) => c.pubkey === child) ||
    !HEX32.test(draft.entry) ||
    typeof draft.packet !== 'string' ||
    draft.packet.length > 600_000 ||
    snap.model.items.has(itemKey(child, draft.entry, 'entry')) ||
    !requests.some(
      (r) =>
        r.vaultOwner === child &&
        r.tierName === 'own' &&
        r.content.type === 'entry' &&
        r.content.op === 'create' &&
        r.content.item === draft.entry &&
        r.content.set?.mode === 'guided_ai',
    )
  )
    return null;
  let data: unknown;
  try {
    data = JSON.parse(vault.open(purpose(draft.entry), draft.packet));
  } catch {
    return null;
  }
  if (
    !isPlainObject(data) ||
    data.family !== record.familyId ||
    data.child !== child ||
    data.device !== device.pubkey ||
    data.binding !== binding.binding ||
    !Array.isArray(data.wraps) ||
    data.wraps.length > 16
  )
    return null;
  // A guardian may turn this feature off while the child is reviewing the draft. Keep the child's writing.
  if (data.mode !== record.storage.mode) return {};
  if ((data.feature !== 'log_turn' && data.feature !== 'entry_wrap') || !childSelection(snap, child, data.feature))
    return {};
  const events: EventRow[] = [],
    queue: OutboxRow[] = [],
    meta: Record<string, string> = {};
  if (record.storage.mode === 1 && Array.isArray(data.local) && data.local.length) {
    meta[localConcernName(device, draft.entry)] = JSON.stringify(data.local);
  }
  const key = helloNamingKey(device.secretKey),
    seen = new Set<string>();
  try {
    for (const wire of data.wraps) {
      if (typeof wire !== 'string' || wire.length > 24000) return null;
      const wrap = verifySignedEvent(parseWire(wire));
      const recipient = wrap?.tags[0]?.[1];
      if (
        !wrap ||
        wrap.kind !== 1059 ||
        !recipient ||
        seen.has(recipient) ||
        wrap.tags.length !== 1 ||
        wrap.tags[0]?.length !== 2 ||
        wrap.tags[0]?.[0] !== 'p' ||
        wireJson(wrap) !== wire
      )
        return null;
      seen.add(recipient);
      if (!record.guardians.some((g) => g.pubkey === recipient)) continue;
      const at = clock.nowSeconds();
      events.push({
        id: wrap.id,
        wire,
        kind: wrap.kind,
        author: wrap.pubkey,
        v: null,
        c: null,
        authored: false,
        storedAt: at,
      });
      if (record.storage.mode !== 2) continue;
      const proof: HelloProof = {
        v: 1,
        tuple: ['child-concern', 1, record.familyId, child, device.pubkey, recipient, draft.entry],
        wrapId: wrap.id,
        wireDigest: wireDigest(wire),
        senderBinding: binding.binding,
      };
      meta[helloProofName(key, wrap.id)] = JSON.stringify(proof);
      queue.push({
        id: outboxKeyOf({ type: 'event', ref: wrap.id }),
        type: 'event',
        ref: wrap.id,
        relays: {},
        createdAt: at,
      });
    }
  } finally {
    key.fill(0);
  }
  return { events: { put: events }, outbox: { put: queue }, meta };
}
