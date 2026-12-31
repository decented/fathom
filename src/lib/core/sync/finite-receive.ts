import { captureFactReconciliationOptions,createOwnedFactReconciliation,type OwnedFactReconciliation } from './fact-reconciliation';
import { captureCandidateIds, createOwnedCandidateSelection, type OwnedCandidateSelection } from './candidate-selection';
import type { FactCandidateSelectionResult, FactReconciliationOptions,FactReconciliationResult } from './finite-receive-types';
import { deepFreeze, HEX64, utf8 } from '../bytes';
import { readFactHeader } from '../crypto/fact-cipher';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { parseWire } from '../events/wire';
import { readership, tierIn } from '../family/readership';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { checkedFactMetadata, checkedFactRevision, type FactMetadataKey, type FactMetadataPage, type FactMetadataPageOptions } from '../store/fact-metadata';
import type { EndpointCodec } from './outbox';
import { helloKeysNow, type HelloKeys } from './hello-keys';
import { sessionOutboxConfiguration, type OutboxRepairRelays } from './outbox-session';
import { captureFiniteFactOptions } from './requested-fact-ids';
import type { SessionWorkGuard } from './session-work-guard';
import {
  FINITE_RECEIVE_DEFAULT_LIMIT, FINITE_RECEIVE_MAX_ATTEMPTS, FINITE_RECEIVE_MAX_AUTHORS, FINITE_RECEIVE_MAX_BYTES,
  FINITE_RECEIVE_MAX_QUERY_BYTES, FINITE_RECEIVE_MAX_TIERS, FINITE_RECEIVE_MAX_WIRE_BYTES,
  type FiniteFactIngressResult, type FiniteFactQuery, type FiniteFactReceive, type FiniteFactReceiveProgress,
  type FiniteFactReceiveRefusal, type OpenFiniteFactReceiveOptions, type OpenFiniteFactReceiveResult,
  type FactInventoryOptions, type FactInventoryResult, type FactInventoryPoint, type FiniteFactResumeResult,
} from './finite-receive-types';

export interface FiniteReceiveGuard extends SessionWorkGuard {
  accepts(event: VerifiedEvent): boolean;
}
export interface FiniteReceiverDeps {
  person: string; device: string;
  /** The keys followed because of a waiting hello (spec 02 §2): authors beside the record's, as in `catchUpAuthors`. */
  hellos?: HelloKeys;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null;
  configsKey(): string; keyAccessRevision(): string;
  hasAnyReadableEpoch(tier: string): boolean;
  canReadEpoch(tier: string, epoch: string): boolean;
  codec?: EndpointCodec;
  /** The relays storage changes left (spec 05 §1): fact repair visits them too, as relay indices after the configured ones. */
  repairRelays?: OutboxRepairRelays;
  locked<T>(fn: () => Promise<T>): Promise<T>;
  receive(raw: unknown, guard: FiniteReceiveGuard): Promise<{ admitted: 0 | 1; dropped: 0 | 1 }>;
  factMetadataPage(options: FactMetadataPageOptions, guard: FiniteReceiveGuard): Promise<FactMetadataPage>;
  factMetadataRevision(guard: FiniteReceiveGuard): Promise<number>;
}
class Refused extends Error { constructor(readonly reason: FiniteFactReceiveRefusal) { super(reason); } }
function fail(reason: FiniteFactReceiveRefusal): never { throw new Refused(reason); }
const sort = (values: Iterable<string>): string[] => [...new Set(values)].sort();
interface Options { relayIndex: number; limit: number; since?: number; until?: number; ids?: readonly string[]; authors?: readonly string[]; counters?: readonly number[]; signal?: AbortSignal; repair?: true }
interface Policy { basis: string; query: FiniteFactQuery; authors: Set<string>; tiers: Set<string>; ids: Set<string> | null }
interface InventoryFence { controller: AbortController; retired: boolean; captured: boolean;
  /** Held facts the cut leaves out because no relay can be asked about their time: a comparison never names them, nor wants them from a relay that does. */
  skipped: ReadonlySet<string> }
