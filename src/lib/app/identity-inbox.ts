import { ownRoots, rootNotes, versionsOf } from '../core/keys/root-notes';
import { itemKey, parseWire, verifySignedEvent, type Clock, type Fathom, type Snapshot } from '../core';
import { listedDevice, removedHere, signerOnlyDevices } from '../core/bindings/signer-only';
import { holdsRootOf } from '../core/keys/device-root';
import { currentRootOf } from './tier-rotation';
import type { Held } from '../core/ports';
import type { IdentityWrapToken } from '../core/session';
import { IDENTITY_WRAP_MAX_IDS, type IdentityWrapFilter } from '../core/sync/finite-receive-types';
import { createNegentropyClient, type InventoryPoint } from '../core/sync/negentropy/client';
import type { OutboxConfiguration } from '../core/sync/outbox';
import { EVENT_PUBLISH_MAX_BYTES } from '../core/sync/publish-limit';
import type { FactComparisonExchangeReply } from './fact-comparison';
import type { FiniteFactReceiveSummary, IdentityReadTransport } from './finite-receive';
import type { RuntimeAction } from './lazy-runtime-action';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import type { Timers } from './runtime-ports';
import { routeIdentityWrap, WRAP_OVERLAP_SEC, wrapBasis, type IdentityWrapHooks, type WrapDependency } from './wrap-router';

/** Spec 05 §6 identity inbox, paged reads (relays without NIP-77): at most this many wraps a page, and this many pages a relay a pass (newest first, then back with
 * `until`); a sweep that runs out of pages saves where it stopped and the next pass continues from there. */
export const INBOX_PAGE = 128;
export const INBOX_PAGES = 4;
/** Each wrap costs the signer two or three decrypts: at most this many are opened a pass; the rest wait for the next (oldest first). */
export const INBOX_OPEN_PER_PASS = 16;
/** Of those, this many go to the wraps first seen most recently and never opened, so older wraps (however back-dated) cannot starve a new one. */
export const INBOX_NEWEST_PER_PASS = 4;
/** And at most this many to parked wraps given one more try because what they wait on changed: a backstop on the signer openings parked wraps can cost. */
export const INBOX_UNPARKED_PER_PASS = 4;
/** A person's press to have the messages waiting for their identity opened though nothing is missing here: those first seen by `at`, `left` of them still to ask the signer about. */
export interface InboxPress { readonly at: number; left: number }
/** A wrap that opened but cannot be acted on yet, or that the signer refused or did not answer, is tried again after a back-off (`INBOX_BACKOFF_SEC`), at most this
 * many times; then it is parked under what it waits on (`WrapDependency`), and tried again once only when that changes. */
export const INBOX_MAX_TRIES = 8;
/** The wait before the next try of a wrap after its 1st, 2nd, 3rd, 4th and later failed tries: 5 min, 15 min, 1 h, 6 h, then 24 h. */
export const INBOX_BACKOFF_SEC = [300, 900, 3_600, 21_600, 86_400] as const;
/** Spec 15 §3: background work never waits on the signer for long. A signer that has not answered an opening (or a hello's record version) in this time ends
 * the pass, counted against that wrap (03 §3: the request is left to settle on the signer lane). */
export const INBOX_SIGNER_WAIT_MS = 60_000;
/** A wrap parked because the signer refused or did not answer is tried again only after this long (7 days), whatever else changes: a record change cannot make the
 * signer answer, so it would only give a sender of large wraps one more 60 s stall per change. */
export const INBOX_SIGNER_PARK_SEC = 7 * 86_400;
/** The wires of wraps last waiting on the signer that a session keeps in memory (`IdentityInboxPorts.kept`), so a press's pass can ask about them before any relay
 * read: at most this many, the least recently tried dropped first, and none bigger than `INBOX_KEPT_WIRE_MAX` (hellos and root locks are a few KB; a record
 * envelope that big is read from the relays as before). At most 2 MiB in all. */
export const INBOX_KEPT_WIRES = 32;
export const INBOX_KEPT_WIRE_MAX = 65_536;
/** The largest legitimate identity-addressed wrap: a family record envelope (06 §5, bounded by the record producer at `RECORD_OUTER_MAX_BYTES`, the one publish limit);
 * root locks and hellos are far smaller. A bigger wrap is junk, set aside without asking the signer. */
export const INBOX_WRAP_MAX_BYTES = EVENT_PUBLISH_MAX_BYTES;
/** The Negentropy client's ceiling on the comparison's local side: the settled wraps, those waiting out a back-off or parked, then as much junk as fits. */
export const INBOX_NEG_MAX_ITEMS = 16_384;
/** Wraps settled (opened, or judged, through the signer) kept as the comparison's local side: room is left for the tries kept, so the comparison never outgrows the
 * client. Past this the oldest (by `created_at`; normally long past the 2-day back-dating and any re-root hold) are pruned, each leaving a tombstone. Remote input
 * never switches the comparison off. */
export const INBOX_SETTLED_MAX = 12_288;
/** Junk (not exactly a signed 1059 to this person with one `p` tag, or bigger than any identity wrap Fathom sends), never shown to the signer: kept apart from the
 * settled wraps, at most this many, the first set aside dropped first. A dropped one may be fetched and set aside again, never opened. */
export const INBOX_JUNK_KEPT = 4_096;
/** Spec 05 §6 "only when missing" (owner, 31 October): a root the record names that this person holds and this device lacks must have been missing this long
 * (since the pass that first saw it missing) before the inbox opens anything for it, so a device delivery already on its way (no signer) wins the race. Not when
 * no other device of this person could send one (`deliveryPossible`, M4 task 11c part 3): device deliveries come only from the person's own devices (04 §4, §6). */
export const INBOX_ROOT_GRACE_SEC = 240;

/** For an earlier root (`earlier` below) at most this many messages are opened a day, as many as one pass opens: so My Signet is asked once a day for it and not at every pass, also where nobody can bring that
 * root any more, and the messages of one change of roots, one for each child's vault, still fit in many times over. */
export const INBOX_EARLIER_PER_DAY = INBOX_OPEN_PER_PASS;

/** Never-opened tries evicted past the 4,096 kept (a flood of valid wraps to the identity) are kept as id records (`shelf`: id, `created_at`, first-seen time), at
 * most this many, the first seen dropped first. Kept, an evicted wrap is neither fetched nor received again while it stays quiet, and keeps its first-seen time for
 * the missing-root order; when a pass may open it, it is fetched by id from any relay, paged or not. Sixteen times the tries kept: filling it takes
 * some 70,000 valid signed wraps to one identity, and full it adds about 6 MB to the sealed progress, only then (empty otherwise). Past it, the oldest go: an
 * accepted residual (such a flood can still push a lock out, to come back only when a relay serves it again). */
export const INBOX_SHELF_KEPT = 65_536;

/** Pruned settled wraps, as the first 16 hex digits of the id (64 bits; a collision only skips a wrap no one can aim at), at most this many, the first pruned dropped
 * first: a pruned wrap a relay still holds is not fetched or opened again. Not every wrap is idempotent on a second opening (a root lock whose root a later re-root
 * replaced, or whose vault or holder is gone, is a counted retry, and parks). */
export const INBOX_GONE_KEPT = 16_384;
/** A relay whose comparison ended other than in agreement (no NIP-77, a refusal, a bound) is read by paging for this long before a comparison is tried again. */
export const INBOX_NEG_RETRY_SEC = 86_400;

/** Per relay: the paged read's lower bound (`since`, less the wrap overlap at read time), the resume point of a sweep that ran out of pages (`until`) and the newest
 * wrap that sweep saw (`top`), and when a comparison last failed for want of NIP-77 (`paged`). */
export interface InboxRelayProgress { since: number; until?: number; top?: number; paged?: number }
/** One unsettled wrap: `[id, created_at, tries, next try (s), what it waits on (a dependency key), the hash of that dependency's state it was parked under or '',
 * first seen (s)]`, and for a wrap backing off (not parked) the hash of that dependency's state when it was backed off (`watch`, an eighth element, absent when
 * none): a change of that state releases it for the next pass (M4 task 11c part 3). Never-opened wraps found are kept too (tries 0), for their first-seen time. */
export type InboxTry = [string, number, number, number, string, string, number] | [string, number, number, number, string, string, number, string];
/** Saved progress (spec 05 §6 "saves its progress"), sealed in the profile's KeyStore: per relay the read state; the wraps settled, as `[created_at, id]` (the
 * comparison's local side, at most `INBOX_SETTLED_MAX`); each unsettled wrap's tries (at most 4,096; an evicted parked one leaves a tombstone, an evicted quiet one none); the junk
 * set aside, as `[created_at, id]` (at most `INBOX_JUNK_KEPT`); the tombstones of pruned or evicted wraps (at most `INBOX_GONE_KEPT`); and since when a root has
 * been missing (`need`, absent while none is). Bounded in all. */
