import { equalBytes, HEX64, toHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { openFact, type KeyLookup, type OpenResult } from '../events/seal';
import { parseWire, wireJson } from '../events/wire';
import type { TierName } from '../facts/authority';
import { isPlainObject } from '../facts/content';
import { buildLedger } from '../model/ledger';
import { buildModel } from '../model/model';
import { tierNameOf } from '../keys/ring-metadata';
import { parseEpochId, rootFingerprint, tierKey } from '../keys/vault';
import { configsKey, foldedConfigs } from '../keys/vault-configs';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Store } from '../store/store';
import { extendDeviceSetupChain, type DeviceSetupChain } from './device-setup-chain';
import { DEVICE_SETUP_TARGET_HISTORY_WORK, DeviceSetupHistoryWork } from './device-setup-config-claims';
import { closeDeviceSetupHistory } from './device-setup-history-closure';
import { openDeviceSetupMessage } from './device-setup-message';
import { parseDeviceSetupQr } from './device-setup-qr';
import { captureDeviceSetupRootPlan } from './device-setup-root-plan';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged } from './device-setup-source-held';
import type { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { captureDeviceSetupTargetKnowledge } from './device-setup-target-knowledge';
import { captureDeviceSetupTargetChain } from './device-setup-target-chain';
import type { DeviceSetupReads } from './device-setup-store';
import { openDeviceRecordEnvelope, DeviceRecordEnvelopeError } from './device-record-envelope';
import { buildEpochTrialLedger, EpochRecordKnowledgeHold, liveEpochBinding } from './epoch-trial';
import { assertRecordSender, wireDigest } from './record-wrap';

export class DeviceSetupTargetBasisError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'missing-record' | 'history-not-ready' | 'sender-not-bound' | 'recipient-not-bound' | 'key-conflict' | 'barred' | 'scope-too-large') { super(reason); }
}
function fail(reason: DeviceSetupTargetBasisError['reason']): never { throw new DeviceSetupTargetBasisError(reason); }
const byteLength = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
interface Candidate { readonly vault: string; readonly fp: string; readonly bytes: Uint8Array }

/** Private rooted basis only, under an actual caller-owned writer and physical read drain.
 * The actual complete Store is inspected, including record wrappers and negative carriers.
 * Optional protected reads add overlap/negative evidence, never an install/completion grant.
 * This writes/adopts nothing; pending/profile/registry authority remains caller-owned. */
export interface DeviceSetupTargetBasisInput {
  qr: string; originalChain: readonly string[]; device: DeviceKey; person: string;
  rawStore: Pick<Store, 'readAll' | 'deletedRows'>; reads: DeviceSetupReads; negativeKeyFor: KeyLookup;
  scope: OpeningScope; check(): void;
  /** Read-only protected audit after independent rooted authority, followed by a full negative re-trial. */
  protectedReader?: DeviceSetupProtectedRead;
  /** Exact selected chain from an independently authenticated target journal. It pins the
   * last durable prefix, but supplies no root, binding or completion authority by itself. */
  durableChain?: readonly string[];
}
export function deriveDeviceSetupTargetBasis(args: DeviceSetupTargetBasisInput) {
  return deriveOwned(args, null);
}
/** Completed-image recovery only. Caller separately owns exact protected completed context,
 * raw floor integrity and an actual-key ordinary trial. Preserve the entire rooted ancestry
 * and negative-veto proof; only the exact historical source binding may have applying cuts. */