interface ReconciliationOwner { fence:InventoryFence; retire:OwnedFactReconciliation['retire'] }
interface SelectionOwner { fence: InventoryFence; ids: Set<string> | null; reason: FiniteFactReceiveRefusal | null; current(): void; retire: OwnedCandidateSelection['retire'] }
interface State { selection: SelectionOwner | null; reconciliation:ReconciliationOwner|null; inventoryFence: InventoryFence | null; controller: AbortController; options: Options; policy: Policy; progress: { attempted: number; attemptedBytes: number; admitted: number; dropped: number }; reason: FiniteFactReceiveRefusal | null; physical: boolean; detach?: () => void }

/** A private owner, with one physical ingress reservation across logical cancellation. No networking.
 * Admission (spec 05 §6, M4 task 12c): `state` is the Core's one finite receive, the only operation that may ingest, capture an inventory,
 * start a reconciliation or select candidates. Its holder may park it while it waits on the network (`park`): the slot frees for another opener
 * (the live lane per batch), and the parked operation keeps only its policy basis and its inventory fence, holding no lock and no physical work.
 * While parked its reconciliation engine still exchanges (a comparison of the cut it captured under admission), and every check of it still runs:
 * a policy change stops it, and event erasure retires its fence exactly as for the admitted one. It resumes only while the slot is free, and then
 * only after the same lock-ordered check as an open. At most one operation is parked at a time; a second park is refused and its holder simply keeps
 * the slot. */