export interface InboxProgress {
  v: 4; relays: Record<string, InboxRelayProgress>; settled: [number, string][]; tries: InboxTry[]; junk: [number, string][]; gone: string[]; need?: number;
  /** Never-opened tries evicted past the tries kept, as `[id, created_at, first seen]` (at most `INBOX_SHELF_KEPT`; absent when none). */
  shelf?: [string, number, number][];
  /** Since when the day runs for which messages opened for an earlier root are counted, and how many were (`INBOX_EARLIER_PER_DAY`). */
  earlier?: [number, number];
}
const HEX64 = /^[0-9a-f]{64}$/, HEX16 = /^[0-9a-f]{16}$/;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const MAX_RELAYS = 16, MAX_TRIES_KEPT = 4096, MAX_BASIS = 256;
const tombstone = (id: string): string => id.slice(0, 16);
/** A dependency as kept in the saved progress: `c` the accepted record, `t` time alone (a signer refusal or timeout; the wrap's `parked` holds the second it was
 * parked), `v:<vault>`, `s:<device>:<vault>`, `r:<vault>:<root fp>`, `l:<device>` (the record listing it), `m:<member>` (the identity removals of the member's listed devices); and `q` for a quiet
 * wrap (never opened: found while this device lacked nothing). */
const DEP = /^(c|t|q|b:[0-9a-f]{64}|l:[0-9a-f]{64}|m:[0-9a-f]{64}|e:[0-9a-f]{64}:[0-9a-f]{32}|v:[0-9a-f]{1,64}|s:[0-9a-f]{64}:[0-9a-f]{1,64}|r:[0-9a-f]{1,64}:[0-9a-f]{64})$/;
function depKey(dep: WrapDependency | 'signer'): string {
  if (dep !== 'signer' && dep.on === 'entry') return `e:${dep.child}:${dep.entry}`;
  if (dep !== 'signer' && dep.on === 'binding') return `b:${dep.device}`;
  if (dep !== 'signer' && dep.on === 'listed') return `l:${dep.device}`;
  if (dep !== 'signer' && dep.on === 'removals') return `m:${dep.member}`;
  return dep === 'signer' ? 't' : dep.on === 'sender' ? `s:${dep.device}:${dep.vaultId}` : dep.on === 'root' ? `r:${dep.vaultId}:${dep.rootFp}` : dep.on === 'vault' ? `v:${dep.vaultId}` : 'c';
}
const isEntry = (entry: unknown): entry is [number, string] => Array.isArray(entry) && entry.length === 2 && count(entry[0]) && typeof entry[1] === 'string' && HEX64.test(entry[1]);
export function readInboxProgress(value: unknown): InboxProgress {
  const empty: InboxProgress = { v: 4, relays: {}, settled: [], tries: [], junk: [], gone: [] };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return empty;
  const raw = value as Record<string, unknown>;
  const isPair = (entry: unknown): entry is [string, number] => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && HEX64.test(entry[0]) && count(entry[1]);
  // Task 5b's first format: a read point per relay, the settled ids, and tries without a back-off.
  if (raw['v'] === 1) {
    if (raw['since'] === null || typeof raw['since'] !== 'object' || Array.isArray(raw['since']) || !Array.isArray(raw['done']) || !Array.isArray(raw['tries'])) return empty;
    const relays = Object.fromEntries(Object.entries(raw['since'] as Record<string, unknown>).filter((entry): entry is [string, number] => count(entry[1])).slice(0, MAX_RELAYS)
      .map(([relay, since]) => [relay, { since }]));
    return { v: 4, relays, settled: raw['done'].filter(isPair).map(([id, at]) => [at, id]),
      tries: raw['tries'].filter(isPair).slice(-MAX_TRIES_KEPT).map(([id, n]): InboxTry => [id, 0, n, 0, 'c', '', 0]), junk: [], gone: [] };
  }
  // Formats 2 (before junk was kept apart) and 3 (before parking was keyed to what a wrap waits on) read as format 4: no junk or tombstones from format 2, whose
  // settled wraps are pruned like the rest; their tries wait on the accepted record, and a wrap they parked is given its one more try (under the per-pass cap).
  if (raw['v'] !== 2 && raw['v'] !== 3 && raw['v'] !== 4 || raw['relays'] === null || typeof raw['relays'] !== 'object' || Array.isArray(raw['relays']) || !Array.isArray(raw['settled']) || !Array.isArray(raw['tries'])) return empty;
  const relays: Record<string, InboxRelayProgress> = {};
  for (const [relay, state] of Object.entries(raw['relays'] as Record<string, unknown>).slice(0, MAX_RELAYS)) {
    if (state === null || typeof state !== 'object' || Array.isArray(state)) continue;
    const { since, until, top, paged } = state as Record<string, unknown>;
    if (!count(since)) continue;
    relays[relay] = { since, ...(count(until) ? { until } : {}), ...(count(top) ? { top } : {}), ...(count(paged) ? { paged } : {}) };
  }
  const settled = raw['settled'].filter(isEntry);
  const tries: InboxTry[] = [];
  for (const entry of raw['tries'] as unknown[]) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !HEX64.test(entry[0]) || !count(entry[1]) || !count(entry[2]) || !count(entry[3])) continue;
    if (raw['v'] === 4) {
      // A quiet wrap was never opened: no tries, never parked.
      if ((entry.length === 7 || entry.length === 8 && typeof entry[7] === 'string' && entry[7].length > 0 && entry[7].length <= MAX_BASIS)
        && typeof entry[4] === 'string' && DEP.test(entry[4]) && typeof entry[5] === 'string' && entry[5].length <= MAX_BASIS && count(entry[6])
        && (entry[4] !== 'q' || entry[2] === 0 && entry[5] === '' && entry.length === 7)) tries.push(entry as InboxTry);
    } else if (entry.length === 5 && typeof entry[4] === 'string') tries.push([entry[0], entry[1], entry[2], entry[3], 'c', entry[4] ? 'unknown' : '', 0]);
  }
  tries.splice(0, Math.max(0, tries.length - MAX_TRIES_KEPT));
  const junk = Array.isArray(raw['junk']) ? raw['junk'].filter(isEntry).slice(-INBOX_JUNK_KEPT) : [];
  const gone = Array.isArray(raw['gone']) ? raw['gone'].filter((entry): entry is string => typeof entry === 'string' && HEX16.test(entry)).slice(-INBOX_GONE_KEPT) : [];
  const shelf = raw['v'] === 4 && Array.isArray(raw['shelf']) ? raw['shelf'].filter((entry): entry is [string, number, number] => Array.isArray(entry) && entry.length === 3
    && typeof entry[0] === 'string' && HEX64.test(entry[0]) && count(entry[1]) && count(entry[2])).slice(-INBOX_SHELF_KEPT) : [];
  return { v: 4, relays, settled, tries, junk, gone, ...(raw['v'] === 4 && count(raw['need']) ? { need: raw['need'] } : {}), ...(shelf.length ? { shelf } : {}),
    ...(raw['v'] === 4 && Array.isArray(raw['earlier']) && raw['earlier'].length === 2 && raw['earlier'].every(count) ? { earlier: raw['earlier'] as [number, number] } : {}) };
}

/** Leaves a tombstone for each id in `gone` (bounded, the first buried dropped first). */
function bury(gone: Set<string>, ids: Iterable<string>): void {
  for (const id of ids) { const stone = tombstone(id); gone.delete(stone); gone.add(stone); }
  for (const stone of gone) { if (gone.size <= INBOX_GONE_KEPT) break; gone.delete(stone); }
}
/** Prunes the settled wraps to `INBOX_SETTLED_MAX`, oldest first (by `created_at`, then id), each leaving a tombstone in `gone` (bounded, first pruned dropped first). */
export function pruneSettled(done: Map<string, number>, gone: Set<string>): void {
  if (done.size <= INBOX_SETTLED_MAX) return;
  const oldest = [...done].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : a > b ? 1 : 0)).slice(0, done.size - INBOX_SETTLED_MAX);
  for (const [id] of oldest) done.delete(id);
  bury(gone, oldest.map(([id]) => id));
}

export type IdentityInboxResult =
  | { kind: 'finished'; opened: number; remaining: number; stopped: 'signer' | null }
  | { kind: 'refused'; reason: 'closed' | 'cancelled' | 'permission-required' | 'storage-error' | 'no-family' | 'stale-scope' };

/** Tries at consecutive passes (some 30 seconds apart) while a restore waits: one missed answer must not hold it for the first back-off's five minutes. */
export const INBOX_SOON_TRIES = 3;
/** The router's hooks while a restore is finishing (spec 02 §2, 05 §6): nothing is sent or saved then, so a set-up hello (a member's new device) is kept, not settled unread, and judged
 * again once the accepted record changes, as it does when the managing guardian's new device is listed. A root hello waits the same way with no hook. */
