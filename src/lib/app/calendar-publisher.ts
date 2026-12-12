import { fromHex, itemKey, wireJson, type Rng, type Snapshot } from '../core';
import type { Fathom } from '../core';
import { readCalShare, type CalShare } from '../core/facts/cal-share';
import { emptyPcalRecord, pcalDelivered, pcalEventRefused, pcalMarkSent, pcalRefused, planPcalPublish, readPcalRecord, type PcalFailure, type PcalOutgoing, type PcalPubRecord, type PcalRefusal, type PcalSource, type PcalVersion } from '../core/calendar/pcal-publish';
import { newestPcalMeta, openPcalMeta, pcalDKey, pcalMetaD, pcalPub, readPcalTags, verifyPcalEvent, PCAL_DELETE_KIND, PCAL_ENTRY_KIND, PCAL_META_KIND, PCAL_LIVE_MAX } from '../core/calendar/pcal-wire';
import { calendarSources, namedCalendars } from '../views/calendar';
import { calendarAccess } from './audience-access';
import type { CalendarGrant, CalendarReadResult, CalendarReadStop, CalendarTransport } from './calendar-transport';
import type { Timers } from './runtime-ports';

// Private shared calendars, publishing (spec 09 B.4, B-1, B-2): the device-side half. The scheduler task `private-calendar-publish` diffs and enqueues (`publishRound`); the
// publish lane drains the queue on the pool's calendar socket (`attachCalendarTransport`). A round never waits on the network: it reads the snapshot and this device's sealed
// record, signs, writes the record and enqueues. Only the device a share names as `publisher` does any of this, and only for `state: on` (plus the terminal publication
// of a stopped or compromised share, B.6).
//
// Delivery is per relay (M1): an event is delivered once every share relay has taken it or refuses the share for good, and the sealed record keeps which relays took
// which version, so a reload resumes what is unfinished (Stop's included). A refusal for good (`auth-required`, `blocked`, `restricted`, on a publication or a read) is
// kept in the record: that relay is never sent to or read from again for the share (M2, M3). Anything else backs the relay off, at most ten minutes apart.

/** The publisher record's queue item: one signed event for one share, offered to one relay. */
interface Item { share: string; pub: string; key: string; kind: PcalOutgoing['kind']; d: string; h: string; rev: number; eventId: string; wire: string }
/** Each relay of each share keeps its own order (m1): the head in flight, then entries, then the meta, then kind 5s. So the meta never overtakes the entries it lists,
 * and a kind 5 never overtakes the meta without its entry. */
interface Lane { share: string; pub: string; relay: string; items: Item[]; busy: boolean; until: number; step: number }
/**
 * The read-back (B-2, M3, M5). `done` once every share relay that does not refuse for good has answered both reads to EOSE or timed out, and at least one answered:
 * `highestN` and `seen` are the highest across all of them, and `lagging` the relays that timed out (re-checked at the next open). `failed` until then, tried again
 * from `at`. `refused` when every share relay refuses for good.
 */
export type ReadBackState =
  | { kind: 'pending' } | { kind: 'running' }
  | { kind: 'done'; highestN: number; seen: Map<string, number>; lagging: string[] }
  | { kind: 'failed'; at: number; step: number }
  | { kind: 'refused' };

interface Registry {
  lanes: Map<string, Lane>;
  grants: CalendarGrant[];
  readBack: Map<string, ReadBackState>;
  /** Share relays that refuse the share for good, as its record holds them. */
  refusing: Map<string, Set<string>>;
  /** Events the last round left out of each share (over the caps; m3). */
  skipped: Map<string, number>;
  /** The read-back in flight for each share, at most one (Minor 7): its token, so only the current one's result counts, and its abort. */
  reading: Map<string, { token: number; abort: AbortController }>;
  /** Shares held back because a relay only timed out on a read-back that has never seen every relay (Minor 1): shown as behind. */
  held: Set<string>;
  /** This device's key and the identity's: never granted, and the Worker is told never to sign or send for them (M6). */
  protect: string[];
  transport: AttachedTransport | null;
  locks: Map<string, Promise<unknown>>;
  /** Asked when a read-back finishes, so a round runs with what it found. */
  wake: (() => void) | null;
}
interface AttachedTransport { transport: CalendarTransport; live(): boolean; timers: Timers; nowSec(): number; onError(error: unknown): void; kick(): void }
const registries = new WeakMap<Fathom, Registry>();
function registry(f: Fathom): Registry {
  let r = registries.get(f);
  if (!r) { r = { lanes: new Map(), grants: [], readBack: new Map(), refusing: new Map(), skipped: new Map(), held: new Set(), reading: new Map(), protect: [], transport: null, locks: new Map(), wake: null }; registries.set(f, r); }
  return r;
}

