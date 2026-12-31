import { equalBytes, fromHex, toHex } from '../bytes';
import type { KeptRemoval } from '../bindings/kept-removals';
import { listedDevice, provedRemoved, removedHere } from '../bindings/signer-only';
import { readFactHeader } from '../crypto/fact-cipher';
import type { VerifiedEvent } from '../events/event';
import { type DeviceKey, readFactTags } from '../events/fact-event';
import { openFact } from '../events/seal';
import type { KeyRing } from '../keys/keyring';
import { epochBringersName, readBringers, type EpochBringers } from '../keys/epoch-bringers';
import { holdMessage, writeBringers } from '../keys/epoch-bringers-note';
import { keepOwnKeys } from '../keys/epoch-own-keep';
import { epochSetName } from '../keys/epoch-set';
import { configsKey } from '../keys/vault-configs';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { KeyStore } from '../ports';
import type { DeletedRow, EventRow, Store } from '../store/store';
import { compareEpochCandidates, EpochKeyRivalError, epochsToDrop, mergedEpochCapsule, type ComparedEpochs } from './device-epoch-capsule';
import { giveWayRule } from './device-epoch-give-way';
import { DeviceEpochEnvelopeError, openDeviceEpochEnvelope } from './device-epoch-envelope';
import type { AcceptDeviceEpochEnvelopeOptions, AcceptDeviceEpochEnvelopeResult, DeviceEpochEnvelopeRefusal } from './device-epoch-envelope-types';
import { checkEpochRetention, type EpochHeld, inspectEpochHeld } from './device-epoch-held';
import { checkEpochRefold, DeviceEpochProofHold, epochEnvelopeScope, epochRecipient, proveDeviceEpoch } from './device-epoch-proof';
import { settleDeviceEpoch } from './device-epoch-settle';
import { EpochConfigurationHold } from './epoch-trial';
import { EpochProtectedReads, freshEpochBaseline, type EpochKeyPrimitives } from './device-epoch-state';
import { openDeviceWrapSender } from './device-wrap-sender';
import type { SessionWorkGuard } from './session-work-guard';

type Rows = Awaited<ReturnType<Store['readAll']>>;
export interface DeviceEpochReceiveDeps {
  scope: OpeningScope; device: DeviceKey; person: string; keyStore: KeyStore; keyPrimitives: EpochKeyPrimitives;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; keyAccessRevision(): string;
  ring(): KeyRing | null; configs(): ReadonlyMap<string, unknown>; nowSeconds(): number;
  locked<T>(fn: () => Promise<T>, guard: SessionWorkGuard): Promise<T>;
  rows(guard: SessionWorkGuard): Promise<Rows>; barriers(guard: SessionWorkGuard): Promise<DeletedRow[]>;
  retain(outer: EventRow, guard: SessionWorkGuard): Promise<void>;
  /** Advance and follow this invocation's revision before invoking any revocation callback. */
  accepted(follow: (revision: string) => void, replaced: { tier: string; epochs: ReadonlySet<string> }): void;
  refold(guard: SessionWorkGuard): Promise<void>;
  /** Told of the identity removals the trial was judged with, those the delivered keys opened among them. */
  removals?(found: readonly KeptRemoval[]): void;
}
function fail(reason: DeviceEpochEnvelopeRefusal): never { throw new DeviceEpochEnvelopeError(reason); }
/** A bound this device's own state is past, told apart from a delivery that is too large itself. */
async function ownBound<T>(run: () => T | Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { if (error instanceof DeviceEpochEnvelopeError && error.reason === 'scope-too-large') fail('store-too-large'); throw error; }
}
/** Those of the keys that open something this device wrote. */
function ownNeeds(facts: readonly VerifiedEvent[], self: string, tier: string, keys: readonly [string, string][]): [string, string][] {
  const own = facts.filter(event => event.pubkey === self && readFactTags(event)?.tierId === tier), epochOf = new Map<VerifiedEvent, string>();
  for (const event of own) try { epochOf.set(event, readFactHeader(event.content).epochId); } catch { /* not a fact any key opens */ }
  return keys.filter(([epoch, key]) => own.some(event => epochOf.get(event) === epoch && openFact(event, () => fromHex(key, 32)).ok));
}
function wipe(bytes: Uint8Array | null): void {
  try { if (bytes instanceof Uint8Array) Uint8Array.prototype.fill.call(bytes, 0); } catch { /* a detached provider buffer has no addressable bytes */ }
}