export const RECEIVE_ONLY_HOOKS: IdentityWrapHooks = { setup: async () => ({ on: { on: 'record' } }) };
/** What a pass that ended looked at, for a restore (spec 02 §2). `unread`: the relays that did not answer to the end (refused, dropped, or a fetch by id unanswered). `reading`: those with
 * pages left for the next pass. `held`: a wrap was found that the signer has not answered for, now or on an earlier pass, or the pass stopped before the ones it had to open were. */
/** `quiet`: how many wraps wait here that nothing missing asks for, and only a press opens (`InboxPress`). */
export interface InboxLook { unread: string[]; reading: string[]; held: boolean; quiet: number; /** The messages were read: the pass got to its end, a relay answered it, none has pages left, and nothing that was due is left for the next pass. Not a press's pass, which reads no relay. */ read: boolean }
export interface IdentityInboxPorts {
  /** While a restore is finishing (spec 02 §2): a wrap the signer didn't answer for is asked about again on the next passes, `INBOX_SOON_TRIES` tries in all, before its back-off starts. */
  soon?: boolean;
  /** Told as a pass ends `finished`. */
  looked?(look: InboxLook): void;
  /** The Core while this operation may act, else null. */
  current(): Fathom | null;
  clock: Clock;
  timers: Timers;
  acquireNetwork(): Promise<Held>;
  load(attachment: OutboxTransportAttachment): Promise<OutboxTransport & Partial<IdentityReadTransport>>;
  /** The saved progress (a sealed KeyStore value); without it every pass compares (or reads back the 3-day wrap overlap) from scratch. */
  progress?: { read(): Promise<unknown>; write(value: InboxProgress): Promise<void> };
  /** The panel's "Opening {opened} of {total}"; null when the pass is not opening anything. */
  report(state: { opened: number; total: number } | null): void;
  hooks: IdentityWrapHooks;
  /** This device's key: what the inbox may open depends on what this device lacks (`inboxGate`). Without it every wrap is opened. */
  device?: string;
  /** The session's signer: whether one is connected (with none, the signer lane refuses without asking anyone), when the person last paired it, and when they
   * last pressed to ask it ("Open My Signet", `session.retry`, 01 §2), in seconds, null when not in this session. Without it a signer is taken to be connected. */
  signer?: { connected(): boolean; pairedAt(): number | null; pressedAt?(): number | null; waitingFor?(): InboxPress | null };
  /** Wires of wraps the signer gave no answer for, kept by the session (`INBOX_KEPT_WIRES`), for a press's pass. */
  kept?: Map<string, string>;
  /** A pass a person's press started (01 §2): it opens only the freed wraps waiting on the signer whose wires are `kept`, before and instead of any relay read, so
   * a slow relay cannot push the press's ask past the tap's 30 seconds. With none it ends at once; the catch-up's ordinary pass follows it. */
  quick?: boolean;
  onError(error: unknown): void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
const utf8Bytes = (text: string): number => new TextEncoder().encode(text).byteLength;
const shortHash = (text: string): string => {
  let a = 0x811c9dc5, b = 0x01000193;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193) >>> 0; b = Math.imul(b ^ c, 0x5bd1e995) >>> 0; }
  return a.toString(36) + '.' + b.toString(36) + '.' + text.length.toString(36);
};
/** The state of what a parked wrap waits on (spec 05 §6), kept short in the saved progress: the wrap is tried again, once, only when this changes. Nothing a stranger
 * can do changes it: an unknown sender's key stays unbound, and a session open or a root installed for another vault leaves it as it was.
 *  - `s:` the sending device's binding (person, binding fact, cut), whether it is contested, and whether its person holds roots of the vault; of a removed one also which of the vault's roots it made itself (04 §6), where there
 *    are any; on a device that isn't bound yet also the vault's `root_fp`;
 *  - `r:` the vault's record entry (`root_fp`, `root_n`), its folded `vault.config`, whether any accepted version of it names that root (one can be replaced before it comes, 04 §6), and whether this device holds it;
 *  - `v:` whether the record lists the vault, and whether this person holds its roots;
 *  - `c` the accepted record and the vault configs (a record envelope's predecessor; a refused record version; a wrap a relay withheld);
 *  - `l:` whether the record lists the device (a root hello after the person's no to the device, 04 §6);
 *  - `m:` which of the devices the record lists for the member have an identity removal here, whether this device follows a key a hello of that member named, and whose facts in
 *    the member's `family` tier it can't open (spec 02 §2);
 *  - `t` (not computed here) time alone: a wrap the signer refused or did not answer is tried again 7 days after it was parked, never for a change of state. */
async function dependencyState(core: Fathom, snapshot: Snapshot, key: string, device: string | undefined): Promise<string> {
  const record = snapshot.ledger.record, parts = key.split(':');
  const entryOf = (vaultId: string | undefined) => record.vaults.find(vault => vault.vaultId === vaultId);
  let state: unknown;
  if (parts[0] === 'e') {
    state = snapshot.model.items.get(itemKey(parts[1]!, parts[2]!, 'entry'))?.result.state?.factIds ?? null;
  } else if (parts[0] === 'b') {
    const binding = snapshot.ledger.devices.get(parts[1]!);
    state = [binding?.bindingFactId, binding?.cut, snapshot.ledger.conflicts.has(parts[1]!)];
  } else if (parts[0] === 'l') {
    state = Object.keys(record.devices).some(person => listedDevice(record, person, parts[1]!));
  } else if (parts[0] === 's') {
    const entry = entryOf(parts[2]), binding = snapshot.ledger.devices.get(parts[1]!);
    state = [binding ? [binding.person, binding.bindingFactId, binding.cut] : null, snapshot.ledger.conflicts.has(parts[1]!), removedHere(snapshot.ledger, parts[1]!), binding && entry ? holdsRootOf(record, entry, binding.person) : null,
      // Not bound yet, so a restore may be finishing here: then the record's own root of a child's vault is taken whoever sent it (04 §4), and the lock can have come before the record.
      ...(entry && device !== undefined && !snapshot.ledger.devices.has(device) ? [entry.rootFp] : [])];
    const own = entry && removedHere(snapshot.ledger, parts[1]!) ? ownRoots(snapshot, entry, parts[1]!) : [];
    if (own.length > 0) state = [state, own.sort()];
  } else if (parts[0] === 'r') {
    const entry = entryOf(parts[1]);
    const config = entry ? snapshot.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state?.factIds ?? null : null;
    state = [entry ? [entry.rootFp, entry.rootN] : null, config, entry ? rootNotes(snapshot, entry).first.has(parts[2]!) : false, await core.holdsRoot(parts[1]!, parts[2]!)];
  } else if (parts[0] === 'm') {
    // Spec 02 §2: whether the member may self-bind turns on the identity removals of the devices the record lists for them, which arrive as facts (no new
    // record version), so the record's basis below would not move when one does. They come once this device follows the key the hello names, which it does in memory
    // only: after a reopening it doesn't, so the hello is read once more. Whether, not which: two waiting hellos of one member must not wake each other in turn.
    state = [(record.devices[parts[1]!] ?? []).map(device => [device, snapshot.ledger.identityCuts(device, parts[1]!).length > 0]), core.followedKeys().some(key => key.member === parts[1]),
      // Facts in the member's `family` tier that this device can't open hold the fetching back (02 §2): once they open, the hello is read again.
      [...snapshot.ledger.unopened(record.vaults.find(vault => vault.pubkey === parts[1])?.tiers.family ?? '')].sort()];
  } else if (parts[0] === 'v') {
    const entry = entryOf(parts[1]);
    state = [!!entry, entry ? holdsRootOf(record, entry, core.person) : null];
  } else state = wrapBasis(snapshot, '');
  return shortHash(key + JSON.stringify(state));
}
/**
 * Spec 05 §6 "only when missing" (owner, 31 October): what a pass may open through the signer. A wrap to an identity is opaque until opened, so the inbox decides
 * from what this device lacks, never from the wrap:
 *  - `all`: the managing guardian (or the guardian a hand-over names): hellos (06 §5 (b)–(d)) are theirs alone to act on, and only opening tells one from a record
 *    copy, so every wrap is opened, as before;
 *  - `unlisted`: the record's directory does not list this device for its person (a fresh, restored or re-keyed device): record versions do not reach it as device
 *    copies, so every wrap is opened, oldest first;
 *  - `roots`: the record names a root this person holds (04 §4), or the accepted `vault.config` names its successor before the record does (04 §6 step 4: a re-root's
 *    locks go out before anything names the root), that this device, holding roots, lacks: its device delivery has not come, so wraps are opened, those first seen
 *    by the time the root was first missing first (newest first seen first), then later ones (oldest first seen first), only until it holds them all;
 *  - `earlier`: it lacks none of those, but something held here lies under an earlier root that isn't here, one that a version of the record or of the configuration names (04 §6): opened in the same order, and at
 *    most `INBOX_EARLIER_PER_DAY` a day;
 *  - `none`: nothing is missing: wraps are read and kept (quiet), and none is opened unless the person presses for them (`InboxPress`). Record versions reach this
 *    device as device copies and as the `family` fact.
 * Without this device's key (no port) every wrap is opened, as before.
 */