/** Local back-off of one relay lane after a send that did not go through (offline, a slot not free, a timeout, a refusal that may pass), in seconds. */
const BACKOFF_SEC = [5, 30, 120, 600] as const;
/** The read-back is tried again this long after it could not finish, in seconds. */
const READ_BACK_RETRY_SEC = [60, 120, 300, 600] as const;
/** Read-back passes a relay may fail (no socket, a failure) before it counts as lagging rather than holding the read-back unfinished. */
const READ_BACK_PATIENCE = 2;
const REFUSALS: readonly [string, PcalRefusal][] = [['auth-required:', 'auth-required'], ['blocked:', 'blocked'], ['restricted:', 'restricted']];
/** A relay's answer that refuses one event for good, not the share (the final review's Minor 2): `invalid:`, or an event too large for it. */
const refusesEvent = (note: string): boolean => note.startsWith('invalid:') || /\btoo (?:large|big|long)\b/i.test(note);

/** One share's work at a time: a round's plan and a relay's receipt never write the record over each other. */
function locked<T>(f: Fathom, share: string, body: () => Promise<T>): Promise<T> {
  const r = registry(f), prior = r.locks.get(share) ?? Promise.resolve();
  const next = prior.then(body, body);
  r.locks.set(share, next.catch(() => {}));
  return next;
}
export async function readRecord(f: Fathom, share: string): Promise<PcalPubRecord | undefined> { return readPcalRecord(await f.privateCalendarRecord(share)); }
const writeRecord = (f: Fathom, share: string, record: PcalPubRecord): Promise<boolean> => f.setPrivateCalendarRecord(share, JSON.stringify(record));
/** Records `relay` as refusing `share` for good (M2, M3), in the sealed record and here. */
async function recordRefusals(f: Fathom, share: string, pub: string, n: number, refusals: readonly [string, PcalRefusal][], lastError?: PcalFailure): Promise<void> {
  if (refusals.length === 0 && !lastError) return;
  const r = registry(f), set = r.refusing.get(share) ?? new Set<string>();
  for (const [relay] of refusals) set.add(relay);
  r.refusing.set(share, set);
  await locked(f, share, async () => {
    const current = await readRecord(f, share);
    let next = current && current.pub === pub ? current : emptyPcalRecord(pub, n);
    for (const [relay, why] of refusals) next = pcalRefused(next, relay, why);
    if (lastError && next.lastError !== lastError) next = { ...next, lastError };
    if (next !== current) await writeRecord(f, share, next);
  });
}
const refusingOf = (record: PcalPubRecord | undefined): Set<string> => new Set(Object.keys(record?.refusing ?? {}));

// ---- the shares this profile holds ----

export interface HeldShare { item: string; share: CalShare }
/** Every live `cal.share` in `person`'s vault whose fields are whole. */
export function heldShares(snap: Snapshot, person: string): HeldShare[] {
  const out: HeldShare[] = [];
  for (const m of snap.model.items.values()) {
    if (m.vaultOwner !== person || m.type !== 'cal.share' || !m.result.state || m.result.state.tombstoned) continue;
    const share = readCalShare(m.result.state.fields);
    if (share) out.push({ item: m.result.state.item, share });
  }
  return out.sort((a, b) => (a.item < b.item ? -1 : 1));
}
/** The share item's first accepted create's Lamport counter, for ordering shares of one calendar and against device removals. */
export function shareCreatedL(snap: Snapshot, person: string, item: string): bigint | null {
  const state = snap.model.items.get(itemKey(person, item, 'cal.share'))?.result.state;
  const l = state?.creatorFactId ? snap.ledger.facts.get(state.creatorFactId)?.l : undefined;
  return l === undefined ? null : BigInt(l);
}
/** A share that a newer live share of the same calendar has replaced (a re-share after Stop or a compromise, B.1). */
export function hasSuccessor(snap: Snapshot, person: string, held: HeldShare, all: readonly HeldShare[]): boolean {
  const mine = shareCreatedL(snap, person, held.item) ?? 0n;
  return all.some((o) => o.item !== held.item && o.share.calendar === held.share.calendar && (shareCreatedL(snap, person, o.item) ?? 0n) > mine);
}