/** One physical session reservation; the writer callback owns actual put/readback/cleanup continuously. */
export async function receiveDeviceEpoch(wire: string, options: AcceptDeviceEpochEnvelopeOptions, deps: DeviceEpochReceiveDeps): Promise<AcceptDeviceEpochEnvelopeResult> {
  const { scope } = deps, pending = new Set<Promise<unknown>>(), work = new OpeningScope(scope.signal);
  scope.defer(() => work.cancel());
  let callerAborted = false, remove = (): void => {}, confirmed = false, added = 0;
  let pinned: Snapshot | null = null, recipientBinding: string | null = null, readFailure = false;
  let access = deps.keyAccessRevision(), configuration = configsKey(deps.configs()), settled: string | null = null;
  const base = (): Snapshot => {
    if (!deps.open()) fail('closed');
    if (!deps.writable()) fail('not-writer');
    if (callerAborted) fail('cancelled');
    if (scope.signal.aborted || deps.keyAccessRevision() !== access) fail('stale-record');
    if (readFailure) fail('storage-error');
    const snap = deps.snapshot(); if (!snap) fail('no-family');
    if (snap.ledger.record.eventId !== options.expectedRecord || pinned && snap !== pinned || configsKey(deps.configs()) !== configuration) fail('stale-record');
    const recipient = epochRecipient(snap, deps.person, deps.device.pubkey);
    if (recipientBinding !== null && recipient.bindingFactId !== recipientBinding) fail('recipient-not-bound');
    return snap;
  };
  const guard: SessionWorkGuard = {
    scope, assertCurrent() { base(); },
    trackRead<T>(start: () => Promise<T>): Promise<T> {
      base(); let raw: Promise<T>; try { raw = Promise.resolve(start()); } catch (error) { raw = Promise.reject(error); }
      const observed = raw.catch(error => { readFailure = true; throw error; }).finally(() => { pending.delete(observed); });
      pending.add(observed); void observed.catch(() => {}); return observed;
    },
    // The refold was checked against the proof's configurations before it was adopted, so from here on those are the ones that must stay.
    afterAdopt() { pinned = deps.snapshot(); if (settled !== null) configuration = settled; },
    caches: { verify: new Set(), open: new Map() },
  };
  scope.defer(() => { guard.caches!.verify.clear(); guard.caches!.open.clear(); });
  const detach = (): void => { const off = remove; remove = () => {}; try { off(); } catch { /* caller cleanup cannot retain authority */ } };
  const accepted = (refold: 'ready' | 'pending'): AcceptDeviceEpochEnvelopeResult => ({ kind: 'accepted', added, refold });
  try {
    base(); const signal = options.signal;
    if (signal !== undefined) {
      try {
        const add = signal.addEventListener, off = signal.removeEventListener; base();
        if (typeof add !== 'function' || typeof off !== 'function' || typeof signal.aborted !== 'boolean') fail('invalid-options');
        const abort = (): void => { callerAborted = true; scope.cancel(); };
        remove = () => off.call(signal, 'abort', abort);
        add.call(signal, 'abort', abort, { once: true }); if (signal.aborted) abort();
      } catch (error) { if (error instanceof DeviceEpochEnvelopeError) throw error; fail('invalid-options'); }
    }
    base(); const envelope = openDeviceEpochEnvelope(wire, deps.device, work); base();
    const locked = deps.locked; base();
    const result = await locked.call(deps, async (): Promise<AcceptDeviceEpochEnvelopeResult> => {
      let reads: EpochProtectedReads | null = null, prior: Uint8Array | null = null, intended: Uint8Array | null = null;
      try {
        const frozen = base(); pinned = frozen;
        const actual = deps.ring(); if (!actual) fail('invalid-local-state');
        const { recipient, context } = epochEnvelopeScope({ snapshot: frozen, person: deps.person, device: deps.device.pubkey, envelope, tierIndex: actual.tierIndex });
        recipientBinding = recipient.bindingFactId;
        const rows = await scope.wait(() => guard.trackRead(() => deps.rows(guard))); base();
        // Null: this device's own store is past what a proof takes in (05 §6). That is said only once the message turns out to bring something new.
        let held: EpochHeld | null = null;
        try { held = inspectEpochHeld(rows, guard.assertCurrent); } catch (error) { if (!(error instanceof DeviceEpochEnvelopeError) || error.reason !== 'scope-too-large') throw error; }
        base();
        const barriers = await scope.wait(() => guard.trackRead(() => deps.barriers(guard))); base();
        if (barriers.some(row => row.type === 'event' && (row.id === envelope.outer.id || row.id === envelope.inner.id || frozen.records.some(record => record.eventId === row.id)))) fail('barred');
        const queued = new Set(rows.outbox.flatMap(row => row.type === 'event' ? [row.ref] : []));
        /** The source's sender test (02 §3): a wrap counts only if this device queued it or a listed device with an uncut binding sent it. */
        const mustKeep = (row: { id: string; wire: string }): boolean => {
          if (queued.has(row.id)) return true;
          const opened = openDeviceWrapSender(row.wire, deps.device, work, guard.assertCurrent);
          if (!opened) return false;
          const binding = frozen.ledger.devices.get(opened.sender);
          return !!binding && !removedHere(frozen.ledger, opened.sender) && listedDevice(frozen.ledger.record, binding.person, opened.sender) && opened.sealSigned();
        };
        const retain = async (proved: boolean): Promise<void> => {
          if (held === null || held.known.has(envelope.outer.id)) return;
          if (!proved) checkEpochRetention(held, { id: envelope.outer.id, wire: envelope.wire }, mustKeep);
          const now = deps.nowSeconds(); base(); if (!Number.isFinite(now)) fail('storage-error');
          await deps.retain({ id: envelope.outer.id, wire: envelope.wire, kind: 1059, author: envelope.outer.pubkey, v: null, c: null, authored: false, storedAt: now }, guard); base();
        };
        // A device the accepted record lists for nobody has nothing compared or stored (04 §5): its delivery is kept, and tried again when the record or what is bound changes. (Whose device it
        // is, is proved below, and the listing with it.)
        const { devices } = frozen.ledger.record;
        if (!provedRemoved(frozen.ledger, envelope.sender) && !Object.keys(devices).some(person => listedDevice(frozen.ledger.record, person, envelope.sender))) {
          await retain(false); return { kind: 'held', reason: 'missing-proof' };
        }
        reads = new EpochProtectedReads(deps.keyStore, work, guard.assertCurrent);
        const kept = await reads.get(epochBringersName(envelope.tierId)); base();
        const known = readBringers(kept); wipe(kept);
        const rule = giveWayRule({ snapshot: frozen, sender: envelope.sender, context, known });
        /** Stores who brought each key and what is held, when that changed. */
        const note = async (next: EpochBringers): Promise<void> => {
          if (JSON.stringify([next.from, next.held]) === JSON.stringify([known.from, known.held])) return;
          const bytes = writeBringers(next), target = deps.keyStore, put = target.put; base();
          try { await put.call(target, epochBringersName(envelope.tierId), bytes); } catch { fail('storage-error'); } finally { wipe(bytes); }
          base();
        };
        /** Named, so that it is found again after a reopening: beside a different key, or laid by because of who sent it (04 §5). */
        const keep = async (beside: boolean): Promise<void> => { await retain(false); await note(holdMessage(known, { id: envelope.outer.id, device: envelope.sender, beside }, rule.counts)); };
        // From a device removed here by a removal that can be told from its binding: nothing in it is compared or tried. It is offered again when that no longer stands, so nothing is final.
        if (rule.sender === 'removed') {
          // Where the store has no room for it, it isn't kept: it never says that this device's own store is what is wrong.
          try { await keep(false); } catch (error) { base(); if (!(error instanceof DeviceEpochEnvelopeError) || error.reason !== 'scope-too-large') throw error; }
          return { kind: 'held', reason: 'sender-removed' };
        }
        const vaultConfigs = deps.configs(), currentReads = reads,
          load = (configs: ReadonlyMap<string, unknown>) => freshEpochBaseline({ keyPrimitives: deps.keyPrimitives, reads: currentReads, actual, record: frozen.ledger.record, records: frozen.records, vaultConfigs: configs, person: deps.person, scope: work }),
          baseline = await ownBound(() => load(vaultConfigs)); base();
        let compared: ComparedEpochs;
        try { compared = await compareEpochCandidates({ keyPrimitives: deps.keyPrimitives, envelope, context, baseline, reads, scope: work, givesWay: rule.givesWay }); }
        catch (error) {
          base();
          // The message stays until one of the two devices is removed.
          if (!(error instanceof EpochKeyRivalError)) throw error;
          await keep(true);
          return { kind: 'held', reason: 'key-conflict' };
        }
        prior = compared.prior; added = compared.added; base();
        if (held === null) {
          if (added > 0) fail('store-too-large');
          // Every key in it is here already, so there is nothing to say and nothing to prove but who sent it. A device that counts by what is accepted here stands behind those keys from now on; another's is tried again later.
          if (rule.sender !== 'counts') return { kind: 'held', reason: 'missing-proof' };
          await note({ from: rule.bringers(envelope.keys, toHex), held: known.held.filter(value => value.id !== envelope.outer.id) }); confirmed = true;
          await deps.refold(guard); base(); return accepted('ready');
        }
        const trial = { snapshot: frozen, events: held.facts, barriers, person: deps.person, device: deps.device.pubkey, envelope,
          tierIndex: actual.tierIndex, caches: guard.caches!, scope: work, removals: (found: readonly KeptRemoval[]) => deps.removals?.(found) };
        let proof;
        try {
          try { proof = proveDeviceEpoch({ ...trial, baseline: baseline.keyFor, vaultConfigs }); }
          catch (error) {
            baseline.check(); base();
            if (!(error instanceof EpochConfigurationHold)) throw error;
            proof = await settleDeviceEpoch({ trial, context, reads: currentReads, keyPrimitives: deps.keyPrimitives, accepted: vaultConfigs, baseline, load, givesWay: rule.givesWay, check: () => { base(); } });
          }
        } catch (error) {
          base();
          // A listed device whose binding can't be read here was tried (04 §5). Where that doesn't show it live, its message is laid by too, and offered again when that may have changed.
          const unread = !frozen.ledger.devices.has(envelope.sender) || frozen.ledger.conflicts.has(envelope.sender), unshown = unread && error instanceof DeviceEpochEnvelopeError && error.reason === 'sender-not-bound';
          if (!(error instanceof DeviceEpochProofHold) && !unshown) throw error;
          await keep(false); return { kind: 'held', reason: error instanceof DeviceEpochProofHold ? error.reason : 'missing-proof' };
        }
        baseline.check(); base(); settled = configsKey(proof.vaultConfigs);
        guard.checkCandidate = (candidate, barriers) => {
          base(); checkEpochRefold({ frozen, candidate, proof, person: deps.person, device: deps.device.pubkey, envelope,
            barriers, caches: guard.caches!, scope: work });
        };
        // Where the set has no room the soft keys go first (04 §5): soft before this delivery and after it, and never the one that shows whose device this is.
        const mine = frozen.ledger.facts.get(recipient.bindingFactId)?.epochId, settledRule = giveWayRule({ snapshot: { ...frozen, ledger: proof.ledger }, sender: envelope.sender, context, known });
        const dropped = new Set(epochsToDrop(compared.previous, envelope.keys, keys => { const still = new Set(settledRule.firstToGo(keys)); return rule.firstToGo(keys).filter(epoch => still.has(epoch) && epoch !== mine); }));
        const noted: EpochBringers = { from: Object.fromEntries(Object.entries(rule.bringers(envelope.keys, toHex)).filter(([epoch]) => !dropped.has(epoch))), held: known.held.filter(value => value.id !== envelope.outer.id) };
        // A key that goes stays for what this device wrote itself, where that opens with nothing else (04 §5). Before anything else is written, so no stop in between loses it.
        const going = [...compared.replaced.map((epoch): [string, string] => [epoch, compared.stored.get(epoch)!]), ...[...dropped].map((epoch): [string, string] => [epoch, compared.previous!.epochs[epoch]!])];
        const needed = going.length ? await ownBound(() => ownNeeds(held.facts, deps.device.pubkey, envelope.tierId, going)) : []; base();
        if (needed.length) { try { await keepOwnKeys(deps.keyStore, envelope.tierId, needed); } catch { fail('storage-error'); } base(); }
        if (added > 0) {
          intended = await ownBound(() => mergedEpochCapsule({ previous: compared.previous, context, envelope, drop: dropped, receipt: { record: frozen.ledger.record.eventId,
            recipientBinding: recipient.bindingFactId, senderBinding: proof.source.bindingFactId, sender: envelope.sender, outer: envelope.outer.id } })); base();
          await retain(true); baseline.check(); base();
          // While a key is replaced the message stays named as held, so that a stop between these writes loses nothing: the next time it is offered it adds nothing, and is let go. Once all of it is done it is let go below. A row from the
          // set-up goes before the set is stored, since no key ring loads while the two differ.
          await note(compared.replaced.length ? holdMessage(noted, { id: envelope.outer.id, device: envelope.sender, beside: true }, rule.counts) : noted);
          for (const epoch of compared.rows) {
            const target = deps.keyStore, del = target.delete; base();
            try { await del.call(target, deps.keyPrimitives.epochKeyName(envelope.tierId, epoch)); } catch { fail('storage-error'); }
            base();
          }
          const target = deps.keyStore, put = target.put; base();
          try {
            try {
              // No scope ownership/abort race: the provider may keep this exact input until actual settlement.
              await put.call(target, epochSetName(envelope.tierId), intended); confirmed = true;
            } catch {
              // Readback is a fresh physical read, never the preflight snapshot cache. Closed/locked context is uncertain.
              let observed: Uint8Array | null = null;
              try {
                if (!deps.open()) return { kind: 'uncertain', reason: 'installation' };
                const get = target.get; if (!deps.open()) return { kind: 'uncertain', reason: 'installation' };
                observed = await get.call(target, epochSetName(envelope.tierId));
                if (observed !== null && !(observed instanceof Uint8Array)) return { kind: 'uncertain', reason: 'installation' };
                if (observed !== null && equalBytes(observed, intended)) confirmed = true;
                else if (observed === null && prior === null || observed !== null && prior !== null && equalBytes(observed, prior)) return { kind: 'refused', reason: 'storage-error' };
                else return { kind: 'uncertain', reason: 'installation' };
              } catch { return { kind: 'uncertain', reason: 'installation' }; }
              finally { wipe(observed); }
            }
          } finally { wipe(intended); intended = null; wipe(prior); prior = null; }
        } else {
          // Current proof and strict conflicts establish tuple replay of already durable accepted knowledge.
          await note(noted); base(); confirmed = true;
        }
        // A confirmed protected prefix survives every later cancellation, close, callback and refold error.
        try {
          // A replay (nothing added) changes no key access: bumping the revision would restart the live lane, which re-reads the same wrap. The refold still runs, so a failed one is repaired.
          if (added > 0) deps.accepted(revision => { access = revision; }, { tier: envelope.tierId, epochs: new Set([...compared.replaced, ...dropped]) });
          base();
          await deps.refold(guard); base();
          if (compared.replaced.length) await note(noted).catch(() => {});
          return accepted('ready');
        } catch { return accepted('pending'); }
      } catch (error) {
        if (confirmed) return accepted('pending');
        // Classify before normal retirement cancels the scope, so cleanup cannot manufacture stale-record.
        const reason: DeviceEpochEnvelopeRefusal = !deps.open() ? 'closed' : callerAborted ? 'cancelled' : scope.signal.aborted ? 'stale-record'
          : error instanceof DeviceEpochEnvelopeError ? error.reason : 'storage-error';
        throw new DeviceEpochEnvelopeError(reason);
      } finally {
        work.cancel();
        // Keep the same writer callback alive through every already-dispatched protected read and input cleanup.
        await reads?.drain(); while (pending.size) await Promise.allSettled([...pending]);
        wipe(intended); wipe(prior);
      }
    }, guard) as AcceptDeviceEpochEnvelopeResult;
    detach();
    if (result.kind === 'accepted' && result.refold === 'ready' && (scope.signal.aborted || !deps.open() || !deps.writable() || callerAborted
      || deps.keyAccessRevision() !== access || deps.snapshot() !== pinned || configsKey(deps.configs()) !== configuration)) return accepted('pending');
    return result;
  } catch (error) {
    if (confirmed) return accepted('pending');
    const reason: DeviceEpochEnvelopeRefusal = !deps.open() ? 'closed' : callerAborted ? 'cancelled' : error instanceof DeviceEpochEnvelopeError ? error.reason
      : scope.signal.aborted ? 'stale-record' : 'storage-error';
    return { kind: 'refused', reason };
  } finally {
    scope.cancel(); detach();
    while (pending.size) await Promise.allSettled([...pending]);
  }
}