export function deriveDeviceSetupTargetCompletedBasis(args: DeviceSetupTargetBasisInput & { sourceBinding: string }) {
  args.scope.check(); args.check(); const binding = args.sourceBinding; args.scope.check(); args.check();
  if (typeof binding !== 'string' || !HEX64.test(binding)) fail('invalid-local-state');
  return deriveOwned(args, binding);
}
async function deriveOwned(args: DeviceSetupTargetBasisInput, completedSource: string | null) {
  let knowledge: Awaited<ReturnType<typeof captureDeviceSetupTargetKnowledge>> | null = null, protectedBasis: string | null = null;
  const resources = new OpeningScope(); resources.defer(() => { knowledge?.close(); }); let failed = false, failure: unknown, complete = false;
  const current = (): void => { args.scope.check(); args.check(); args.scope.check(); if (failed) throw failure; if (protectedBasis !== null) args.protectedReader!.check(); args.reads.check(); };
  const work = new DeviceSetupHistoryWork(current, DEVICE_SETUP_TARGET_HISTORY_WORK), candidates = new Map<string, Candidate>(), records = new Map<string, VerifiedEvent>(), newerRecords = new Map<string, VerifiedEvent>();
  resources.defer(() => { for (const root of candidates.values()) root.bytes.fill(0); candidates.clear(); records.clear(); newerRecords.clear(); });
  try {
    current(); const qr = parseDeviceSetupQr(args.qr), supplied = args.device, person = args.person; current();
    const pubkey = supplied.pubkey, raw = supplied.secretKey; current(); if (!(raw instanceof Uint8Array) || byteLength(raw) !== 32) fail('invalid-local-state');
    const secretKey = new Uint8Array(32); resources.defer(() => { secretKey.fill(0); }); Uint8Array.prototype.set.call(secretKey, raw);
    const device: DeviceKey = Object.freeze({ pubkey, secretKey }); current(); assertRecordSender(device); current();
    if (person !== qr.person || !HEX64.test(person) || [qr.person, qr.manager, qr.device].includes(device.pubkey)) fail('invalid-local-state');
    const base = captureDeviceSetupTargetChain({ original: args.originalChain, durable: args.durableChain, qr, check: work.visit });
    const rawStore = args.rawStore, readAll = rawStore.readAll, deletedRows = rawStore.deletedRows; current();
    const rows = captureDeviceSetupSourceHeld(await args.reads.read(() => readAll.call(rawStore)), current, args.reads.charge);
    const barriers = captureDeviceSetupSourceBarriers(await args.reads.read(() => deletedRows.call(rawStore)), current);
    const barred = new Set(barriers.filter(row => row.type === 'event').map(row => row.id));
    const facts: VerifiedEvent[] = []; let recipientBinding: string | null = null;
    const record = (event: VerifiedEvent): void => {
      work.visit(); if (event.kind !== 4464) fail('invalid-local-state');
      let body: unknown; try { body = JSON.parse(event.content); } catch { return fail('invalid-local-state'); }
      if (!isPlainObject(body) || body.family_id !== qr.familyId) return;
      if (barred.has(event.id)) fail('barred');
      if (!Number.isSafeInteger(body.v) || (body.v as number) < 1) fail('invalid-local-state');
      if ((body.v as number) > 1) { newerRecords.set(event.id, event); return; }
      records.set(event.id, event);
    };
    for (const event of base.events) record(event);
    for (const row of [...rows.events, ...rows.parked]) {
      work.visit(); let event: VerifiedEvent | null; try { event = verifySignedEvent(parseWire(row.wire), args.reads.verified); } catch { return fail('invalid-local-state'); }
      current(); if (!event || event.id !== row.id || wireJson(event) !== row.wire) fail('invalid-local-state');
      if (event.kind === 4460) { facts.push(event); continue; }
      if (event.kind === 4464) { record(event); continue; }
      if (event.kind !== 1059 || event.tags.length !== 1 || event.tags[0]!.length !== 2 || event.tags[0]![0] !== 'p' || event.tags[0]![1] !== device.pubkey) continue;
      if (barred.has(event.id)) fail('barred');
      try {
        const opened = openDeviceRecordEnvelope(row.wire, device, resources); current(); record(opened.record); continue;
      } catch (error) {
        current(); if (!(error instanceof DeviceRecordEnvelopeError) || error.reason !== 'unsupported-inner') throw error;
      }
      const opened = openDeviceSetupMessage(row.wire, device, resources, current); current();
      if (opened.kind !== 'root' || opened.sender !== qr.device) fail('sender-not-bound');
      if (barred.has(opened.inner.id)) fail('barred');
      if (recipientBinding !== null && recipientBinding !== opened.recipientBinding) fail('recipient-not-bound');
      recipientBinding = opened.recipientBinding;
      const fp = rootFingerprint(toHex(opened.root)), id = opened.vault + ':' + fp, previous = candidates.get(id);
      if (previous && !equalBytes(previous.bytes, opened.root)) fail('key-conflict');
      if (!previous) candidates.set(id, Object.freeze({ vault: opened.vault, fp, bytes: opened.root }));
      if (candidates.size > 512) fail('scope-too-large');
    }
    if (!recipientBinding || !candidates.size) fail('history-not-ready');
    const negative = args.negativeKeyFor; current();
    const baseline: KeyLookup = (tier, epoch) => {
      let raw: Uint8Array | null = null, protectedKey: Uint8Array | null = null;
      try {
        current(); const value: unknown = negative(tier, epoch); if (value instanceof Uint8Array) raw = value; current();
        if (value !== null && (!raw || byteLength(raw) !== 32)) fail('invalid-local-state');
        protectedKey = knowledge?.keyFor(tier, epoch) ?? null; current();
        if (raw && protectedKey && !equalBytes(raw, protectedKey)) fail('key-conflict');
        const held = raw ?? protectedKey; if (!held) return null;
        const copy = new Uint8Array(32); Uint8Array.prototype.set.call(copy, held); return copy;
      } catch (error) { if (!failed) { failed = true; failure = error; } throw failure; }
      finally { if (raw) Uint8Array.prototype.fill.call(raw, 0); protectedKey?.fill(0); }
    };
    const selected = (): DeviceSetupChain => {
      current(); work.charge(records.size + newerRecords.size);
      const chain = extendDeviceSetupChain(base, [...records.values()].filter(event => !base.events.some(held => held.id === event.id)).map(wireJson), work.visit);
      for (const event of newerRecords.values()) {
        work.visit(); const body = JSON.parse(event.content) as Record<string, unknown>, version = body.version;
        if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 1) {
          const previous = chain.records.find(record => record.version === version - 1), floor = chain.records[0]!;
          if (previous && event.pubkey !== (previous.handoverTo ?? previous.managing)) continue;
          if (version === floor.version && event.pubkey !== floor.author) continue;
        }
        fail('missing-record');
      }
      return chain;
    };
    for (;;) {
      const chain = selected(), head = chain.records.at(-1)!, attempt = new OpeningScope();
      try {
        if (!head.guardians.some(member => member.pubkey === person)) fail('invalid-local-state');
        if ([...head.guardians, ...head.children].some(member => member.pubkey === device.pubkey || member.pubkey === qr.device)) fail('invalid-local-state');
        const tiers = new Map<string, { vaultOwner: string; tierName: TierName; vault: string }>();
        for (const vault of head.vaults) for (const [name, id] of Object.entries(vault.tiers)) {
          work.visit(); if (tiers.has(id)) fail('invalid-local-state'); tiers.set(id, { vaultOwner: vault.pubkey, tierName: tierNameOf(name), vault: vault.vaultId });
        }
        const tierIndex = (id: string) => tiers.get(id) ?? null;
        const ledger = buildLedger({ events: [], removals: [], records: chain.records, keyFor: () => null, tierIndex });
        const snapshot: Snapshot = { records: chain.records, ledger, model: buildModel(ledger), highWater: '0' };
        const allowed = new Set(head.vaults.filter(vault => vault.pubkey === person || head.children.some(child => child.pubkey === vault.pubkey && child.links.some(link => link.guardian === person))).map(vault => vault.vaultId));
        for (const root of candidates.values()) { work.visit(); if (!allowed.has(root.vault)) fail('invalid-local-state'); }
        const history = await closeDeviceSetupHistory({ snapshot, person, events: facts, barriers, negativeKeyFor: baseline, tierIndex,
          rootFor: async (vault, fp) => { current(); const root = candidates.get(vault + ':' + fp); return root ? new Uint8Array(root.bytes) : null; },
          scope: attempt, check: current, work, verify: args.reads.verified }); current();
        const final: Snapshot = { ...snapshot, ledger: history.ledger, model: buildModel(history.ledger) };
        const plans = captureDeviceSetupRootPlan(final, person, work.visit, history.roots);
        const frontier = plans.flatMap(plan => plan.roots.map(fp => ({ vault: plan.vault, fp }))).sort((a, b) => {
          const left = a.vault + ':' + a.fp, right = b.vault + ':' + b.fp; return left < right ? -1 : left > right ? 1 : 0;
        });
        if (plans.some(plan => plan.declaration !== null) || frontier.length !== candidates.size || frontier.some(root => !candidates.has(root.vault + ':' + root.fp))) fail('history-not-ready');
        const rooted: KeyLookup = (tier, epoch) => {
          current(); const place = tiers.get(tier), parsed = parseEpochId(epoch); if (!place || !parsed) return null;
          const root = history.roots.find(root => root.vault === place.vault && root.fp.slice(0, 8) === parsed.fp8); return root ? tierKey(toHex(root.bytes), epoch, tier) : null;
        };
        const union: KeyLookup = (tier, epoch) => {
          let known: Uint8Array | null = null, positive: Uint8Array | null = null;
          try { known = baseline(tier, epoch); positive = rooted(tier, epoch); if (known && positive && !equalBytes(known, positive)) fail('key-conflict'); const value = positive ?? known; if (value === positive) positive = null; else known = null; return value; }
          finally { known?.fill(0); positive?.fill(0); }
        };
        const proof = (value: Snapshot) => {
          const own = head.vaults.filter(vault => vault.pubkey === person); if (own.length !== 1 || !own[0]!.tiers.family) fail('invalid-local-state');
          const historical = value.ledger.devices.get(qr.device);
          const source = completedSource === null ? liveEpochBinding(value.ledger, qr.device, person)
            : historical && historical.person === person && historical.bindingFactId === completedSource && !value.ledger.conflicts.has(qr.device)
              && value.ledger.status.get(completedSource)?.kind === 'accepted' && value.ledger.facts.has(completedSource) ? historical : null;
          const recipient = liveEpochBinding(value.ledger, device.pubkey, person);
          if (!source || barred.has(source.bindingFactId)) fail('sender-not-bound');
          if (!recipient || recipient.bindingFactId !== recipientBinding || barred.has(recipient.bindingFactId)) fail('recipient-not-bound');
          if (completedSource !== null && value.ledger.facts.get(recipient.bindingFactId)?.author !== qr.device) fail('recipient-not-bound');
          for (const binding of [source, recipient]) {
            work.visit(); const fact = value.ledger.facts.get(binding.bindingFactId), event = facts.find(event => event.id === binding.bindingFactId);
            if (!fact || !event || fact.vaultOwner !== person || fact.tierName !== 'family' || fact.tierId !== own[0]!.tiers.family || !openFact(event, rooted).ok) fail('history-not-ready');
          }
          return { source: source.bindingFactId, recipient: recipient.bindingFactId };
        };
        const rootedCaches = { verify: args.reads.verified, open: new Map<string, OpenResult>() };
        attempt.defer(() => { rootedCaches.open.clear(); });
        work.charge(facts.length + barriers.length + chain.records.length);
        const positive = buildEpochTrialLedger({ snapshot, events: facts, barriers, keyFor: rooted, tierIndex, caches: rootedCaches, scope: attempt }).ledger;
        const positiveSnapshot = { ...snapshot, ledger: positive, model: buildModel(positive) }, bindings = proof(positiveSnapshot), negativeBindings = proof(final);
        if (bindings.source !== negativeBindings.source || bindings.recipient !== negativeBindings.recipient || configsKey(foldedConfigs(positiveSnapshot)) !== configsKey(foldedConfigs(final))) fail('history-not-ready');
        for (const who of [qr.device, device.pubkey]) {
          work.visit(); if (JSON.stringify(positive.chainFor(who, person)) !== JSON.stringify(history.ledger.chainFor(who, person))
            || JSON.stringify(positive.devices.get(who)) !== JSON.stringify(history.ledger.devices.get(who))) fail('history-not-ready');
        }
        if (args.protectedReader) {
          const basis = JSON.stringify([chain.wires, plans, bindings]);
          if (protectedBasis === null) {
            protectedBasis = basis;
            try {
              knowledge = await captureDeviceSetupTargetKnowledge({ snapshot: positiveSnapshot, person, frontier: history.roots, facts,
                reader: args.protectedReader, scope: args.scope, check: current, work });
            } catch (error) { if (!failed) { failed = true; failure = error; } throw failure; }
            current();
            // The first rooted trial only authorized this audit. Re-run the entire closure,
            // source/recipient ancestry and final union with the fresh protected negative view.
            continue;
          }
          if (protectedBasis !== basis) fail('history-not-ready');
          knowledge!.check(); current();
        }
        const caches = { verify: args.reads.verified, open: new Map<string, OpenResult>() };
        attempt.defer(() => { caches.open.clear(); });
        work.charge(facts.length + barriers.length + chain.records.length);
        const last = buildEpochTrialLedger({ snapshot, events: facts, barriers, keyFor: union, tierIndex, caches, scope: attempt }).ledger; current();
        const lastSnapshot = { ...snapshot, ledger: last, model: buildModel(last) }, lastBindings = proof(lastSnapshot);
        if (bindings.source !== lastBindings.source || bindings.recipient !== lastBindings.recipient || configsKey(foldedConfigs(final)) !== configsKey(foldedConfigs(lastSnapshot))
          || JSON.stringify([...last.status]) !== JSON.stringify([...history.ledger.status]) || JSON.stringify([...last.devices]) !== JSON.stringify([...history.ledger.devices])) fail('history-not-ready');
        const lastPlans = captureDeviceSetupRootPlan(lastSnapshot, person, work.visit, history.roots); if (JSON.stringify(lastPlans) !== JSON.stringify(plans)) fail('history-not-ready');
        current();
        if (args.protectedReader) {
          const closingRows = captureDeviceSetupSourceHeld(await args.reads.read(() => readAll.call(rawStore)), current, args.reads.charge);
          const closingBarriers = captureDeviceSetupSourceBarriers(await args.reads.read(() => deletedRows.call(rawStore)), current);
          if (!deviceSetupSourceHeldUnchanged(rows, closingRows, barriers, closingBarriers, current)) fail('history-not-ready');
        }
        // Metadata evidence only. All candidate/history plaintext roots are cleared before return.
        const result = Object.freeze({ chain, sourceBinding: bindings.source, recipientBinding: bindings.recipient, frontier: Object.freeze(frontier.map(root => Object.freeze(root))),
          digest: wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', qr.familyId, head.eventId, person, qr.device, bindings.source, frontier.map(root => [root.vault, root.fp])])) });
        complete = true; return result;
      } catch (error) {
        current(); if (!(error instanceof EpochRecordKnowledgeHold)) throw error;
        if (JSON.stringify(error.basis) !== JSON.stringify(chain.records.map(record => record.eventId))) fail('missing-record');
        const before = records.size + newerRecords.size; for (const event of error.records) record(event);
        if (records.size + newerRecords.size === before || JSON.stringify(selected().wires) === JSON.stringify(chain.wires)) fail('missing-record');
      } finally { attempt.cancel(); }
    }
  } finally { resources.cancel(); await args.reads.drain(); if (complete) current(); }
}