/** The calendar's events as the publisher shares them (the owner's own vault, as this device folds them). */
export function shareSources(f: Fathom, snap: Snapshot, calendar: string): PcalSource[] {
  return calendarSources(snap, f.person, calendarAccess(snap, f, null)).filter((s) => s.owner === f.person && s.calendar?.id === calendar).map((s) => ({ item: s.id, event: s.event, ...(s.copied ? { copied: true } : {}) }));
}
export function calendarTitle(f: Fathom, snap: Snapshot, calendar: string): string | null {
  return namedCalendars(snap, f.person, calendarAccess(snap, f, null)).find((c) => c.owner === f.person && c.id === calendar)?.name ?? null;
}

// ---- the round (the scheduler task) ----

export interface RoundContext {
  f: Fathom;
  /** This device's pubkey. */
  device: string;
  rng: Rng;
  nowSec(): number;
  /** Today's date where this device is (age-out, M-6). */
  today(): string;
  /** Pauses a share (B.2) or tombstones a finished predecessor; the caller saves under the writer. */
  onError?(error: unknown): void;
}
export type ShareWork = 'published' | 'idle' | 'paused' | 'behind' | 'waiting-read-back' | 'not-publisher' | 'retired' | 'refused';

/**
 * One round for every share this device publishes: pause what sync settings no longer allow (B.2), start the read-back where it is owed (B-2), and diff and enqueue.
 * Never waits on the network.
 */
