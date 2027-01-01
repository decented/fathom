import { isAttemptErrorCode, outboxQuorum, planOutbox, uploadRefusalStatus, type AttemptErrorCode, type MediaAvailability, type PlanRow, type TrustedOutboxSnapshot } from '../core/sync/outbox';

export type LocalQueueBlocker =
  | 'configuration' | 'invalid-configuration' | 'public-media-consent'
  | 'media-delivery' | 'missing-media' | 'local-only-media'
  | 'not-authorized' | 'device-only-mode' | 'unsupported-mode' | 'root-delivery' | 'other';
export interface QueueLaneView {
  total: number;
  /** Historical receipts for current targets, not publication eligibility. acceptedEverywhere is a subset of acceptedEnough. */
  acceptedEnough: number;
  acceptedEverywhere: number;
  allTargetsRefused: number;
  blocked: readonly { reason: LocalQueueBlocker; count: number }[];
  /** Spec 05 §5: rows too few relays take at their size (they stay queued), and the relays that refused them, sorted. */
  tooLarge: { count: number; relays: readonly string[] };
}
export interface ServerReceiptView {
  endpoint: string;
  role: 'relay' | 'media';
  accepted: number;
  pending: number;
  refused: number;
  /** Spec 05 §5: queued events this relay refused, or is known to refuse, for their size (a refusal for good). */
  tooLarge: number;
  /** At most eight distinct notes, each <=240 characters; render escaped plain text, never HTML/links. */
  notes: readonly string[];
}
/** A configured relay that refused a staged gift wrap (a private delivery to the family's devices: keys and shared copies), with the reason its receipt kept. */
export interface KeyDeliveryRefusal {
  endpoint: string;
  /** The relay's stated reason as this device recorded it (NIP-01 `OK false` message, control characters already replaced, at most 240 characters); null when none was kept. */
  note: string | null;
}
export interface LocalQueueView {
  revision: string;
  configurationRevision: string;
  events: QueueLaneView;
  blobs: QueueLaneView;
  servers: readonly ServerReceiptView[];
  mediaBelowQuorum: readonly MediaQueueDetail[];
  /** One entry per configured relay that refused a staged gift wrap, sorted by endpoint; the reason is the one on that relay's newest refused wrap (newest row, then its reference). Nothing new is stored or fetched. */
  keyDeliveryRefusals: readonly KeyDeliveryRefusal[];
  /** Changes, and photos no such change names, that aren't on enough relays or media servers yet; `refused`: those so many refuse that they can't be. Without what stays here or never goes, and without
   * staged gift wraps, of which only the publish lane knows which those are (`SyncTransportStatus.wrapsUnsent`). */
  unsent: number;
  refused: number;
}
export type MediaHoldReason = 'authorization' | 'preparation' | 'invalid-blob' | 'invalid-blob-size';
/** Private attempt metadata, consumed by the local projection and never included in its result. */
export interface MediaQueueHold { ref: string; endpoint: string; reason: MediaHoldReason }
export interface MediaServerResult {
  endpoint: string;
  outcome: 'accepted' | 'refused' | 'retry' | 'no-result';
  retryAt: number | null;
  httpStatus: number | null;
  retryReason?: AttemptErrorCode;
  hold?: MediaHoldReason;
}
export interface MediaQueueDetail {
  index: number;
  blocker: LocalQueueBlocker | null;
  servers: readonly MediaServerResult[];
}
function mediaBlocker(value: MediaAvailability | undefined): LocalQueueBlocker {
  if (!value) return 'missing-media';
  if (value.kind === 'device-only') return value.localBytes ? 'local-only-media' : 'missing-media';
  if (value.kind === 'uploadable') return value.localBytes ? 'media-delivery' : 'missing-media';
  if (value.reason === 'consent-unknown' || value.reason === 'media-policy-error') return 'public-media-consent';
  if (value.reason === 'invalid-configuration') return 'invalid-configuration';
  if (value.reason === 'no-authorized-reference' || value.reason === 'barred') return 'not-authorized';
  return value.reason === 'missing-bytes' || value.reason === 'missing-blob-metadata' ? 'missing-media' : 'other';
}

