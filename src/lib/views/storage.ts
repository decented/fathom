import { type Snapshot, syncBefore } from '../core';
import { listedDevice, removedHere } from '../core/bindings/signer-only';
import type { EndpointCodec } from '../core/sync/outbox';

export interface StorageEndpointView {
  role: 'relay' | 'media';
  /** Canonical ID for a valid mode-2 URL. Null for rejected or unsupported-mode input. */
  id: string | null;
  /** Render as text; never make viewing settings perform an external navigation/probe. */
  address: string;
  aliases: readonly string[];
  problem: 'invalid-address' | 'unsupported-mode' | null;
  /** Stage 1 has no network connection to describe. */
  connection: 'not-running' | 'unsupported';
}
export interface StorageView {
  recordId: string;
  mode: 1 | 2 | 3;
  /** Exact accepted authorization; does not imply this build exposes a write action. */
  managing: boolean;
  canManage: boolean;
  heldBy: 'another-managing-guardian' | 'handover' | null;
  /** The viewer may change the storage mode and servers from Settings: the managing guardian, or the adult of a family of one (spec 05 §1). */
  changesAvailable: boolean;
  relays: readonly StorageEndpointView[];
  media: readonly StorageEndpointView[];
  publicMediaConsent: 'unknown';
}
/** Display only. The injected codec is lightweight; no network binding is imported. */
export function storageView(snapshot: Snapshot, viewer: string, codec: EndpointCodec): StorageView {
  const record = snapshot.records.at(-1) ?? snapshot.ledger.record;
  const managing = record.managing === viewer;
  const canManage = managing && record.handoverTo === null && record.guardians.some((member) => member.pubkey === viewer);
  const result: StorageView = {
    recordId: record.eventId, mode: record.storage.mode, managing, canManage,
    heldBy: !managing ? 'another-managing-guardian' : record.handoverTo !== null ? 'handover' : null,
    changesAvailable: canManage, relays: [], media: [], publicMediaConsent: 'unknown',
  };
  const storage = record.storage;
  if (storage.mode === 1) return result;
  if (storage.mode === 3) {
    const endpoint = (role: StorageEndpointView['role'], address: string): StorageEndpointView => ({
      role, id: null, address, aliases: [address], problem: 'unsupported-mode', connection: 'unsupported',
    });
    return { ...result, relays: [endpoint('relay', storage.relay)], media: [endpoint('media', storage.media)] };
  }
  const invalid = (role: StorageEndpointView['role'], address: string): StorageEndpointView => ({
    role, id: null, address, aliases: [address], problem: 'invalid-address', connection: 'not-running',
  });
  try {
    const normalized = codec.normalize({ mode: 2, relays: [...storage.relays], media: [...storage.media] });
    if (normalized.mode !== 2) throw new Error('wrong codec mode');
    const endpoints = (role: StorageEndpointView['role']): StorageEndpointView[] => {
      const raw = role === 'relay' ? storage.relays : storage.media;
      const seen = new Set<string>(), ids = new Set<string>();
      const views: StorageEndpointView[] = [];
      for (const target of role === 'relay' ? normalized.relays : normalized.media) {
        if (!target.id || target.id !== target.url || ids.has(target.id) || target.aliases.length === 0) throw new Error('invalid codec result');
        ids.add(target.id);
        for (const alias of target.aliases) {
          if (!raw.includes(alias) || seen.has(alias)) throw new Error('invalid codec alias');
          seen.add(alias);
        }
        views.push({ role, id: target.id, address: target.url, aliases: [...target.aliases], problem: null, connection: 'not-running' });
      }
      for (const problem of normalized.invalid.filter((value) => value.role === role)) {
        if (!raw.includes(problem.raw) || seen.has(problem.raw)) throw new Error('invalid codec problem');
        seen.add(problem.raw); views.push(invalid(role, problem.raw));
      }
      if (raw.some((address) => !seen.has(address))) throw new Error('codec omitted address');
      return views.sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
    };
    return { ...result, relays: endpoints('relay'), media: endpoints('media') };
  } catch {
    // A broken normalizer must never make signed configured addresses disappear.
    return { ...result, relays: [...new Set(storage.relays)].map((value) => invalid('relay', value)),
      media: [...new Set(storage.media)].map((value) => invalid('media', value)) };
  }
}

/** Whether only the messages to the person can bring this device a version: an adult's device that the record doesn't list, and that isn't removed. */
export function readsIdentity(snapshot: Snapshot, person: string, device: string): boolean {
  const { ledger } = snapshot, { record } = ledger;
  return record.guardians.some((guardian) => guardian.pubkey === person) && !listedDevice(record, person, device) && !removedHere(ledger, device);
}

/**
 * The relays "Look for it now" asks (spec 05 §1 "Sync turned off, and on again"), named on the screen before the press; none where it isn't offered. It is offered where the newest version has sync off
 * and an earlier one had it on, but not on a device removed here, nor to the managing guardian where the record lists no other device of theirs: nobody else can turn sync on, and there it is "Turn on sync".
 */
export function relaysToLookAt(snapshot: Snapshot, person: string, device: string): readonly string[] {
  const { ledger, records } = snapshot, before = syncBefore(records);
  if (!before || removedHere(ledger, device)) return [];
  if (ledger.record.managing === person && !(ledger.record.devices[person] ?? []).some((other) => other !== device)) return [];
  return before.relays;
}