export async function publishRound(ctx: RoundContext): Promise<Map<string, ShareWork>> {
  const { f } = ctx, r = registry(f), out = new Map<string, ShareWork>();
  const snap = f.snapshot();
  if (!snap || !f.writable) return out;
  r.protect = [...new Set([ctx.device, f.person])];
  const all = heldShares(snap, f.person);
  const grants: CalendarGrant[] = [];
  for (const held of all) {
    const { item, share } = held;
    if (share.publisher !== ctx.device) { r.readBack.delete(item); dropLanes(r, item); out.set(item, 'not-publisher'); continue; }
    const storage = snap.ledger.record.storage;
    if (share.state === 'on' && (storage.mode !== 2 || share.relays.some((relay) => !storage.relays.includes(relay)))) {
      // B.2: a share relay left the family's relays, or the family left mode 2. A paused share contacts nothing.
      dropLanes(r, item);
      const state = snap.model.items.get(itemKey(f.person, item, 'cal.share'))?.result.state;
      await f.saveMany([{ vaultOwner: f.person, tierName: 'private', content: { type: 'cal.share', item, op: 'edit', set: { state: 'paused' } } }],
        { expectedItems: [{ vaultOwner: f.person, item, type: 'cal.share', factIds: state?.factIds ?? null }] });
      out.set(item, 'paused'); continue;
    }
    if (share.state === 'paused') { dropLanes(r, item); out.set(item, 'paused'); continue; }
    const terminal = share.state === 'stopped' || share.state === 'compromised';
    // A compromised share waits for the person to confirm the re-share (B.6), which makes its successor; only then is its stopped meta sent.
    if (share.state === 'compromised' && !hasSuccessor(snap, f.person, held, all)) { dropLanes(r, item); out.set(item, 'idle'); continue; }
    const pub = pcalPub(fromHex(share.sk));
    // M6: a calendar key is never this device's key or the identity's (B.1); a share that claims one is never granted.
    if (r.protect.includes(pub)) { dropLanes(r, item); out.set(item, 'idle'); continue; }
    let record = await readRecord(f, item);
    // m5: a stopped share's relay that left the family's relays can never be reached again: it counts as refusing, so the Stop can finish on the others.
    if (terminal && storage.mode === 2) {
      const left = share.relays.filter((relay) => !storage.relays.includes(relay) && !Object.hasOwn(record?.refusing ?? {}, relay));
      if (left.length) { await recordRefusals(f, item, pub, share.n, left.map((relay) => [relay, 'left'])); record = await readRecord(f, item); }
    }
    const refusing = refusingOf(record);
    r.refusing.set(item, refusing);
    const open = share.relays.filter((relay) => !refusing.has(relay));
    if (terminal && (open.length === 0 || record?.stopped && pcalDelivered(record, share.relays))) {
      // Its terminal publication has reached every relay, or the relay refuses for good (M1); or every relay refuses, so there is nothing left to reach. A
      // predecessor of a re-share is tombstoned now, which clears its keys from the folded state (B.1).
      dropLanes(r, item); r.readBack.delete(item);
      if (hasSuccessor(snap, f.person, held, all)) {
        const state = snap.model.items.get(itemKey(f.person, item, 'cal.share'))?.result.state;
        await f.saveMany([{ vaultOwner: f.person, tierName: 'private', content: { type: 'cal.share', item, op: 'tombstone' } }],
          { expectedItems: [{ vaultOwner: f.person, item, type: 'cal.share', factIds: state?.factIds ?? null }] });
        await f.setPrivateCalendarRecord(item, null);
      }
      out.set(item, 'retired'); continue;
    }
    if (storage.mode !== 2) { out.set(item, 'paused'); continue; }
    // B.2: every share relay refuses for good. Nothing is sent or read for it again; the Share screen says so.
    if (open.length === 0) { dropLanes(r, item); r.readBack.set(item, { kind: 'refused' }); out.set(item, 'refused'); continue; }
    grants.push({ share: item, pub, relays: open });
    // B-2: read back first, on becoming the publisher and on each open.
    // (A read-back that found every relay refusing, while some relay is still open, is out of date: it runs again.)
    const kept = r.readBack.get(item), back: ReadBackState = !kept || kept.kind === 'refused' ? { kind: 'pending' } : kept;
    if (back.kind !== 'done') {
      if (back.kind === 'pending' || back.kind === 'failed' && ctx.nowSec() >= back.at) startReadBack(f, item, share, record);
      out.set(item, 'waiting-read-back'); continue;
    }
    // M4: Stop and a compromise are never held back by a higher `n` (a thief holding the old key can sign one): the stopped meta goes out under the highest seen.
    if (!terminal && (back.highestN > share.n || (record?.n ?? 0) > share.n)) { out.set(item, 'behind'); continue; }
    // Minor 1: after a takeover, a relay that only timed out may hold a newer `n` this device has not seen. Until every relay that does not refuse has answered
    // once, nothing is published: the share stays behind, and the read-back runs again at the next open.
    if (!terminal && back.lagging.length > 0 && !record?.checked) { r.held.add(item); out.set(item, 'behind'); continue; }
    r.held.delete(item);
    const n = terminal ? Math.max(back.highestN, share.n, record?.n ?? 0) : share.n;
    const readKey = share.keys[String(share.n)];
    const title = calendarTitle(f, snap, share.calendar);
    if (!readKey || title === null) { out.set(item, 'idle'); continue; }
    const enqueued = await locked(f, item, async () => {
      const current = await readRecord(f, item);
      const plan = planPcalPublish({ sk: share.sk, n, readKey, title, sources: terminal ? [] : shareSources(f, snap, share.calendar), record: current, relays: share.relays,
        queued: (version) => queuedRelays(r, item, version), seen: back.seen, today: ctx.today(), now: ctx.nowSec(), rng: ctx.rng, mode: terminal ? 'stop' : 'publish' });
      r.skipped.set(item, plan.skipped.length);
      if (plan.changed && !await writeRecord(f, item, plan.record)) return 0;
      enqueue(r, item, pub, plan.outgoing);
      return plan.outgoing.length;
    });
    out.set(item, enqueued > 0 ? 'published' : 'idle');
  }
  const held = new Set(all.map((h) => h.item));
  for (const key of [...r.readBack.keys()]) if (!held.has(key)) r.readBack.delete(key);
  for (const [key, lane] of [...r.lanes]) if (!lane.busy && !grants.some((g) => g.share === lane.share && g.pub === lane.pub && g.relays.includes(lane.relay))) r.lanes.delete(key);
  setGrants(r, grants);
  r.transport?.kick();
  return out;
}

const laneKey = (share: string, relay: string): string => `${share}\n${relay}`;
function dropLanes(r: Registry, share: string): void { for (const [key, lane] of [...r.lanes]) if (lane.share === share && !lane.busy) r.lanes.delete(key); }
function setGrants(r: Registry, grants: CalendarGrant[]): void {
  const same = grants.length === r.grants.length && grants.every((g, i) => g.share === r.grants[i]!.share && g.pub === r.grants[i]!.pub && g.relays.join() === r.grants[i]!.relays.join());
  r.grants = grants;
  if (!r.transport) return;
  try { if (r.protect.length) r.transport.transport.protectCalendarKeys(r.protect); if (!same) r.transport.transport.setCalendarGrants(grants); } catch (error) { r.transport.onError(error); }
}
const granted = (r: Registry, lane: Pick<Lane, 'share' | 'pub' | 'relay'>): boolean => r.grants.some((g) => g.share === lane.share && g.pub === lane.pub && g.relays.includes(lane.relay));