function dependencyReady(value: MediaAvailability | undefined, targets: readonly string[]): boolean {
  if (!value || value.kind === 'blocked') return false;
  if (value.kind === 'device-only') return value.reason === 'child-media-declined' || targets.length === 0;
  const receipts = Object.fromEntries(value.accepted.map((endpoint) => [endpoint, { state: 'ok' as const, attempts: 0, nextAt: null }]));
  return outboxQuorum(receipts, targets).sent;
}

function blocker(row: PlanRow, reason: string | undefined, sent: boolean, mediaTargets: readonly string[]): LocalQueueBlocker | null {
  switch (reason) {
    // A staged gift wrap: the generic outbox never sends it, the publish lane's wrap half proves and sends it itself (spec 05 §5–6); not a wait to show.
    case 'unknown-wrap-provenance': return null;
    // A fact or staged wrap naming a re-root's new root waits for that root's locks and deliveries to reach quorum (spec 04 §6, 05 §5): a wait, not a refusal.
    case 'awaiting-root-delivery': return 'root-delivery';
    // A purge that goes after what its take-back kept (spec 05 §5): one more thing waiting to be sent, and what it waits for is in the queue too.
    case 'awaiting-kept-words': return null;
    case 'device-only-mode': return 'device-only-mode';
    case 'unsupported-mode': return 'unsupported-mode';
    case 'awaiting-configuration': return 'configuration';
    case 'invalid-configuration': return 'invalid-configuration';
    case 'missing-bytes': return 'missing-media';
    case 'device-only-media': return 'local-only-media';
    case 'consent-unknown': case 'media-policy-error': return 'public-media-consent';
    case 'media-not-ready': {
      const values = [...new Set([...(row.row.needs ?? []), ...row.dependencies.keys()])]
        .map((hash) => row.dependencies.get(hash)).filter((value) => !dependencyReady(value, mediaTargets)).map(mediaBlocker);
      // Name the most immediately useful wait when more than one dependency is blocked.
      const order: LocalQueueBlocker[] = ['not-authorized', 'invalid-configuration', 'public-media-consent', 'missing-media', 'media-delivery', 'local-only-media', 'other'];
      return order.find((value) => values.includes(value)) ?? 'other';
    }
    default:
      if (reason) return row.row.type === 'blob' && row.media?.kind === 'blocked' ? mediaBlocker(row.media) : 'not-authorized';
      // Copies to additional servers do not hold up the note after media quorum.
      return row.row.type === 'blob' && !sent ? 'media-delivery' : null;
  }
}

const NEVER_GOES: ReadonlySet<LocalQueueBlocker | null> = new Set<LocalQueueBlocker>(['device-only-mode', 'unsupported-mode', 'local-only-media', 'not-authorized']);
/** So many of the targets refuse the row that the rest are too few. A relay that asked for a pause takes it later. */
function refusedFor(row: PlanRow, targets: readonly string[], accepted: ReadonlySet<string>): boolean {
  const open = targets.filter((id) => accepted.has(id) || !row.tooLarge?.includes(id) && (row.row.relays[id]?.state !== 'refused' || row.row.relays[id]?.note?.startsWith('rate-limited:')));
  return targets.length > 0 && open.length < Math.min(2, targets.length);
}