export function createFiniteReceiver(deps: FiniteReceiverDeps): {
  open(options: OpenFiniteFactReceiveOptions): Promise<OpenFiniteFactReceiveResult>;
  revalidate(): void; refresh(): void; retireInventory(): void; close(): void;
} {
  let state: State | null = null, parked: State | null = null, creating = false, checking = false;
  const progress = (s: State): FiniteFactReceiveProgress => Object.freeze({ ...s.progress });
  function retireInventory(s: State, reason: FiniteFactReceiveRefusal): void {
    const fence = s.inventoryFence;
    if (!fence || fence.retired) return;
    fence.retired = true;
    if(s.reconciliation?.fence===fence)s.reconciliation.retire(reason);
    if (s.selection?.fence === fence) s.selection.retire(reason);
    try { fence.controller.abort(reason); } catch { /* The private flag already retired this metadata cut. */ }
  }
  function stop(s: State, reason: FiniteFactReceiveRefusal): void {
    if (s.reason) return;
    s.reason = reason;
    if (parked === s) parked = null;
    retireInventory(s, reason);
    s.reconciliation?.retire(reason);
    s.selection?.retire(reason);
    if (state === s && !s.physical && !s.reconciliation && !s.selection) state = null;
    const detach = s.detach; delete s.detach;
    try { detach?.(); } catch { /* retirement is already authoritative */ }
    try { s.controller.abort(reason); } catch { /* native abort observers cannot retain authority */ }
  }
  function policy(options: Options): Policy {
    if (!deps.open()) fail('closed');
    if (!deps.writable()) fail('not-writer');
    const snap = deps.snapshot(); if (!snap) fail('no-family');
    const record = snap.ledger.record;
    const members = new Set([...record.guardians, ...record.children].map((member) => member.pubkey));
    if (!members.has(deps.person)) fail('not-member');
    if (record.storage.mode !== 2) fail('not-mode2');
    // Upload consent does not supply or withdraw fact-read authority.
    const configuration = sessionOutboxConfiguration(snap, { ...(deps.codec ? { codec: deps.codec } : {}), ...(deps.repairRelays ? { repairRelays: deps.repairRelays } : {}) });
    if (configuration.invalid.some((problem) => problem.role === 'relay')) fail('invalid-relay-config');
    const byId = (a: { id: string }, b: { id: string }): number => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    // The configured relays first, then the relays a storage change left (spec 05 §1), reachable only from explicit fact repair (never catch-up, live or another receive).
    const relays = [...[...configuration.relays].sort(byId), ...(options.repair ? [...configuration.previous ?? []].sort(byId) : [])];
    const endpoint = relays[options.relayIndex]?.id; if (!endpoint) fail('no-relays');
    const owners = new Map<string, string>();
    const addAuthor = (key: string, person: string): void => {
      if (!HEX64.test(key) || members.has(key) || owners.has(key) && owners.get(key) !== person) fail('ambiguous-policy');
      owners.set(key, person);
    };
    for (const [person, devices] of Object.entries(record.devices)) if (members.has(person)) for (const device of devices) addAuthor(device, person);
    for (const fact of snap.ledger.facts.values()) {
      if (fact.author !== deps.device || fact.content.type !== 'device' || fact.content.op !== 'create' || !snap.model.acceptedFactIds.has(fact.id)) continue;
      const key = fact.content.set?.device;
      if (typeof key === 'string' && members.has(fact.vaultOwner)) addAuthor(key, fact.vaultOwner);
    }
    // A followed key never fails the read: one that is somebody's by now is left out, or is among the authors already.
    if (deps.hellos) for (const { device, member } of helloKeysNow(snap, deps.hellos, owners)) if (!owners.has(device)) owners.set(device, member);
    const may = sort(owners.keys()), authors = options.authors ? may.filter((author) => options.authors!.includes(author)) : may, tiers: string[] = [];
    const child = record.children.some((member) => member.pubkey === deps.person);
    for (const id of sort(record.vaults.flatMap((vault) => Object.values(vault.tiers)))) {
      const place = tierIn(record, id); if (!place) fail('ambiguous-policy');
      const audience = !['own', 'keepers', 'private', 'family'].includes(place.name);
      if (child && audience) {
        if (record.guardians.some((member) => member.pubkey === place.owner) && deps.hasAnyReadableEpoch(id)) tiers.push(id);
      } else if (readership(record, deps.person, id) === 'reads') tiers.push(id);
    }
    if (options.authors && authors.length !== options.authors.length) fail('nothing-to-query');
    if (may.length > FINITE_RECEIVE_MAX_AUTHORS || tiers.length > FINITE_RECEIVE_MAX_TIERS) fail('scope-too-large');
    if (!authors.length || !tiers.length) fail('nothing-to-query');
    const query: FiniteFactQuery = deepFreeze({ endpoint, filter: { kinds: [4460] as const, authors, '#v': tiers, limit: options.limit,
      ...(options.counters ? { '#c': options.counters.map(String) } : {}), ...(options.ids === undefined ? {} : { ids: options.ids }),
      ...(options.since === undefined ? {} : { since: options.since }), ...(options.until === undefined ? {} : { until: options.until }) } });
    // Include the largest protocol subscription identifier framing, not only a bare filter.
    if (utf8(JSON.stringify(['REQ', 'x'.repeat(64), query.filter])).length > FINITE_RECEIVE_MAX_QUERY_BYTES) fail('scope-too-large');
    const basis = JSON.stringify([record.familyId, record.eventId, deps.person, configuration, deps.configsKey(), deps.keyAccessRevision(), may, tiers, endpoint, options.ids, options.authors]);
    // Codec callbacks may reenter the owner. Nothing captured before them authorizes later work.
    if (!deps.open()) fail('closed');
    if (!deps.writable()) fail('not-writer');
    if (deps.snapshot() !== snap) fail('stale-scope');
    return { basis, query, authors: new Set(authors), tiers: new Set(tiers), ids: options.ids === undefined ? null : new Set(options.ids) };
  }
  function assertCurrent(s: State): void {
    if (s.reason) fail(s.reason);
    if (state !== s && parked !== s || s.controller.signal.aborted) fail('stale-scope');
    // `checking` is one flag shared by every live operation (the admitted one and the parked one). A reentrant callback inside one operation's check
    // that starts another check therefore stops whichever operation found the flag set, as stale-scope, even if it was the other's check. That fails
    // closed (an operation is stopped, never let through unchecked); no known path does it.
    if (checking) { stop(s, 'stale-scope'); fail('stale-scope'); }
    checking = true;
    try {
      let actual: Policy;
      try { actual = policy(s.options); }
      catch (error) { stop(s, error instanceof Refused && ['closed', 'not-writer'].includes(error.reason) ? error.reason : 'stale-scope'); fail(s.reason!); }
      if (s.reason || state !== s && parked !== s || actual.basis !== s.policy.basis) { stop(s, 'stale-scope'); fail(s.reason ?? 'stale-scope'); }
    } finally { checking = false; }
  }
  const refuses = (s: State, reason: FiniteFactReceiveRefusal): FiniteFactIngressResult => ({ kind: 'refused', reason, progress: progress(s) });
  async function inventory(s: State, options: FactInventoryOptions = {}, configure?:()=>FactInventoryOptions, requiredFence?:InventoryFence): Promise<FactInventoryResult> {
    if (s.physical || s.selection || parked === s) return { kind: 'refused', reason: 'busy' };
    if (state !== s) return { kind: 'refused', reason: s.reason ?? 'stale-scope' };
    s.physical = true;
    const scope = new OpeningScope(s.controller.signal), pending = new Set<Promise<unknown>>();
    let fence: InventoryFence | null = null;
    const currentInventory = (): void => {
      assertCurrent(s);
      if (!fence || fence.retired) fail('stale-scope');
    };
    try {
      assertCurrent(s);
      fence = s.inventoryFence;
      if(requiredFence&&(fence!==requiredFence||requiredFence.retired))fail('stale-scope');
      if (!fence || fence.retired) s.inventoryFence = fence = { controller: new AbortController(), retired: false, captured: false, skipped: new Set() };
      if(configure){options=configure();currentInventory();}
      let maxItems: number;
      try {
        if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => key !== 'maxItems')) fail('invalid-options');
        const requested = options.maxItems;
        maxItems = requested === undefined ? 4096 : requested;
        if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 16384) fail('invalid-options');
      } catch { if (s.reason) fail(s.reason); fail('invalid-options'); }
      currentInventory();
      // Own the actual queued lock promise; logical cancellation must not release its reservation.
      const result = await deps.locked<FactInventoryResult>(async () => {
        currentInventory(); scope.check();
        const input = deps.snapshot()!, access = deps.keyAccessRevision(), record = input.ledger.record;
        const child = record.children.some(member => member.pubkey === deps.person);
        const audience = new Set([...s.policy.tiers].filter(tier => {
          const place = tierIn(record, tier)!;
          return child && !['own', 'keepers', 'private', 'family'].includes(place.name);
        }));
        const pinned = (): void => {
          if (s.reason) fail(s.reason);
          if (!fence || fence.retired) fail('stale-scope');
          scope.check();
          if (state !== s || deps.snapshot() !== input || deps.keyAccessRevision() !== access) { stop(s, 'stale-scope'); fail('stale-scope'); }
          if (s.reason) fail(s.reason);
          if (fence.retired) fail('stale-scope');
        };
        const guard: FiniteReceiveGuard = {
          scope, accepts: () => false,
          assertCurrent() { currentInventory(); pinned(); },
          trackRead<T>(start: () => Promise<T>): Promise<T> {
            guard.assertCurrent();
            let raw: Promise<T>; try { raw = Promise.resolve(start()); } catch (error) { raw = Promise.reject(error); }
            const observed = raw.finally(() => { pending.delete(observed); });
            pending.add(observed); void observed.catch(() => {}); return observed;
          },
        };
        let after: FactMetadataKey | null = null, revision: number | undefined, scanned = 0;
        const copies = new Map<string, string>(), points = new Map<string, FactInventoryPoint>(), skipped = new Set<string>();
        const compare = (a: FactMetadataKey, b: FactMetadataKey): number => a.source < b.source ? -1 : a.source > b.source ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        do {
          guard.assertCurrent();
          const raw = await scope.wait(() => guard.trackRead(() => deps.factMetadataPage({ ...(after ? { after } : {}), limit: 256 }, guard)));
          guard.assertCurrent();
          if (!raw || typeof raw !== 'object' || Object.keys(raw).some(key => !['rows', 'after', 'revision'].includes(key))) fail('storage-error');
          const { rows, after: next, revision: pageRevision } = raw;
          const actualRevision = checkedFactRevision(pageRevision);
          if (revision !== undefined && revision !== actualRevision) fail('storage-error');
          revision = actualRevision;
          if (!Array.isArray(rows)) fail('storage-error');
          const length = rows.length;
          if (!Number.isSafeInteger(length) || length < 0 || length > 256) fail('storage-error');
          let last: FactMetadataKey | null = after;
          for (let index = 0; index < length; index++) {
            pinned();
            const value = rows[index];
            if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['source', 'id', 'author', 'tierId', 'createdAt', 'epochId', 'header', 'barred'].includes(key))) fail('storage-error');
            const { source, id, author, tierId, createdAt, epochId, header, barred } = value;
            const row = checkedFactMetadata({ source, id, author, tierId, createdAt, epochId, header });
            if (typeof barred !== 'boolean' || last && compare(last, row) >= 0) fail('storage-error');
            last = { source: row.source, id: row.id };
            if (++scanned > 65536) fail('scope-too-large');
            const identity = JSON.stringify([author, tierId, createdAt, epochId, header, barred]);
            const prior = copies.get(id);
            if (prior !== undefined && prior !== identity) fail('storage-error');
            copies.set(id, identity);
            if (barred || !s.policy.authors.has(author) || !s.policy.tiers.has(tierId) || s.policy.ids !== null && !s.policy.ids.has(id)) continue;
            if (audience.has(tierId)) {
              if (header !== 'known' || epochId === null) continue;
              pinned();
              const readable = deps.canReadEpoch(tierId, epochId);
              pinned();
              if (!readable) continue;
            } else if (readership(record, deps.person, tierId) !== 'reads') continue;
            if (s.options.since !== undefined && createdAt < s.options.since || s.options.until !== undefined && createdAt > s.options.until) continue;
            // Spec 05 §3: one signed fact with a time NIP-77 cannot carry never stops the comparison of the others.
            if (!Number.isSafeInteger(createdAt) || createdAt < 0) { skipped.add(id); continue; }
            if (!points.has(id)) {
              if (points.size >= maxItems) fail('scope-too-large');
              points.set(id, { createdAt, id });
            }
          }
          if (next !== null) {
            if (!next || typeof next !== 'object' || Object.keys(next).some(key => key !== 'source' && key !== 'id')) fail('storage-error');
            const { source, id } = next;
            if (!length || !last || source !== last.source || id !== last.id) fail('storage-error');
            after = { source, id };
          } else after = null;
          guard.assertCurrent();
          if (scanned === 65536 && after !== null) fail('scope-too-large');
        } while (after !== null);
        const sorted = [...points.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const { endpoint, filter } = s.policy.query;
        const result = deepFreeze({ signal: fence!.controller.signal, scope: { endpoint, filter: { kinds: [4460] as const, authors: [...filter.authors], '#v': [...filter['#v']],
          ...(filter.ids === undefined ? {} : { ids: [...filter.ids] }),
          ...(filter.since === undefined ? {} : { since: filter.since }), ...(filter.until === undefined ? {} : { until: filter.until }) } }, points: sorted, revision: revision! });
        const finalRevision = await scope.wait(() => guard.trackRead(() => deps.factMetadataRevision(guard)));
        guard.assertCurrent();
        if (checkedFactRevision(finalRevision) !== revision) fail('storage-error');
        fence!.skipped = skipped;
        return { kind: 'ready', inventory: result };
      });
      currentInventory(); scope.check();
      if (result.kind === 'ready') fence.captured = true;
      return result;
    } catch (error) {
      const reason = s.reason ?? (fence?.retired ? 'stale-scope' : error instanceof Refused ? error.reason : 'storage-error');
      return { kind: 'refused', reason };
    } finally {
      scope.cancel();
      while (pending.size) await Promise.allSettled([...pending]);
      s.physical = false;
      if (state === s && s.reason && !s.reconciliation && !s.selection) state = null;
    }
  }
  function reconcile(s:State,input:FactReconciliationOptions={}):Promise<FactReconciliationResult>{
    if(s.physical||s.reconciliation||s.selection||parked===s)return Promise.resolve({kind:'refused',reason:'busy'});
    if(s.reason||state!==s)return Promise.resolve({kind:'refused',reason:s.reason??'stale-scope'});
    let fence=s.inventoryFence;
    if(!fence||fence.retired)s.inventoryFence=fence={controller:new AbortController(),retired:false,captured:false,skipped:new Set()};
    const generation=fence,holder:ReconciliationOwner={fence:generation,retire:()=>{}};s.reconciliation=holder;
    const current=():void=>{if(s.reconciliation!==holder)fail('stale-scope');assertCurrent(s);if(generation.retired||s.inventoryFence!==generation)fail('stale-scope');};
    const owned=createOwnedFactReconciliation({
      current,
      async capture(){
        let options:ReturnType<typeof captureFactReconciliationOptions>=null;
        const result=await inventory(s,{},()=>{current();options=captureFactReconciliationOptions(input,current);if(!options)fail('invalid-options');return{maxItems:options.maxItems};},generation);
        return result.kind==='ready'?{...result,options:options!,skipped:generation.skipped}:result;
      },
      reason(error){return s.reason??(generation.retired?'stale-scope':error instanceof Refused?error.reason:'storage-error');},
      release(){if(s.reconciliation===holder)s.reconciliation=null;if(state===s&&s.reason&&!s.physical&&!s.reconciliation&&!s.selection)state=null;},
    });
    holder.retire=owned.retire;return owned.result;
  }
  function select(s: State, input: readonly string[]): Promise<FactCandidateSelectionResult> {
    if (s.physical || s.reconciliation || s.selection || parked === s) return Promise.resolve({ kind: 'refused', reason: 'busy' });
    if (s.reason || state !== s) return Promise.resolve({ kind: 'refused', reason: s.reason ?? 'stale-scope' });
    const generation = s.inventoryFence;
    if (!generation || generation.retired || !generation.captured) return Promise.resolve({ kind: 'refused', reason: 'stale-scope' });
    const holder: SelectionOwner = { fence: generation, ids: null, reason: null, current: () => {}, retire: () => {} };
    s.selection = holder; // Own the exact existing cut before caller inspection.
    const current = (): void => {
      if (holder.reason) fail(holder.reason);
      if (s.selection !== holder || generation.retired || s.inventoryFence !== generation || !generation.captured) fail('stale-scope');
      assertCurrent(s);
      if (holder.reason) fail(holder.reason);
      if (s.selection !== holder || generation.retired || s.inventoryFence !== generation) fail('stale-scope');
    };
    holder.current = current;
    const owned = createOwnedCandidateSelection({
      current,
      capture() {
        let requested: readonly string[];
        try { requested = captureCandidateIds(input, current); }
        catch { current(); fail('invalid-options'); }
        current();
        const ids = requested.filter(id => s.policy.ids === null || s.policy.ids.has(id));
        if (!ids.length) fail('nothing-to-query');
        const remaining = s.options.limit - s.progress.attempted;
        if (remaining < 1) { stop(s, 'budget-exhausted'); fail('budget-exhausted'); }
        const query: FiniteFactQuery = deepFreeze({ endpoint: s.policy.query.endpoint,
          filter: { ...s.policy.query.filter, ids, limit: remaining } });
        if (utf8(JSON.stringify(['REQ', 'x'.repeat(64), query.filter])).length > FINITE_RECEIVE_MAX_QUERY_BYTES) fail('scope-too-large');
        current(); holder.ids = new Set(ids); return query;
      },
      ingest: (wire, signal) => ingest(s, wire, holder, signal),
      progress: () => progress(s),
      reason: error => s.reason ?? holder.reason ?? (generation.retired ? 'stale-scope' : error instanceof Refused ? error.reason : 'storage-error'),
      retiring(reason) { holder.reason ??= reason; },
      release() {
        holder.ids = null;
        if (s.selection === holder) s.selection = null;
        if (state === s && s.reason && !s.physical && !s.reconciliation && !s.selection) state = null;
      },
    });
    holder.retire = reason => { if (holder.reason) return; holder.reason = reason; owned.retire(reason); };
    return owned.result;
  }
  async function ingest(s: State, wire: string, selection?: SelectionOwner, signal?: AbortSignal): Promise<FiniteFactIngressResult> {
    if (s.physical || s.reconciliation || (selection ? s.selection !== selection : s.selection !== null) || parked === s) return refuses(s, 'busy');
    if (state !== s) return refuses(s, s.reason ?? 'stale-scope');
    // Admission precedes every callback, including injected endpoint normalization.
    s.physical = true;
    const scope = new OpeningScope(signal ?? s.controller.signal);
    const current = (): void => { if (selection) selection.current(); else assertCurrent(s); };
    const pending = new Set<Promise<unknown>>();
    try {
      current();
      if (s.progress.attempted >= s.options.limit) { stop(s, 'budget-exhausted'); return refuses(s, 'budget-exhausted'); }
      s.progress.attempted++;
      if (typeof wire !== 'string' || wire.length > FINITE_RECEIVE_MAX_WIRE_BYTES) { s.progress.dropped++; stop(s, 'invalid-input'); return refuses(s, 'invalid-input'); }
      const bytes = utf8(wire), size = bytes.length; bytes.fill(0);
      if (size > FINITE_RECEIVE_MAX_WIRE_BYTES) { s.progress.dropped++; stop(s, 'invalid-input'); return refuses(s, 'invalid-input'); }
      if (s.progress.attemptedBytes + size > FINITE_RECEIVE_MAX_BYTES) { stop(s, 'budget-exhausted'); return refuses(s, 'budget-exhausted'); }
      s.progress.attemptedBytes += size;
      const raw = parseWire(wire);
      const result = await deps.locked(async () => {
        current(); scope.check();
        let input = deps.snapshot();
        const guard: FiniteReceiveGuard = {
          scope,
          trackRead<T>(start: () => Promise<T>): Promise<T> {
            guard.assertCurrent();
            let raw: Promise<T>; try { raw = Promise.resolve(start()); } catch (error) { raw = Promise.reject(error); }
            const observed = raw.finally(() => { pending.delete(observed); });
            pending.add(observed); void observed.catch(() => {}); return observed;
          },
          assertCurrent() { current(); scope.check(); if (deps.snapshot() !== input) { stop(s, 'stale-scope'); fail('stale-scope'); } },
          afterAdopt() { input = deps.snapshot(); },
          accepts(event) {
            guard.assertCurrent();
            const tags = readFactTags(event);
            if (event.kind !== 4460 || !Number.isSafeInteger(event.created_at) || event.created_at < 0 || !tags
              || s.policy.ids !== null && !s.policy.ids.has(event.id)
              || selection !== undefined && !selection.ids?.has(event.id)
              || !s.policy.authors.has(event.pubkey) || !s.policy.tiers.has(tags.tierId)
              || s.options.since !== undefined && event.created_at < s.options.since || s.options.until !== undefined && event.created_at > s.options.until) return false;
            const snap = deps.snapshot()!, place = tierIn(snap.ledger.record, tags.tierId);
            if (!place) return false;
            if (snap.ledger.record.children.some((child) => child.pubkey === deps.person) && !['own', 'keepers', 'private', 'family'].includes(place.name)) {
              try { const epoch = readFactHeader(event.content).epochId; return readership(snap.ledger.record, deps.person, tags.tierId, epoch,
                { person: deps.person, keyAccessRevision: deps.keyAccessRevision(), canReadEpoch: deps.canReadEpoch }) === 'reads'; }
              catch { return false; }
            }
            return readership(snap.ledger.record, deps.person, tags.tierId) === 'reads';
          },
        };
        // This executor observes dispatched commits rather than racing them against logical cancellation.
        return deps.receive(raw, guard);
      });
      s.progress.admitted += result.admitted; s.progress.dropped += result.dropped;
      let changed = s.reason !== null;
      if (!changed) { try { current(); } catch { changed = true; if (!selection?.reason) stop(s, 'stale-scope'); } }
      const exhausted = s.progress.attempted >= s.options.limit;
      if (exhausted && !changed) stop(s, 'budget-exhausted');
      return { kind: 'processed', ...result, scope: changed ? 'changed' : exhausted ? 'exhausted' : 'live', progress: progress(s) };
    } catch (error) {
      const reason = s.reason ?? selection?.reason ?? (error instanceof Refused ? error.reason : 'storage-error');
      if (reason !== 'storage-error' && !selection?.reason) stop(s, reason);
      return refuses(s, reason);
    } finally {
      // Queued lock ownership and dispatched commits remain physically observed; only guarded reads race abort.
      scope.cancel();
      while (pending.size) await Promise.allSettled([...pending]);
      s.physical = false;
      if (state === s && s.reason && !s.reconciliation && !s.selection) state = null;
    }
  }
  /** Give up the admission while waiting on the network; false (and still admitted) when it cannot (stopped, mid-ingest or -capture, or another is parked). */
  function park(s: State): boolean {
    if (s.reason || state !== s || s.physical || parked !== null) return false;
    state = null; parked = s;
    return true;
  }
  /** Take the admission back, only while it is free; checked under the lock as an open is. 'busy' while another holds it (callers wait and retry). */
  async function resume(s: State): Promise<FiniteFactResumeResult> {
    if (s.reason) return { kind: 'refused', reason: s.reason };
    if (state === s) return { kind: 'ready' };
    if (parked !== s) return { kind: 'refused', reason: 'stale-scope' };
    if (state !== null || creating) return { kind: 'refused', reason: 'busy' };
    parked = null; state = s; s.physical = true;
    try {
      try { await deps.locked(async () => { assertCurrent(s); }); }
      catch (error) { if (!s.reason) stop(s, error instanceof Refused ? error.reason : 'storage-error'); }
    } finally { s.physical = false; if (state === s && s.reason && !s.reconciliation && !s.selection) state = null; }
    if (s.reason) return { kind: 'refused', reason: s.reason };
    try { assertCurrent(s); } catch { return { kind: 'refused', reason: s.reason ?? 'stale-scope' }; }
    return { kind: 'ready' };
  }
  const held = (): State[] => [state, parked].filter((s): s is State => s !== null);
  return {
    async open(input) {
      if (state || creating) return { kind: 'refused', reason: 'busy' };
      creating = true;
      let s: State | null = null;
      try {
        const { relayIndex = 0, limit = FINITE_RECEIVE_DEFAULT_LIMIT, since, until, ids, authors, counters, signal, repair } = captureFiniteFactOptions(input);
        if (!Number.isSafeInteger(relayIndex) || relayIndex < 0 || relayIndex > 31 || !Number.isSafeInteger(limit) || limit < 1 || limit > FINITE_RECEIVE_MAX_ATTEMPTS
          || since !== undefined && (!Number.isSafeInteger(since) || since < 0) || until !== undefined && (!Number.isSafeInteger(until) || until < 0)
          || since !== undefined && until !== undefined && since > until || repair !== undefined && repair !== true) fail('invalid-options');
        const options: Options = { relayIndex, limit, ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }), ...(ids === undefined ? {} : { ids }), ...(authors === undefined ? {} : { authors }), ...(counters ? { counters } : {}), ...(signal ? { signal } : {}), ...(repair ? { repair } : {}) };
        const expected = policy(options);
        s = { selection: null, reconciliation:null, inventoryFence: null, controller: new AbortController(), options, policy: expected, progress: { attempted: 0, attemptedBytes: 0, admitted: 0, dropped: 0 }, reason: null, physical: false }; state = s;
        const captured = s;
        if (signal !== undefined) {
          try {
            const add = signal.addEventListener, remove = signal.removeEventListener;
            if (typeof signal.aborted !== 'boolean' || typeof add !== 'function' || typeof remove !== 'function') fail('invalid-options');
            const abort = (): void => stop(captured, 'cancelled'); captured.detach = () => remove.call(signal, 'abort', abort);
            add.call(signal, 'abort', abort, { once: true }); if (signal.aborted) abort();
          } catch { fail('invalid-options'); }
        }
        captured.physical = true;
        try {
          try { await deps.locked(async () => { assertCurrent(captured); }); }
          catch (error) { if (error instanceof Refused) throw error; fail('storage-error'); }
        }
        finally { captured.physical = false; if (state === captured && captured.reason && !captured.selection) state = null; }
        assertCurrent(captured);
        const operation: FiniteFactReceive = Object.freeze({ query: expected.query, signal: captured.controller.signal,
          ingest: (wire: string) => ingest(captured, wire), park: () => park(captured), resume: () => resume(captured), inventory: (options?: FactInventoryOptions) => captured.reconciliation||captured.selection?Promise.resolve<FactInventoryResult>({kind:'refused',reason:'busy'}):inventory(captured, options), reconcile:(options?:FactReconciliationOptions)=>reconcile(captured,options), select: (ids: readonly string[]) => select(captured, ids), cancel: () => stop(captured, 'cancelled') });
        return { kind: 'ready', operation };
      } catch (error) {
        const reason = s?.reason ?? (error instanceof Refused ? error.reason : 'invalid-options'); if (s) stop(s, reason);
        return { kind: 'refused', reason };
      } finally { creating = false; }
    },
    revalidate() { for (const s of held()) { if (s.reason) continue; try { assertCurrent(s); } catch (error) { stop(s, error instanceof Refused ? error.reason : 'stale-scope'); } } },
    refresh() { for (const s of held()) stop(s, 'stale-scope'); },
    retireInventory() { for (const s of held()) retireInventory(s, 'stale-scope'); },
    close() { for (const s of held()) stop(s, 'closed'); },
  };
}