/** The share relays whose queue holds exactly this version of this address. */
function queuedRelays(r: Registry, share: string, v: PcalVersion): Set<string> {
  const out = new Set<string>();
  for (const lane of r.lanes.values()) if (lane.share === share && lane.items.some((x) => x.key === v.key && x.kind === v.kind && x.h === v.h && x.rev === v.rev)) out.add(lane.relay);
  return out;
}
const RANK: Record<PcalOutgoing['kind'], number> = { [PCAL_ENTRY_KIND]: 0, [PCAL_META_KIND]: 1, [PCAL_DELETE_KIND]: 2 };

/**
 * Queue `outgoing`, each to its own relays (m1). A pending older version of the same address is replaced, never sent after the newer one: an entry in its place,
 * a kind 5 or the meta at the end. The head may be in flight, and is never replaced. The rest is then kept as entries, the meta, then kind 5s, so a kind 5 never
 * goes before the meta that drops its entry. One already queued (same version) is left as it is. The wire text is `wireJson` (id, pubkey, created_at, kind, tags,
 * content, sig): the only key order the Worker accepts on the calendar socket.
 */
function enqueue(r: Registry, share: string, pub: string, outgoing: readonly PcalOutgoing[]): void {
  for (const o of outgoing) {
    const item: Item = { share, pub, key: o.key, kind: o.kind, d: o.d, h: o.h, rev: o.rev, eventId: o.event.id, wire: wireJson(o.event) };
    for (const relay of o.relays) {
      const key = laneKey(share, relay);
      let lane = r.lanes.get(key);
      if (!lane) { lane = { share, pub, relay, items: [], busy: false, until: 0, step: 0 }; r.lanes.set(key, lane); }
      if (lane.items.some((x) => x.key === item.key && x.kind === item.kind && x.h === item.h && x.rev === item.rev)) continue;
      const fixed = lane.busy && lane.items.length > 0 ? 1 : 0;
      const at = lane.items.findIndex((x, i) => i >= fixed && x.key === item.key);
      if (at >= 0 && item.kind === PCAL_ENTRY_KIND) lane.items[at] = item;
      else { if (at >= 0) lane.items.splice(at, 1); lane.items.push(item); }
      const head = lane.items.slice(0, fixed), rest = lane.items.slice(fixed);
      lane.items = [...head, ...rest.map((x, i) => ({ x, i })).sort((a, b) => RANK[a.x.kind] - RANK[b.x.kind] || a.i - b.i).map(({ x }) => x)];
    }
  }
}

// ---- the read-back (B-2) ----

type RelayAnswer = { kind: 'eose' } | { kind: 'refused'; why: PcalRefusal } | { kind: 'lagging' } | { kind: 'retry' };
/** How one read ended, for the read-back: EOSE, a refusal for good, a short or late answer (`timeout`, `limit`), or anything to try again (no socket free, a failure). */
function answerOf(stop: CalendarReadStop): RelayAnswer {
  if (stop === 'eose') return { kind: 'eose' };
  if (stop === 'auth-required' || stop === 'blocked' || stop === 'restricted') return { kind: 'refused', why: stop };
  if (stop === 'timeout' || stop === 'limit') return { kind: 'lagging' };
  return { kind: 'retry' };
}