/** Queue eligibility/receipts only, with no preparation or dispatch authority. */
export function localQueueView(snapshot: TrustedOutboxSnapshot, nowSec: number, mediaHolds: readonly MediaQueueHold[] = []): LocalQueueView {
  const plan = planOutbox({ snapshot, nowSec, active: false, reserved: [], cursors: { event: null, blob: null } });
  const lane = (): QueueLaneView => ({ total: 0, acceptedEnough: 0, acceptedEverywhere: 0, allTargetsRefused: 0, blocked: [], tooLarge: { count: 0, relays: [] } });
  const refusing = { event: new Set<string>(), blob: new Set<string>() };
  const events = lane(), blobs = lane();
  const mediaTargets = [...new Set(snapshot.configuration.media.map(target => target.id))], relayTargets = [...new Set(snapshot.configuration.relays.map(target => target.id))];
  const photos: string[] = [], awaited = new Set<string>();
  let unsent = 0, refusedRows = 0;
  const holds = new Map(mediaHolds.map(hold => [JSON.stringify([hold.ref, hold.endpoint]), hold.reason]));
  const mediaBelowQuorum: MediaQueueDetail[] = [];
  const blocked = { event: new Map<LocalQueueBlocker, number>(), blob: new Map<LocalQueueBlocker, number>() };
  for (let i = 0; i < plan.rows.length; i++) {
    const status = plan.rows[i]!, row = snapshot.rows[i]!, summary = status.key.type === 'event' ? events : blobs;
    summary.total++;
    if (status.sent) summary.acceptedEnough++;
    if (status.complete) summary.acceptedEverywhere++;
    if (status.allRefused) summary.allTargetsRefused++;
    const wait = blocker(row, status.blocked, status.sent, mediaTargets);
    if (status.key.type === 'event' && !status.sent && status.blocked !== 'unknown-wrap-provenance' && (status.blocked === 'media-not-ready' || !NEVER_GOES.has(wait))) {
      unsent++;
      for (const hash of [...(row.row.needs ?? []), ...row.dependencies.keys()]) awaited.add(hash);
      if (refusedFor(row, relayTargets, new Set(relayTargets.filter(id => row.row.relays[id]?.state === 'ok')))) refusedRows++;
    }
    if (status.key.type === 'blob' && mediaTargets.length > 0) {
      const accepted = new Set(row.media?.kind === 'uploadable' ? row.media.accepted : []);
      for (const endpoint of mediaTargets) if (row.row.relays[endpoint]?.state === 'ok') accepted.add(endpoint);
      if (mediaTargets.filter(endpoint => accepted.has(endpoint)).length < Math.min(2, mediaTargets.length)) {
        if (!NEVER_GOES.has(wait)) { photos.push(status.key.ref); if (refusedFor(row, mediaTargets, accepted)) refusedRows++; }
        const servers = mediaTargets.map((endpoint): MediaServerResult => {
          const receipt = row.row.relays[endpoint], hold = holds.get(JSON.stringify([status.key.ref, endpoint]));
          const retryAt = receipt?.nextAt != null && receipt.nextAt > nowSec && receipt.nextAt <= nowSec + 600 ? receipt.nextAt : null;
          if (accepted.has(endpoint)) return { endpoint, outcome: 'accepted', retryAt: null, httpStatus: null };
          const refused = receipt?.state === 'refused';
          const note = !refused ? receipt?.note : undefined;
          const retryReason = isAttemptErrorCode(note, true) ? note : undefined;
          const failed = !!receipt && (receipt.attempts > 0 || retryReason !== undefined);
          return { endpoint, outcome: refused ? 'refused' : failed ? 'retry' : 'no-result', retryAt: refused || failed ? retryAt : null,
            httpStatus: refused ? uploadRefusalStatus(receipt.note) : null, ...(hold ? { hold } : {}), ...(retryReason ? { retryReason } : {}) };
        });
        mediaBelowQuorum.push({ index: summary.total, blocker: status.blocked ? wait : null, servers });
      }
    }
    if (wait) blocked[status.key.type].set(wait, (blocked[status.key.type].get(wait) ?? 0) + 1);
    // A row waiting for something else first (media, a root delivery) is shown under that wait; once it could go, a size refusal that keeps it from quorum shows.
    else if (status.oversized) {
      summary.tooLarge.count++;
      for (const relay of status.tooLarge ?? []) refusing[status.key.type].add(relay);
    }
  }
  for (const [kind, summary] of [['event', events], ['blob', blobs]] as const) {
    summary.tooLarge = { count: summary.tooLarge.count, relays: [...refusing[kind]].sort() };
    summary.blocked = [...blocked[kind]].map(([reason, count]) => ({ reason, count })).sort((a, b) => a.reason < b.reason ? -1 : 1);
  }
  const servers: LocalQueueView['servers'][number][] = [];
  for (const [role, targets, kind] of [['relay', snapshot.configuration.relays, 'event'], ['media', snapshot.configuration.media, 'blob']] as const) {
    for (const target of new Map(targets.map((value) => [value.id, value])).values()) {
      let accepted = 0, pending = 0, refused = 0, tooLarge = 0;
      const notes = new Set<string>();
      for (const planned of snapshot.rows) {
        if (planned.row.type !== kind) continue;
        if (planned.tooLarge?.includes(target.id)) tooLarge++;
        const receipt = planned.row.relays[target.id];
        if (receipt?.state === 'ok') accepted++;
        else if (receipt?.state === 'refused') {
          refused++;
          // A later attempt that failed another way leaves its code on the row: no reason the server gave.
          if (typeof receipt.note === 'string' && !isAttemptErrorCode(receipt.note, true)) {
            notes.add(receipt.note.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240));
            if (notes.size > 8) notes.delete([...notes].sort().at(-1)!);
          }
        } else pending++;
      }
      servers.push({ endpoint: target.id, role, accepted, pending, refused, tooLarge, notes: [...notes].sort() });
    }
  }
  // Staged gift wraps are the queue's blocked rows the publish lane's wrap half sends itself. The queue cannot tell a key delivery from a shared copy, so both count.
  const refusedWraps = new Map<string, { createdAt: number; ref: string; note: string | null }>();
  for (const target of new Map(snapshot.configuration.relays.map((value) => [value.id, value])).values()) {
    for (const planned of snapshot.rows) {
      if (planned.row.type !== 'event' || planned.source.kind !== 'blocked' || planned.source.reason !== 'unknown-wrap-provenance') continue;
      const receipt = planned.row.relays[target.id];
      if (receipt?.state !== 'refused') continue;
      const held = refusedWraps.get(target.id);
      if (held && (held.createdAt > planned.row.createdAt || held.createdAt === planned.row.createdAt && held.ref >= planned.row.ref)) continue;
      const note = typeof receipt.note === 'string' && !isAttemptErrorCode(receipt.note, true) ? receipt.note.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
      refusedWraps.set(target.id, { createdAt: planned.row.createdAt, ref: planned.row.ref, note: note === '' ? null : note });
    }
  }
  const keyDeliveryRefusals = [...refusedWraps].map(([endpoint, value]) => ({ endpoint, note: value.note })).sort((a, b) => a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0);
  return { revision: snapshot.revision, configurationRevision: snapshot.configuration.revision, events, blobs, servers, mediaBelowQuorum, keyDeliveryRefusals,
    unsent: unsent + photos.filter(hash => !awaited.has(hash)).length, refused: refusedRows };
}

/** Publication of this particular save, requiring quorum for every fact in a multi-fact edit. */
export function savedFactsState(snapshot: TrustedOutboxSnapshot, ids: readonly string[]): 'sent' | 'pending' | 'unknown' {
  if (!ids.length) return 'unknown';
  // Eligibility is read from the same plan the sender uses. The inactive plan never dispatches.
  const wanted = new Set(ids);
  const rows = snapshot.rows.filter(item => item.row.type === 'event' && wanted.has(item.row.ref));
  if (rows.length !== wanted.size || !snapshot.configuration.relays.length) return 'unknown';
  const plan = planOutbox({ snapshot: { ...snapshot, rows }, nowSec: 0, active: false, reserved: [], cursors: { event: null, blob: null } });
  const events = new Map(plan.rows.filter(row => row.key.type === 'event').map(row => [row.key.ref, row]));
  let pending = false;
  for (const id of ids) {
    const row = events.get(id);
    if (!row || row.blocked && row.blocked !== 'awaiting-kept-words' || row.oversized || row.allRefused) return 'unknown';
    if (!row.sent) pending = true;
  }
  return pending ? 'pending' : 'sent';
}