export type InboxGate = 'all' | 'unlisted' | 'roots' | 'earlier' | 'none';
export async function inboxGate(core: Fathom, snapshot: Snapshot, device: string | undefined): Promise<InboxGate> {
  const record = snapshot.ledger.record, person = core.person;
  if (device === undefined || record.managing === person || record.handoverTo === person) return 'all';
  if (!(record.devices[person] ?? []).includes(device)) return 'unlisted';
  // A listed guardian with active child AI may also have addressed concern notes.
  if (record.guardians.some(g=>g.pubkey===person) && [...snapshot.model.items.values()].some(item=>
    item.type==='child.policy' && record.children.some(c=>c.pubkey===item.vaultOwner) &&
    item.result.state && !item.result.state.tombstoned && item.result.state.fields.ai_enabled===true &&
    (item.result.state.fields.model_log_turn || item.result.state.fields.model_entry_wrap))) return 'all';
  return await rootsMissing(core, snapshot, device) ? 'roots' : await earlierRootMissing(core, snapshot, device) ? 'earlier' : 'none';
}
/** Whether the record names a root this person holds (a vault of their own, or a child's they guard), or the accepted `vault.config` names its successor
 * (`currentRootOf`, 06 §6), that this device lacks; a signer-only device holds none. */
export async function rootsMissing(core: Fathom, snapshot: Snapshot, device: string): Promise<boolean> {
  const record = snapshot.ledger.record;
  if (signerOnlyDevices(snapshot.ledger).has(device)) return false;
  for (const entry of record.vaults) {
    if (!holdsRootOf(record, entry, core.person)) continue;
    for (const rootFp of new Set([entry.rootFp, currentRootOf(snapshot, entry)])) if (!(await core.holdsRoot(entry.vaultId, rootFp))) return true;
  }
  return false;
}
/** Whether something held here has no key and lies under an earlier root of a vault whose roots this person holds: one that a version of the record or an accepted one of the configuration names, and that isn't here. */
export async function earlierRootMissing(core: Fathom, snapshot: Snapshot, device: string): Promise<boolean> {
  const record = snapshot.ledger.record;
  if (signerOnlyDevices(snapshot.ledger).has(device)) return false;
  for (const entry of record.vaults) {
    if (!holdsRootOf(record, entry, core.person)) continue;
    const under = new Set(Object.values(entry.tiers).flatMap(tier => [...snapshot.ledger.unopenedEpochs(tier)].map(epoch => epoch.slice(epoch.indexOf('-') + 1))));
    if (under.size === 0) continue;
    const named = new Set([...snapshot.records.flatMap(version => version.vaults.filter(vault => vault.vaultId === entry.vaultId && vault.pubkey === entry.pubkey).map(vault => vault.rootFp)), ...versionsOf(snapshot, entry).flatMap(version => Object.keys(version.roots))]);
    for (const rootFp of named) if (HEX64.test(rootFp) && under.has(rootFp.slice(0, 8)) && !(await core.holdsRoot(entry.vaultId, rootFp))) return true;
  }
  return false;
}
/** Whether a device delivery of a missing root could be on its way to `device` (the grace above): another device of this person is bound, live, uncontested and
 * not signer-only (a signer-only device holds no roots, 02 §3). Device root deliveries come only from the person's own devices (04 §4, §6); with none, the grace
 * would only delay the root (a guardian's first device after joining a family with children waits for the child roots locked to their identity). */
function deliveryPossible(snapshot: Snapshot, person: string, device: string | undefined): boolean {
  const signerOnly = signerOnlyDevices(snapshot.ledger);
  for (const bound of snapshot.ledger.devices.values()) {
    if (bound.person === person && bound.device !== device && !removedHere(snapshot.ledger, bound.device) && !signerOnly.has(bound.device) && !snapshot.ledger.conflicts.has(bound.device)) return true;
  }
  return false;
}
interface Found { wire: string; at: number; relays: Set<string> }
/** `watch`: for a wrap backing off, the state of what it waits on when it was backed off ('' for none, or a signer refusal, which only time releases). */
interface Tries { at: number; n: number; next: number; dep: string; parked: string; first: number; watch: string }

/**
 * One pass of the identity inbox on the ingress lane (spec 05 §6): gift wraps addressed to this person's identity are found on each configured relay, one relay at
 * a time, on the unauthenticated identity connection (never device-AUTH: a relay must not link the identity to this device; a relay that demands AUTH is not read
 * and is tried again on the next pass). Where the relay offers NIP-77 this is a windowless Negentropy comparison (`kinds:[1059]`, `#p:[identity]`, no `since`)
 * against the wraps this device has settled, then a fetch by id of what is missing, so a wrap published days after its back-dated `created_at` is still found;
 * elsewhere a paged read from the saved point, less the 3-day wrap overlap. Wraps are kept through the ordinary receive pipeline and opened through the person's
 * signer oldest first, at most `INBOX_OPEN_PER_PASS` a pass, reporting "Opening n of m" to the panel. What each one carries goes to the 1059 router
 * (`routeIdentityWrap`). A wrap that cannot be acted on yet, or that the signer refused or did not answer, is counted and backed off (5 min to 24 h), moving behind
 * the others; a signer refusal or timeout also ends the pass (the signer is not asked again at once). After 8 tries a wrap is parked under what it waits on (a
 * sender's binding, a vault's root, the vault, or the accepted record) and tried again only when that changes (a signer refusal or timeout: only 7 days after it
 * was parked, whatever changes, or once after the person pairs the signer again or presses to ask it), so junk can slow the inbox but never block it for good. Progress is saved after every wrap. Only a guardian's profile reads its identity's
 * wraps (every adult in the record is a guardian, 01 §3; a child's signer cannot decrypt, 06 §5).
 */