let readBackTokens = 0;
function startReadBack(f: Fathom, item: string, share: CalShare, record: PcalPubRecord | undefined): void {
  const r = registry(f), attached = r.transport;
  if (!attached || !attached.live()) return;
  // Minor 7: one read-back per share at a time. One still in flight (after a pool restart, say) finishes first; the round after it starts the next.
  if (r.reading.has(item)) return;
  const prior = r.readBack.get(item), step = prior?.kind === 'failed' ? prior.step : 0;
  const token = ++readBackTokens, abort = new AbortController();
  r.reading.set(item, { token, abort });
  const current = (): boolean => r.reading.get(item)?.token === token && !abort.signal.aborted && r.readBack.get(item)?.kind === 'running';
  r.readBack.set(item, { kind: 'running' });
  const pub = pcalPub(fromHex(share.sk)), dKey = pcalDKey(fromHex(share.sk)), metaD = pcalMetaD(dKey);
  const relays = share.relays.filter((relay) => !Object.hasOwn(record?.refusing ?? {}, relay));
  if (relays.length === 0) { r.reading.delete(item); r.readBack.set(item, { kind: 'refused' }); return; }
  void (async () => {
    let highestN = 0;
    const seen = new Map<string, number>(), answered: string[] = [], lagging: string[] = [], refused: [string, PcalRefusal][] = [], retry: string[] = [];
    const note = (raw: unknown): void => {
      const e = verifyPcalEvent(raw, pub);
      if (!e) return;
      const tags = readPcalTags(e.event);
      if (!tags) return;
      highestN = Math.max(highestN, tags.n);
      seen.set(tags.d, Math.max(seen.get(tags.d) ?? 0, e.event.created_at));
    };
    const read = (relay: string, filter: Parameters<CalendarTransport['readCalendar']>[0]['filter'], signal: AbortSignal): Promise<CalendarReadResult> =>
      attached.transport.readCalendar({ endpoint: relay, filter }, signal).catch(() => ({ stop: 'failed' as const, events: [] }));
    // The grants must hold this share before the Worker will read for it.
    setGrants(r, [...r.grants.filter((g) => g.share !== item), { share: item, pub, relays }]);
    // M5: every relay is read, and the highest `n` and `created_at` are taken across all of them, not from the first that answers.
    for (const relay of relays) {
      if (abort.signal.aborted) break;
      const metas = await read(relay, { kinds: [PCAL_META_KIND], authors: [pub], limit: 4 }, abort.signal);
      const parsed = metas.events.map((w) => { try { return JSON.parse(w) as unknown; } catch { return null; } });
      parsed.forEach(note);
      let answer = answerOf(metas.stop);
      // The `d`s to read: the newest meta's live list (opened with the key of its `n`, when held) and every `d` this device's record holds.
      const newest = newestPcalMeta(pub, parsed, (m) => m.d === metaD);
      const key = newest ? share.keys[String(newest.n)] : undefined;
      const live = newest && key ? openPcalMeta(newest, fromHex(key))?.live ?? [] : [];
      // m2: what the relays hold live is kept, so a Stop deletes it all.
      for (const d of live) if (!seen.has(d)) seen.set(d, 0);
      const ds = [...new Set([...live, ...Object.keys(record?.entries ?? {})])].slice(0, PCAL_LIVE_MAX);
      if (answer.kind === 'eose' && ds.length > 0) {
        // m7: the entries read must reach EOSE too.
        const entries = await read(relay, { kinds: [PCAL_ENTRY_KIND], authors: [pub], '#d': ds, limit: 512 }, abort.signal);
        for (const w of entries.events) { try { note(JSON.parse(w)); } catch { /* not an event */ } }
        answer = answerOf(entries.stop);
      }
      if (answer.kind === 'eose') answered.push(relay);
      else if (answer.kind === 'refused') refused.push([relay, answer.why]);
      // A relay that still could not be read after the first retries (down, or CLOSED for another reason) is lagging, so it cannot hold up the others.
      else if (answer.kind === 'lagging' || step >= READ_BACK_PATIENCE) lagging.push(relay);
      else retry.push(relay);
    }
    // A read-back that was stopped or replaced meanwhile changes nothing.
    if (!current()) return;
    // M3: a relay that refuses the read is a relay that refuses the share, recorded for good.
    await recordRefusals(f, item, pub, share.n, refused, refused.length ? refused.some(([, why]) => why === 'auth-required') ? 'auth-required' : 'refused' : undefined);
    const next: ReadBackState = refused.length === relays.length ? { kind: 'refused' }
      : retry.length > 0 || answered.length === 0 ? { kind: 'failed', at: attached.nowSec() + READ_BACK_RETRY_SEC[Math.min(step, READ_BACK_RETRY_SEC.length - 1)]!, step: step + 1 }
      : { kind: 'done', highestN, seen, lagging };
    // Minor 1: every relay that does not refuse answered: from now on a relay that lags cannot hide a newer `n` from this device.
    if (next.kind === 'done' && next.lagging.length === 0 && current()) await markChecked(f, item, pub, share.n);
    if (current()) r.readBack.set(item, next);
  })().catch((error: unknown) => {
    if (current()) r.readBack.set(item, { kind: 'failed', at: attached.nowSec() + READ_BACK_RETRY_SEC[0], step: step + 1 });
    attached.onError(error);
  }).finally(() => {
    if (r.reading.get(item)?.token === token) r.reading.delete(item);
    try { r.wake?.(); } catch (error) { attached.onError(error); }
  });
}

// ---- the queue's drain (the publish lane) ----

export interface CalendarPublisher { kick(): void; stop(): void; settled(): Promise<void>; inFlight(): boolean }

/** The publish lane attaches its pool's calendar channel. One event at a time, so the calendar takes one of the four sockets at most. */
export function attachCalendarTransport(f: Fathom, ports: { transport: CalendarTransport; live(): boolean; timers: Timers; nowSec(): number; onError(error: unknown): void }): CalendarPublisher {
  const r = registry(f);
  let stopped = false, running: Promise<void> | null = null, again = false, timer: (() => void) | null = null, flying = 0;
  const attached: AttachedTransport = { ...ports, kick: () => kick() };
  r.transport = attached;
  try { if (r.protect.length) ports.transport.protectCalendarKeys(r.protect); ports.transport.setCalendarGrants(r.grants); } catch (error) { ports.onError(error); }
  const alive = (): boolean => !stopped && ports.live() && r.transport === attached;
  function kick(): void {
    if (!alive()) return;
    if (running) { again = true; return; }
    running = drain().catch(ports.onError).finally(() => { running = null; if (again && alive()) { again = false; kick(); } });
  }
  function arm(seconds: number): void {
    if (timer) return;
    timer = ports.timers.schedule(seconds * 1000, () => { timer = null; kick(); });
  }
  async function drain(): Promise<void> {
    for (;;) {
      if (!alive()) return;
      const now = ports.nowSec();
      const lane = [...r.lanes.values()].find((l) => l.items.length > 0 && l.until <= now && !l.busy && granted(r, l));
      if (!lane) {
        const next = [...r.lanes.values()].filter((l) => l.items.length > 0 && !l.busy).map((l) => l.until - now);
        if (next.length) arm(Math.max(1, Math.min(...next)));
        return;
      }
      const head = lane.items[0]!;
      lane.busy = true; flying++;
      let outcome;
      try {
        const operation = ports.transport.beginCalendarPublication({ endpoint: { id: lane.relay, url: lane.relay, aliases: [lane.relay] }, payload: { kind: 'event', eventId: head.eventId, wire: head.wire } }, new AbortController().signal);
        outcome = await operation.result;
        // The pool's calendar socket takes the next publication to this relay only once this one has settled.
        await operation.settled.catch(() => {});
      } catch { outcome = { kind: 'error' as const, code: 'connection' as const }; }
      finally { lane.busy = false; flying--; }
      const note = outcome.kind === 'refused' ? outcome.note : '';
      const forGood = outcome.kind === 'unavailable' && outcome.reason === 'authorization-unavailable' ? 'auth-required' as const : REFUSALS.find(([prefix]) => note.startsWith(prefix))?.[1];
      if (outcome.kind === 'accepted' || note.startsWith('duplicate:')) {
        if (lane.items[0] === head) lane.items.shift();
        lane.step = 0; lane.until = 0;
        await locked(f, lane.share, async () => { const rec = await readRecord(f, lane.share); if (rec) await writeRecord(f, lane.share, pcalMarkSent(rec, head, lane.relay, ports.nowSec())); });
      } else if (forGood) {
        // B.2, M2: a refusal that will not pass by itself. The relay is owed nothing more for this share, and never sent to again.
        if (r.lanes.get(laneKey(lane.share, lane.relay)) === lane) r.lanes.delete(laneKey(lane.share, lane.relay));
        const record = await readRecord(f, lane.share);
        await recordRefusals(f, lane.share, lane.pub, record?.n ?? 1, [[lane.relay, forGood]], forGood === 'auth-required' ? 'auth-required' : 'refused');
        setGrants(r, r.grants.flatMap((g) => g.share !== lane.share ? [g] : g.relays.filter((x) => x !== lane.relay).length ? [{ ...g, relays: g.relays.filter((x) => x !== lane.relay) }] : []));
      } else if (outcome.kind === 'refused' && refusesEvent(note) && !(await readRecord(f, lane.share))?.stopped) {
        // Minor 2: this relay will never take this version of this event. It is owed to that relay no more, and what is queued behind it goes on (no back-off).
        // Not for Stop: a stopped meta or kind 5 a relay refuses keeps the head and backs off, so Stop never counts as finished while that relay still serves
        // the calendar (a known limit: a far-future `created_at` can stall it there).
        if (lane.items[0] === head) lane.items.shift();
        lane.step = 0; lane.until = 0;
        await locked(f, lane.share, async () => { const rec = await readRecord(f, lane.share); if (rec) await writeRecord(f, lane.share, pcalEventRefused(rec, head, lane.relay)); });
      } else {
        // Anything else may pass (offline, no socket free, a timeout, `rate-limited:`): the head stays, and the relay backs off.
        lane.until = ports.nowSec() + BACKOFF_SEC[Math.min(lane.step, BACKOFF_SEC.length - 1)]!; lane.step++;
        await failure(lane.share, outcome.kind === 'refused' ? 'refused' : 'unreachable');
      }
    }
  }
  async function failure(share: string, code: PcalFailure): Promise<void> {
    await locked(f, share, async () => { const rec = await readRecord(f, share); if (rec && rec.lastError !== code) await writeRecord(f, share, { ...rec, lastError: code }); });
  }
  return {
    kick,
    stop() {
      stopped = true; if (timer) { timer(); timer = null; } if (r.transport === attached) r.transport = null;
      for (const [k, v] of r.readBack) if (v.kind === 'running') r.readBack.set(k, { kind: 'pending' });
      // Minor 7: a read-back in flight is cancelled; it still holds its share's slot until it has settled, so no second one overlaps it.
      for (const reading of r.reading.values()) reading.abort.abort();
    },
    async settled() { while (running) await running; },
    inFlight: () => flying > 0,
  };
}