export function createIdentityInbox(ports: IdentityInboxPorts): RuntimeAction<IdentityInboxResult> {
  const answer = deferred<IdentityInboxResult>(), settled = deferred<void>(), stopping = new AbortController();
  let started = false, closed = false, answered = false;
  const respond = (value: IdentityInboxResult): void => { if (!answered) { answered = true; answer.resolve(value); } };
  const report = (error: unknown): void => { try { ports.onError(error); } catch { /* A report grants nothing. */ } };
  const panel = (state: { opened: number; total: number } | null): void => { try { ports.report(state); } catch (error) { report(error); } };
  const live = (): Fathom | null => closed || stopping.signal.aborted ? null : ports.current();
  /** Whether a signer is connected to be asked (`ports.signer`; without it, taken to be). */
  const connected = (): boolean => { try { return ports.signer?.connected() !== false; } catch (error) { report(error); return false; } };
  /** Keeps a wrap's wire for a press's pass (`ports.kept`), the most recently tried last. */
  const keep = (id: string, wire: string): void => {
    const kept = ports.kept;
    if (!kept) return;
    kept.delete(id);
    if (wire.length > INBOX_KEPT_WIRE_MAX) return;
    kept.set(id, wire);
    for (const [first] of kept) { if (kept.size <= INBOX_KEPT_WIRES) break; kept.delete(first); }
  };

  async function pass(): Promise<IdentityInboxResult> {
    let core = live();
    if (!core) return { kind: 'refused', reason: 'closed' };
    const snapshot = core.snapshot();
    if (!snapshot) return { kind: 'refused', reason: 'no-family' };
    const person = core.person, record = snapshot.ledger.record;
    if (record.storage.mode !== 2 || !core.writable || !record.guardians.some(guardian => guardian.pubkey === person)) return { kind: 'finished', opened: 0, remaining: 0, stopped: null };
    const outbox = await core.outbox().read();
    const configuration: OutboxConfiguration = outbox.configuration;
    if (configuration.mode !== 2 || !configuration.relays.length || configuration.invalid.some(issue => issue.role === 'relay')) return { kind: 'finished', opened: 0, remaining: 0, stopped: null };
    const progress = readInboxProgress(ports.progress ? await ports.progress.read() : null);
    if (!live()) return { kind: 'refused', reason: 'cancelled' };
    const now = ports.clock.nowSeconds();
    // Spec 05 §6 "only when missing": a missing root opens wraps only once it has stayed missing for the grace (a device delivery may be on its way).
    const gate = await inboxGate(core, snapshot, ports.device);
    if (!live()) return { kind: 'refused', reason: 'cancelled' };
    /** A root is looked for: one that is current, or an earlier one. */
    const rooted = gate === 'roots' || gate === 'earlier', stillMissing = gate === 'earlier' ? earlierRootMissing : rootsMissing;
    /** The day in which messages opened for an earlier root are counted, and how many it still has. */
    const day: [number, number] = progress.earlier && progress.earlier[0] <= now && now - progress.earlier[0] < 86_400 ? [...progress.earlier] : [now, 0];
    let need = rooted ? Math.min(progress.need ?? now, now) : undefined;
    // Saved as soon as it is first set, so a pass cancelled before it saves does not start the grace again.
    if (need !== undefined && progress.need === undefined && ports.progress) {
      try { await ports.progress.write({ ...progress, need }); } catch (error) { report(error); }
      if (!live()) return { kind: 'refused', reason: 'cancelled' };
    }
    const needAt = need;
    const needed = gate === 'all' || gate === 'unlisted' || rooted && (gate === 'roots' || day[1] < INBOX_EARLIER_PER_DAY) && (now - need! >= INBOX_ROOT_GRACE_SEC || !deliveryPossible(snapshot, person, ports.device));
    // Nothing missing asks for them, but the person did (05 §5: another guardian's restored device can reach this one only through the identity).
    const asked = needed ? null : ports.signer?.waitingFor?.() ?? null, press = asked && asked.left > 0 ? asked : null;
    const opening = needed || press !== null, perPass = press ? Math.min(INBOX_OPEN_PER_PASS, press.left) : needed && gate === 'earlier' ? INBOX_EARLIER_PER_DAY - day[1] : INBOX_OPEN_PER_PASS;
    const quietRegime = rooted || gate === 'none';
    /** Wraps this device staged itself (its outbox queue rows): it made what they carry, so it never asks the signer to open one (the managing guardian's own
     * record copies to its identity). */
    const own = new Set(outbox.rows.filter(row => row.row.type === 'event').map(row => row.row.ref));
    const done = new Map<string, number>(progress.settled.map(([at, id]) => [id, at]));
    const junk = new Map<string, number>(progress.junk.map(([at, id]) => [id, at])), gone = new Set(progress.gone);
    pruneSettled(done, gone);
    /** Settled, set aside as junk, or pruned: never fetched or opened again (while it is kept). */
    const known = (id: string): boolean => done.has(id) || junk.has(id) || gone.has(tombstone(id));
    const tries = new Map<string, Tries>(), states = new Map<string, Promise<string>>();
    const paired = ports.signer?.pairedAt() ?? null, pressedAt = ports.signer?.pressedAt?.() ?? null;
    // A press later than now (the wall clock stepped back since) is spent: otherwise each try, stamped before it, would be freed again at every pass.
    const pressed = pressedAt !== null && pressedAt <= now ? pressedAt : null;
    /** A wrap whose last try waited on the signer at `at` (seconds) is freed for one more try by the person pairing the signer again, or pressing to ask it, after
     * that try. Its next counted try comes at or after the pairing or press, so each frees a wrap once, however many passes run before that try does. */
    const freed = (at: number): boolean => paired !== null && at < paired || pressed !== null && at < pressed;
    /** Wraps backing off whose dependency changed since (released for this pass, M4 task 11c part 3); they share the per-pass cap of parked wraps released. */
    const released = new Set<string>();
    for (const [id, at, n, next, saved, parked, first, watched] of progress.tries) {
      if (known(id)) continue;
      // A wrap never opened is quiet while nothing is missing. It is never settled by age: what it carries (a re-root's lock, say) may be needed only once a
      // record naming its root arrives, however late.
      const dep = n === 0 && !parked && quietRegime && saved === 'c' ? 'q' : saved;
      // A parked wrap whose dependency changed is tried again, once: it parks again (under the new state) if that try fails too.
      let state = states.get(dep);
      if (parked && dep !== 't' && !state) { state = dependencyState(core, snapshot, dep, ports.device); states.set(dep, state); }
      // Time alone releases a signer park (`parked` holds the second it was parked; one that does not read as a number is released), and so does the person
      // pairing the signer again, or pressing to ask it, after it was parked: one more try each.
      const unparked = !parked ? false : dep === 't' ? !(now - Number(parked) < INBOX_SIGNER_PARK_SEC) || freed(Number(parked)) : parked !== await state!;
      // A wrap backing off because the signer gave no answer or refused, whose last try came before the person's press: due again at once, for one more try (the
      // press is the person asking, 03 §3, and the inbox is the waiting work a press is for, 01 §2). The release is kept until that try is counted, so it outlasts a
      // pass that Fathom's hiding behind My Signet's screen retires. It shares the per-pass cap with the wraps given one more try for a change.
      if (!parked && dep === 't' && n > 0 && next > now && pressed !== null && next - INBOX_BACKOFF_SEC[Math.min(n, INBOX_BACKOFF_SEC.length) - 1]! < pressed) released.add(id);
      if (ports.soon && !parked && dep === 't' && n > 0 && n < INBOX_SOON_TRIES && next > now) released.add(id);
      // A wrap backing off because it waits on something this device lacks (a predecessor record version, a sender's binding not yet readable, a root not yet
      // named, 05 §6) is tried at the next pass once that changes, not only after its back-off: a guardian's device that has just been given the bindings opens
      // the root lock it could not judge a minute ago. What a stranger can do never changes these states (`dependencyState`).
      const watch = !parked && watched !== undefined && next > now ? watched : '';
      if (watch) { let current = states.get(dep); if (!current) { current = dependencyState(core, snapshot, dep, ports.device); states.set(dep, current); } if (await current !== watch) released.add(id); }
      // One laid aside after a no has the usual tries once its device is listed, less the one that laid it aside.
      tries.set(id, unparked || released.has(id) ? { at, n: unparked && dep.startsWith('l:') ? 1 : n, next: 0, dep, parked: '', first, watch: '' } : { at, n, next, dep, parked, first, watch });
    }
    /** Never-opened tries evicted past the tries kept (`INBOX_SHELF_KEPT`): quiet, off the network, until a pass may open them. */
    const shelf = new Map<string, { at: number; first: number }>();
    for (const [id, at, first] of progress.shelf ?? []) if (!known(id) && !tries.has(id)) shelf.set(id, { at, first });
    const due = (id: string): boolean => { const state = tries.get(id); return !known(id) && (!press || firstSeen(id) <= press.at) && (!state || !state.parked && state.next <= now); };
    const firstSeen = (id: string): number => tries.get(id)?.first ?? shelf.get(id)?.first ?? now;
    // A missing root (`roots`), by first-seen time (a time a sender cannot set): first the wraps first seen by the time the root was first missing (`need`),
    // newest first, so the lock that carries it (sent before anything names its root, 04 §6 step 4) is opened before older ones; then those first seen later,
    // oldest first, so a flood arriving after cannot hold the earlier ones back (the set ahead of any wrap is finite). Otherwise oldest first (05 §6).
    const later = (id: string): number => firstSeen(id) > needAt! ? 1 : 0;
    const byGate = (a: string, x: number, b: string, y: number): number => press ? firstSeen(b) - firstSeen(a) || y - x || (a < b ? -1 : a > b ? 1 : 0) : rooted
      ? later(a) - later(b) || (later(a) ? firstSeen(a) - firstSeen(b) : firstSeen(b) - firstSeen(a)) || x - y || (a < b ? -1 : a > b ? 1 : 0)
      : x - y || (a < b ? -1 : a > b ? 1 : 0);
    /** The tries kept (quiet or not) and shelved wraps this pass may open (as many as a pass opens, in its order): fetched by id if no relay served them (a paged
     * relay's window may have moved on past them). Other quiet and shelved wraps stay quiet, on the comparison's local side. */
    const lateTry = (id: string): number => (tries.get(id)?.n ?? 0) >= INBOX_MAX_TRIES ? 1 : 0;
    const woken = new Set(!opening ? [] : [...[...tries].filter(([id]) => due(id)).map(([id, state]): [string, number] => [id, state.at]), ...[...shelf].filter(([, value]) => !press || value.first <= press.at).map(([id, value]): [string, number] => [id, value.at])]
      .sort(([a, x], [b, y]) => lateTry(a) - lateTry(b) || byGate(a, x, b, y)).slice(0, perPass).map(([id]) => id));
    /** A press's pass (`quick`): the freed wraps waiting on the signer that this session still holds, opened with no relay read; with none, nothing to do. */
    const early = !ports.quick || !opening ? [] : [...tries].filter(([id, state]) => state.dep === 't' && due(id) && ports.kept?.has(id)).map(([id]) => id);
    // What waits for the press itself is fetched by id first, before any sweep of a relay, so the ask comes inside the tap's 30 seconds.
    const direct = ports.quick === true && press !== null && woken.size > 0;
    if (ports.quick && !early.length && !direct) return { kind: 'finished', opened: 0, remaining: 0, stopped: null };
    const relays: Record<string, InboxRelayProgress> = {};
    for (const target of configuration.relays) relays[target.id] = { ...(progress.relays[target.id] ?? { since: 0 }) };

    const network = await ports.acquireNetwork();
    let transport: (OutboxTransport & Partial<IdentityReadTransport>) | null = null;
    try {
      if (!live()) return { kind: 'refused', reason: 'cancelled' };
      transport = await ports.load(Object.freeze({ clock: ports.clock, timers: ports.timers, active: () => live() !== null,
        configuration: () => live() ? configuration : null,
        // Never used: the identity read has no AUTH. A request for it is refused here too.
        authenticate: async () => ({ kind: 'unavailable' as const, reason: 'cancelled' as const }) }));
      if (!live() || typeof transport.receiveIdentity !== 'function') return { kind: 'refused', reason: 'cancelled' };
      const reader = transport as IdentityReadTransport;
      const found = new Map<string, Found>();
      for (const id of early) found.set(id, { wire: ports.kept!.get(id)!, at: tries.get(id)!.at, relays: new Set() });
      /** Ids a comparison said a relay holds and this device still needs (and could try now), fetched by id; any no relay delivered is counted as a try below. */
      const wanted = new Set<string>();
      /** Relays whose paged sweep reached the end this pass: the lower bound they had, and the newest wrap the sweep saw. */
      const swept = new Map<string, { base: number; top: number | undefined }>();
      const settle = (id: string, at: number): void => { done.set(id, at); tries.delete(id); shelf.delete(id); wanted.delete(id); ports.kept?.delete(id); };
      /** Junk is set aside, apart from the settled wraps: however much of it relays serve, it never crowds the comparison or grows the saved progress. */
      const setAside = (id: string, at: number): void => {
        junk.delete(id); junk.set(id, at); tries.delete(id); shelf.delete(id); wanted.delete(id); ports.kept?.delete(id);
        for (const [first] of junk) { if (junk.size <= INBOX_JUNK_KEPT) break; junk.delete(first); }
      };

      /** One batch from one relay: junk (anything not exactly a 1059 to this person, with a valid signature) is set aside; a new wrap is checked and kept through the
       * ordinary pipeline. Counts what the page brought for the paged read's end rule. */
      async function take(endpoint: string, wires: readonly string[], seen: Set<string>, page: { received: number; fresh: number; oldest: number | null; newest: number | null }): Promise<'ack' | 'unavailable' | 'failed'> {
        const current = live();
        if (!current) return 'unavailable';
        const events: unknown[] = [];
        for (const wire of wires) {
          let shape: { id?: unknown; created_at?: unknown };
          try { shape = JSON.parse(wire) as typeof shape; } catch { continue; }
          const id = shape.id, at = shape.created_at;
          if (typeof id !== 'string' || !HEX64.test(id) || !count(at)) continue;
          page.received++;
          page.oldest = page.oldest === null ? at : Math.min(page.oldest, at);
          page.newest = page.newest === null ? at : Math.max(page.newest, at);
          if (!seen.has(id)) { seen.add(id); page.fresh++; }
          const held = found.get(id);
          if (held) { held.relays.add(endpoint); continue; }
          if (known(id)) continue;
          // A shelved wrap stays quiet: not received again until a pass may open it.
          if (shelf.has(id) && !woken.has(id)) continue;
          // Spec 05 §6: anything a relay serves is untrusted until its signature checks; an unsigned copy can neither settle nor stand in for a real wrap's id.
          const event = verifySignedEvent(parseWire(wire));
          if (!event || event.id !== id) continue;
          const tags = event.tags;
          if (event.kind !== 1059 || tags.length !== 1 || tags[0]!.length !== 2 || tags[0]![0] !== 'p' || tags[0]![1] !== person) { setAside(id, at); continue; }
          // One this device staged: settled without opening (it holds what it carries).
          if (own.has(id)) { settle(id, at); continue; }
          found.set(id, { wire, at, relays: new Set([endpoint]) });
          events.push(JSON.parse(wire));
        }
        // Kept through the ordinary pipeline (05 §6: a wrap addressed to this person is stored as a kind-1059 row, and so in the export).
        try { if (events.length) await current.receive(events); } catch (error) { report(error); return 'failed'; }
        return 'ack';
      }
      /** One finite identity read; null when it did not end at EOSE or a full page (not read, or stopped). */
      async function query(endpoint: string, filter: IdentityWrapFilter, seen: Set<string>) {
        const page = { received: 0, fresh: 0, oldest: null as number | null, newest: null as number | null };
        const operation = reader.receiveIdentity({ endpoint, filter }, { batch: (_sequence, wires) => take(endpoint, wires, seen, page) }, stopping.signal);
        const summary: FiniteFactReceiveSummary = await operation.result;
        await operation.settled;
        const stop = summary.stop;
        return stop.kind === 'eose' || stop.kind === 'bounded' && stop.reason === 'event-limit' ? page : null;
      }

      /** Ids a relay answered a fetch by id without (at EOSE, or a full page): only these count as a failed try. A relay that did not answer (offline, a timeout, an
       * AUTH demand) proves nothing, and the wrap is asked for again next pass. */
      const unserved = new Set<string>();
      async function fetchIds(endpoint: string, ids: readonly string[]): Promise<boolean> {
        const seen = new Set<string>();
        let answered = true;
        for (let i = 0; i < ids.length && live(); i += IDENTITY_WRAP_MAX_IDS) {
          const chunk = ids.slice(i, i + IDENTITY_WRAP_MAX_IDS);
          const page = await query(endpoint, { kinds: [1059], '#p': [person], ids: chunk, limit: chunk.length }, seen);
          if (page) { for (const id of chunk) if (!found.has(id)) unserved.add(id); } else answered = false;
        }
        return answered && live() !== null;
      }

      /** Paged read (05 §6, relays without NIP-77): from the top (or the saved resume point) back to the window's lower bound, until a page brings nothing this sweep
       * has not seen (a relay may cap a page below the limit, or ignore `until`). Junk the page handed on counts. Out of pages, it saves where it stopped. */
      async function paged(endpoint: string, state: InboxRelayProgress): Promise<'ended' | 'more' | 'stopped'> {
        const since = Math.max(0, state.since - WRAP_OVERLAP_SEC), seen = new Set<string>();
        let until = state.until, top = state.until === undefined ? undefined : state.top;
        for (let n = 0; n < INBOX_PAGES; n++) {
          if (!live()) return 'stopped';
          const filter: IdentityWrapFilter = { kinds: [1059], '#p': [person], limit: INBOX_PAGE, since, ...(until === undefined ? {} : { until }) };
          const page = await query(endpoint, filter, seen);
          if (!page) return 'stopped';
          if (page.newest !== null) top = top === undefined ? page.newest : Math.max(top, page.newest);
          if (page.fresh === 0 || page.oldest === null || page.oldest <= since) {
            // The sweep reached the end: the next starts from the top again, from a lower bound set as progress is saved (`save`).
            delete state.until; delete state.top;
            swept.set(endpoint, { base: state.since, top });
            return 'ended';
          }
          until = page.oldest;
        }
        state.until = until; if (top !== undefined) state.top = top;
        return 'more';
      }

      /** Windowless comparison (05 §6) against what this device needs no copy of now: the wraps waiting out a back-off or parked, the settled wraps, then the junk
       * set aside, as far as the client's ceiling allows. Anything left out that the relay holds comes back as needed and is dropped here as known (`due`).
       * `partial`: the client hit one of its own bounds (a relay holding more than 16,384 wraps this device lacks, a junk flood say): what it found is fetched all
       * the same, and the relay is paged too this pass but compared again next pass, so what a relay serves never switches the comparison off. */
      const unread = new Set<string>(), reading = new Set<string>();
      async function compare(endpoint: string): Promise<'agreed' | 'partial' | 'unsupported' | 'skipped'> {
        if (typeof reader.identityNegentropy !== 'function') return 'unsupported';
        const local: InventoryPoint[] = [];
        // While nothing may be opened, every wrap already found is on the local side, so none is asked for again (it is kept, quiet).
        for (const [id, state] of tries) if (!opening || !due(id) || state.dep === 'q' && !woken.has(id)) local.push({ createdAt: state.at, id });
        for (const [id, at] of done) local.push({ createdAt: at, id });
        for (const [id, value] of shelf) { if (local.length >= INBOX_NEG_MAX_ITEMS) break; if (!woken.has(id)) local.push({ createdAt: value.at, id }); }
        for (const [id, at] of junk) { if (local.length >= INBOX_NEG_MAX_ITEMS) break; local.push({ createdAt: at, id }); }
        local.length = Math.min(local.length, INBOX_NEG_MAX_ITEMS);
        const created = createNegentropyClient(local, { maxItems: INBOX_NEG_MAX_ITEMS });
        if (created.kind !== 'ready') return 'unsupported';
        const client = created.client, need = new Set<string>();
        let bound = false;
        try {
          const first = client.start();
          if (first.kind !== 'continue') return 'unsupported';
          for (const id of first.needIds) need.add(id);
          const operation = reader.identityNegentropy({ endpoint, filter: { kinds: [1059], '#p': [person] } }, first.frame, {
            async exchange(frame): Promise<FactComparisonExchangeReply> {
              const step = client.receive(frame);
              if (step.kind === 'continue' || step.kind === 'finished') for (const id of step.needIds) need.add(id);
              if (step.kind === 'bounded') bound = true;
              return step.kind === 'continue' ? { kind: 'continue', frame: step.frame } : step.kind === 'finished' ? { kind: 'finished' } : step.kind === 'bounded' ? { kind: 'bounded' } : { kind: 'invalid' };
            },
          }, stopping.signal);
          const summary = await operation.result;
          await operation.settled;
          const stop = summary.stop;
          // A relay that demands AUTH for the comparison (perhaps for it alone): the identity connection never authenticates, so it is paged, like a relay without
          // NIP-77, and compared again after a day.
          if (stop.kind === 'unavailable' && stop.reason === 'auth-unavailable') return 'unsupported';
          // Not compared this time (busy, cancelled, a dropped connection): the relay is skipped this pass, not marked as lacking NIP-77.
          if (stop.kind === 'unavailable' || stop.kind === 'error' && stop.code === 'connection') return 'skipped';
          if (stop.kind !== 'finished' && !bound) return 'unsupported';
        } finally { client.cancel(); }
        // A shelved wrap (left off the local side when the client's ceiling is reached) is not fetched while it stays quiet.
        const fetch = [...need].filter(id => due(id) && !found.has(id) && (!shelf.has(id) || woken.has(id)));
        for (const id of fetch) wanted.add(id);
        if (!(await fetchIds(endpoint, fetch))) unread.add(endpoint);
        return bound ? 'partial' : 'agreed';
      }

      for (const target of ports.quick ? [] : configuration.relays) {
        if (!live()) return { kind: 'refused', reason: 'cancelled' };
        const state = relays[target.id]!;
        try {
          const comparing = typeof reader.identityNegentropy === 'function' && (state.paged === undefined || now - state.paged >= INBOX_NEG_RETRY_SEC);
          const compared = comparing ? await compare(target.id) : 'unsupported';
          if (compared === 'agreed') { delete state.paged; continue; }
          if (compared === 'skipped') { unread.add(target.id); continue; }
          if (compared === 'partial') delete state.paged;
          else if (comparing) state.paged = now;
          const read = await paged(target.id, state);
          if (read !== 'ended') (read === 'more' ? reading : unread).add(target.id);
        } catch (error) { unread.add(target.id); report(error); }
      }
      if (!live()) return { kind: 'refused', reason: 'cancelled' };
      /** One more try against a wrap, waiting on `on` (else on what it waited on before, else the accepted record): backed off, or parked after 8 under the state of
       * what it waits on now; one laid `aside` is parked at once. */
      const fail = async (id: string, at: number, on?: WrapDependency | 'signer', seen?: number, aside = false): Promise<void> => {
        const before = tries.get(id), n = Math.max((before?.n ?? 0) + 1, aside ? INBOX_MAX_TRIES : 0), key = on ? depKey(on) : before?.dep && before.dep !== 'q' ? before.dep : 'c', dep = DEP.test(key) ? key : 'c', first = before?.first ?? seen ?? now;
        const current = live(), view = current?.snapshot();
        const parked = n < INBOX_MAX_TRIES ? '' : dep === 't' ? String(now) : current && view ? await dependencyState(current, view, dep, ports.device) : 'unknown';
        // Backing off: the state it waits on now, so a change releases it (a signer refusal waits out its time).
        const watch = parked || dep === 't' || dep === 'q' || !current || !view ? '' : await dependencyState(current, view, dep, ports.device);
        released.delete(id);
        tries.set(id, { at, n, next: parked ? 0 : now + INBOX_BACKOFF_SEC[Math.min(n, INBOX_BACKOFF_SEC.length) - 1]!, dep, parked, first, watch });
        shelf.delete(id);
        // The browser console only (nothing leaves the device): a wrap that waits says so, with the kind of dependency alone, so a question that never comes (a hello
        // backing off) can be told apart afterwards from one never received.
        console.debug(`[inbox] wrap ${id.slice(0, 8)} try ${n} waits on ${dep.split(':')[0]}${parked ? ', parked' : `, ${INBOX_BACKOFF_SEC[Math.min(n, INBOX_BACKOFF_SEC.length) - 1]} s`}`);
      };
      // Every wrap found and not yet tried is kept with its first-seen time (quiet when found while nothing is missing; a shelved one keeps its own).
      for (const [id, value] of found) if (!known(id) && !tries.has(id)) {
        tries.set(id, { at: value.at, n: 0, next: 0, dep: quietRegime ? 'q' : 'c', parked: '', first: shelf.get(id)?.first ?? now, watch: '' });
        shelf.delete(id);
      }
      // Woken wraps a relay did not serve this pass (a paged relay reads a window that has moved on past them; a shelved one is never on it) are fetched by id.
      for (const target of woken.size && (!ports.quick || direct) ? configuration.relays : []) {
        const ids = [...woken].filter(id => !found.has(id) && !known(id));
        if (!ids.length || !live()) break;
        try { await fetchIds(target.id, ids); } catch (error) { report(error); }
      }
      if (!live()) return { kind: 'refused', reason: 'cancelled' };
      // A wrap a comparison found missing, or a woken one, that a relay answered a fetch by id without and no relay delivered (gone, withheld, or malformed)
      // counts as a failed try, backed off like any other, so it is not fetched every pass and does not hold a woken slot. One no relay answered for is not counted.
      for (const id of new Set([...wanted, ...woken])) {
        if (!found.has(id) && !known(id) && unserved.has(id)) await fail(id, tries.get(id)?.at ?? shelf.get(id)?.at ?? 0, undefined, shelf.get(id)?.first);
      }

      // Oldest first (05 §6), the id breaking ties so every device and pass agrees; a wrap waiting out its back-off, or parked, moves behind the others, and so does a
      // parked wrap given its one more try (at most `INBOX_UNPARKED_PER_PASS` of those a pass). `INBOX_NEWEST_PER_PASS` of the openings go first to the wraps first
      // seen most recently and never opened (by first-seen time, which a sender cannot set, unlike `created_at`), so a heap of older wraps never starves a new one.
      const late = lateTry;
      const order = (a: string, x: Found, b: string, y: Found): number => late(a) - late(b) || byGate(a, x.at, b, y.at);
      // Nothing is opened while nothing is missing.
      const candidates = opening ? [...found].filter(([id]) => due(id)).sort(([a, x], [b, y]) => order(a, x, b, y)) : [];
      const chosen = new Set(rooted || press ? [] : candidates.filter(([id]) => !tries.get(id)?.n)
        .sort(([a, x], [b, y]) => tries.get(b)!.first - tries.get(a)!.first || y.at - x.at || (a < b ? -1 : a > b ? 1 : 0)).slice(0, INBOX_NEWEST_PER_PASS).map(([id]) => id));
      let unparked = 0;
      for (const [id] of candidates) {
        if (chosen.size >= perPass) break;
        if (chosen.has(id)) continue;
        if (late(id) || released.has(id)) { if (unparked >= INBOX_UNPARKED_PER_PASS) continue; unparked++; }
        chosen.add(id);
      }
      const waiting = candidates.filter(([id]) => chosen.has(id));
      let opened = 0, stopped: 'signer' | null = null;
      const save = async (): Promise<void> => {
        if (!ports.progress) return;
        // A finished sweep's next lower bound: the oldest wrap still waiting on that relay (backing off or parked too, so a later try or a record change can reach
        // it), or the newest the sweep saw when all are settled. The 3-day overlap is taken off at read time.
        for (const [endpoint, { base, top }] of swept) {
          // Quiet wraps do not hold the window back: they are fetched by id when they may be opened.
          const pending = [...found].filter(([id, value]) => !known(id) && value.relays.has(endpoint) && tries.get(id)?.dep !== 'q').map(([, value]) => value.at);
          const next = pending.length ? Math.min(...pending) : top;
          relays[endpoint]!.since = next === undefined ? base : Math.max(base, Math.min(next, now));
        }
        pruneSettled(done, gone);
        // Past 4,096 tries kept, the first seen go; a parked one leaves a tombstone, so it is not found again as new and given 8 more openings. One never opened
        // goes to the shelf (it may carry a root this device comes to lack), keeping its first-seen time; past the shelf's bound the first seen are dropped.
        if (tries.size > MAX_TRIES_KEPT) {
          const evicted = [...tries].sort(([, x], [, y]) => x.first - y.first).slice(0, tries.size - MAX_TRIES_KEPT);
          for (const [id, state] of evicted) { tries.delete(id); if (state.n === 0 && !state.parked) shelf.set(id, { at: state.at, first: state.first }); }
          bury(gone, evicted.filter(([, state]) => state.parked).map(([id]) => id));
        }
        if (shelf.size > INBOX_SHELF_KEPT) for (const [id] of [...shelf].sort(([, x], [, y]) => x.first - y.first).slice(0, shelf.size - INBOX_SHELF_KEPT)) shelf.delete(id);
        await ports.progress.write({ v: 4, relays, settled: [...done].map(([id, at]): [number, string] => [at, id]),
          tries: [...tries].map(([id, state]): InboxTry => state.watch ? [id, state.at, state.n, state.next, state.dep, state.parked, state.first, state.watch]
            : [id, state.at, state.n, state.next, state.dep, state.parked, state.first]),
          junk: [...junk].map(([id, at]): [number, string] => [at, id]), gone: [...gone], ...(need === undefined ? {} : { need }), ...(day[1] > 0 ? { earlier: day } : {}),
          ...(shelf.size ? { shelf: [...shelf].map(([id, value]): [string, number, number] => [id, value.at, value.first]) } : {}) });
      };
      const total = Math.min(waiting.length, perPass);
      if (total) panel({ opened, total });
      /** Root hellos opened this pass that wait for their root's lock (`root-not-held`), with their tokens: tried once more at the end of the pass if a root was
       * installed meanwhile (wraps are back-dated at random, so a hello is often opened before the lock it waits for). */
      const awaitingRoot: { id: string; at: number; token: IdentityWrapToken }[] = [];
      const access = live()?.keyAccessRevision;
      let halted = false;
      for (const [id, value] of waiting) {
        if (opened >= perPass) break;
        core = live();
        if (!core) { halted = true; break; }
        // A missing root: stop asking the signer once this device holds every root the record names for this person (its delivery came, or a lock opened here).
        if (rooted && !press) {
          const view = core.snapshot();
          if (!view || !(await stillMissing(core, view, ports.device!))) { need = undefined; break; }
          if (!live()) { halted = true; break; }
        }
        // Bigger than any identity wrap Fathom sends: junk, set aside without asking the signer.
        if (value.wire.length > INBOX_WRAP_MAX_BYTES || utf8Bytes(value.wire) > INBOX_WRAP_MAX_BYTES) { setAside(id, value.at); continue; }
        // Spec 05 §6: a try counts only against a signer that was asked. With none connected the signer lane refuses without asking anyone: the pass ends there,
        // counting nothing (so wraps do not use up their tries, and park, while the signer is away).
        if (!connected()) { stopped = 'signer'; halted = true; break; }
        const result = await bounded(core.openIdentityWrap(value.wire));
        if (result?.kind === 'busy') { halted = true; break; }
        if (press) press.left--; else if (gate === 'earlier') day[1]++;
        let end = false;
        if (result === null || result.kind === 'signer-unavailable') {
          // The signer refused or did not answer: counted against this wrap, and the pass ends (a pass that is stopping, or whose signer went away, counts nothing).
          if (!live()) { halted = true; break; }
          if (!connected()) { stopped = 'signer'; halted = true; break; }
          await fail(id, value.at, 'signer'); keep(id, value.wire); stopped = 'signer'; end = true;
        } else if (result.kind === 'invalid') settle(id, value.at);
        else {
          const routed = await route(core, result.token);
          if (routed === 'busy') { halted = true; break; }
          if (routed === 'done') settle(id, value.at);
          else if (routed === 'stop') { if (!connected()) { stopped = 'signer'; halted = true; break; } await fail(id, value.at, 'signer'); keep(id, value.wire); stopped = 'signer'; end = true; }
          else {
            await fail(id, value.at, routed.on, undefined, routed.aside);
            if (routed.awaitingRoot) awaitingRoot.push({ id, at: value.at, token: result.token });
          }
        }
        opened++;
        panel({ opened, total });
        try { await save(); } catch (error) { report(error); }
        // A no in My Signet, or no answer, ends the press: the rest wait for the next one.
        if (end) { if (press) press.left = 0; break; }
      }
      // Once the others are opened: a root installed this pass (key access moved; by a lock opened here or a device delivery on the live lane) gives each hello
      // that waited for it one more judgement, from its token (the signer is not asked to open it again); already counted, it is not counted again.
      core = live();
      if (!halted && stopped === null && core && awaitingRoot.length && core.keyAccessRevision !== access) {
        for (const { id, at, token } of awaitingRoot) {
          core = live();
          if (!core) break;
          const routed = await route(core, token);
          if (routed === 'busy') break;
          if (routed === 'done') { settle(id, at); try { await save(); } catch (error) { report(error); } }
          if (routed === 'stop') { stopped = 'signer'; break; }
        }
      }
      // A missing root held by the end of the pass (the last wrap opened carried it): no longer missing.
      core = live();
      if (rooted && need !== undefined && !halted && core) {
        const view = core.snapshot();
        if (view && !(await stillMissing(core, view, ports.device!))) need = undefined;
      }
      // Saved once more when nothing was opened, or when a missing root came to be held during the pass.
      if (!opened || rooted && need === undefined) { try { await save(); } catch (error) { report(error); } }
      ports.looked?.({ unread: [...unread], reading: [...reading], held: halted || [...tries].some(([id, state]) => state.dep === 't' && state.n > 0 && !known(id)),
        quiet: needed ? 0 : [...tries].filter(([id, state]) => state.n === 0 && !known(id)).length + shelf.size,
        read: !halted && !ports.quick && reading.size === 0 && total === candidates.length && configuration.relays.some(target => !unread.has(target.id)) });
      return { kind: 'finished', opened, remaining: opening ? [...found].filter(([id]) => !known(id) && !tries.get(id)?.parked).length : 0, stopped };
    } finally {
      panel(null);
      if (transport) { try { await transport.close(); } catch (error) { report(error); } }
      await network.release();
    }
  }
  /** One opened wrap through the 1059 router: settled, kept for a later try (counted, with what it waits on; `awaitingRoot`: a root hello waiting for its root's
   * lock), the Core busy (or the pass stopping), or the signer did not sign or answer. */
  async function route(core: Fathom, token: IdentityWrapToken): Promise<'done' | { on: WrapDependency; awaitingRoot: boolean; aside: boolean } | 'busy' | 'stop'> {
    const controller = new AbortController(), abort = (): void => controller.abort();
    stopping.signal.addEventListener('abort', abort, { once: true });
    try {
      const routed = await bounded(routeIdentityWrap(core, token, controller.signal, ports.hooks), controller);
      if (routed === null) return live() ? 'stop' : 'busy';
      if (routed.kind === 'stop') return live() ? 'stop' : 'busy';
      if (routed.kind === 'done') return 'done';
      if (routed.as === 'busy' || !live()) return 'busy';
      return { on: routed.on, awaitingRoot: routed.as === 'root-hello' && routed.waiting === 'root-not-held', aside: routed.aside === true };
    } finally { stopping.signal.removeEventListener('abort', abort); }
  }
  /** `work`, or null once the signer wait has passed or the pass is stopping (`controller`, when given, is aborted then, so the work stops waiting too). */
  function bounded<T>(work: Promise<T>, controller?: AbortController): Promise<T | null> {
    return new Promise<T | null>(resolve => {
      let settled = false;
      const finish = (value: T | null): void => {
        if (settled) return; settled = true; off(); stopping.signal.removeEventListener('abort', stop);
        if (value === null) controller?.abort();
        resolve(value);
      };
      const stop = (): void => finish(null);
      const off = ports.timers.schedule(INBOX_SIGNER_WAIT_MS, stop);
      stopping.signal.addEventListener('abort', stop, { once: true });
      if (stopping.signal.aborted) stop();
      work.then(finish, error => { report(error); finish(null); });
    });
  }

  async function run(): Promise<void> {
    try { respond(await pass()); }
    catch (error) { report(error); respond({ kind: 'refused', reason: 'storage-error' }); }
    finally { settled.resolve(); }
  }
  function close(): Promise<void> {
    if (!closed) { closed = true; stopping.abort(); if (!started) { respond({ kind: 'refused', reason: 'cancelled' }); settled.resolve(); } }
    return settled.promise;
  }
  return Object.freeze({
    operation: Object.freeze({ result: answer.promise, settled: settled.promise, cancel() { void close(); } }),
    start() { if (started || closed) return; started = true; void run(); },
    changed() { if (started && !closed && !ports.current()) void close(); },
    close,
  });
}