/** Wakes the scheduler when a read-back finishes. */
export function onCalendarReadBack(f: Fathom, wake: (() => void) | null): void { registry(f).wake = wake; }

// ---- what the Share screen reads ----

export interface PublisherView {
  readBack: ReadBackState['kind'];
  /** B-2: a read-back found a newer code than this device holds. */
  behind: boolean;
  /** B.2: every share relay refuses for good. */
  allRefuse: boolean;
  /** Events waiting to go, across the share's relays. */
  queued: number;
  /** M5: share relays that did not answer the last read-back in time (it is checked again at the next open). */
  lagging: string[];
  /** m3: events the last round left out (over the caps). */
  skipped: number;
}
export function publisherView(f: Fathom, item: string, share: CalShare): PublisherView {
  const r = registry(f), back = r.readBack.get(item) ?? { kind: 'pending' as const };
  const refusing = r.refusing.get(item);
  return {
    readBack: back.kind, behind: back.kind === 'done' && (back.highestN > share.n || r.held.has(item)),
    allRefuse: back.kind === 'refused' || share.relays.length > 0 && share.relays.every((relay) => refusing?.has(relay)),
    queued: [...r.lanes.values()].filter((l) => l.share === item).reduce((n, l) => n + l.items.length, 0),
    lagging: back.kind === 'done' ? [...back.lagging] : [],
    skipped: r.skipped.get(item) ?? 0,
  };
}
/** After this device takes over, or a new link, the read-back runs again before anything is published (B-2). */
export function resetReadBack(f: Fathom, item: string): void { const r = registry(f); r.readBack.delete(item); r.held.delete(item); r.reading.get(item)?.abort.abort(); }

/** Minor 1: this device's record says whether its read-back has had every relay answer (`checked`). A share this device makes is checked from the start; a
 * takeover is not, until its read-back has. */
export async function markChecked(f: Fathom, item: string, pub: string, n: number, checked = true): Promise<void> {
  await locked(f, item, async () => {
    const rec = await readRecord(f, item);
    if ((rec?.checked === true) === checked && (rec || !checked)) return;
    const base = rec && rec.pub === pub ? rec : emptyPcalRecord(pub, n);
    const { checked: _was, ...rest } = base;
    await writeRecord(f, item, checked ? { ...rest, checked: true } : rest);
  });
}

/**
 * A new code (the final review's Minor 4): the share's relays that refused it for good, as this device's record holds them, are tried once again (a family may
 * have fixed its relay), and the read-back runs again first. A relay that still refuses is recorded again by the next round.
 */
export async function clearRefusals(f: Fathom, item: string): Promise<void> {
  const r = registry(f);
  r.refusing.delete(item); r.readBack.delete(item);
  await locked(f, item, async () => {
    const rec = await readRecord(f, item);
    if (!rec || Object.keys(rec.refusing).length === 0 && rec.lastError === undefined) return;
    const { lastError: _gone, ...rest } = rec;
    await writeRecord(f, item, { ...rest, refusing: {} });
  });
}
