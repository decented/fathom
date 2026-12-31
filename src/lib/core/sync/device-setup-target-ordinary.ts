import { equalBytes, HEX32, HEX64, toHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { KeyLookup, OpenResult } from '../events/seal';
import { parseWire, wireJson } from '../events/wire';
import { maxL } from '../facts/order';
import { isPlainObject } from '../facts/content';
import { rootKeyName, loadKeyRing, type KeyRing } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { configsKey, foldedConfigs } from '../keys/vault-configs';
import { buildModel } from '../model/model';
import { buildLedger } from '../model/ledger';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Store } from '../store/store';
import { extendDeviceSetupChain, type DeviceSetupChain } from './device-setup-chain';
import { DEVICE_SETUP_TARGET_HISTORY_WORK, DeviceSetupHistoryWork } from './device-setup-config-claims';
import type { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { captureDeviceSetupRootPlan } from './device-setup-root-plan';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged } from './device-setup-source-held';
import type { DeviceSetupReads } from './device-setup-store';
import { captureDeviceSetupTargetKnowledge } from './device-setup-target-knowledge';
import { captureDeviceSetupTargetRoots, inspectDeviceSetupTargetRootOverlap, type DeviceSetupTargetRoot } from './device-setup-target-overlap';
import { buildEpochTrialLedger, liveEpochBinding } from './epoch-trial';
import { wireDigest } from './record-wrap';

export class DeviceSetupTargetOrdinaryHeld extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large' | 'not-ready') { super(reason); }
}
function held(reason: DeviceSetupTargetOrdinaryHeld['reason']): never { throw new DeviceSetupTargetOrdinaryHeld(reason); }

/** Read-only ordinary-key trial, NOT completion/adoption/marker-clear authority. A separate
 * owner must authenticate actual profile/bootstrap/journal/floors and the independent current
 * source/rooted proof before using this prerequisite. All keys here come from the actual strict
 * protected reader, never incoming candidates. Caller owns its actual enforced-readonly scope,
 * native writer and complete physical consumers through this promise and reader retirement. */
export async function deriveDeviceSetupTargetOrdinaryBasis(args: {
  chain: DeviceSetupChain; person: string; device: string; recipientBinding: string;
  frontier: readonly { readonly vault: string; readonly fp: string }[];
  rawStore: Pick<Store, 'readAll' | 'deletedRows'>; reader: DeviceSetupProtectedRead; reads: DeviceSetupReads;
  scope: OpeningScope; check(): void;
}) {
  const resources = new OpeningScope();
  const current = (): void => { args.scope.check(); args.check(); args.scope.check(); args.reader.check(); args.reads.check(); resources.check(); };
  const work = new DeviceSetupHistoryWork(current, DEVICE_SETUP_TARGET_HISTORY_WORK), roots: DeviceSetupTargetRoot[] = [];
  resources.defer(() => { for (const root of roots) root.bytes.fill(0); });
  const outcome: { value: { chain: DeviceSetupChain; recipientBinding: string; configsDigest: string; highWater: string } | null } = { value: null };
  try {
    current(); const chain = extendDeviceSetupChain(args.chain, [], work.visit), person = args.person, device = args.device, binding = args.recipientBinding; current();
    if (typeof person !== 'string' || !HEX64.test(person) || typeof device !== 'string' || !HEX64.test(device) || device === person || typeof binding !== 'string' || !HEX64.test(binding)) held('invalid-local-state');
    const input = args.frontier; current(); if (!Array.isArray(input)) held('invalid-local-state');
    const count = input.length; current(); if (!Number.isSafeInteger(count) || count < 1) held('invalid-local-state'); if (count > 512) held('scope-too-large');
    const frontier: { vault: string; fp: string }[] = [], vaults = new Map<string, number>(), prefixes = new Map<string, string>(); let previous = '';
    for (let offset = 0; offset < count; offset++) {
      work.visit(); if (input.length !== count) held('invalid-local-state'); const row = Object.getOwnPropertyDescriptor(input, String(offset)); current();
      if (!row || !Object.hasOwn(row, 'value') || row.value === null || typeof row.value !== 'object') held('invalid-local-state');
      const fields = Object.getOwnPropertyDescriptors(row.value); current();
      if (Object.getOwnPropertySymbols(row.value).length || Object.keys(fields).length !== 2 || !['vault', 'fp'].every(name => fields[name] && Object.hasOwn(fields[name], 'value'))) held('invalid-local-state');
      const vault: unknown = fields.vault!.value, fp: unknown = fields.fp!.value;
      if (typeof vault !== 'string' || !HEX32.test(vault) || typeof fp !== 'string' || !HEX64.test(fp)) held('invalid-local-state');
      const id = vault + ':' + fp, prefix = vault + ':' + fp.slice(0, 8); if (id <= previous || prefixes.has(prefix) && prefixes.get(prefix) !== fp) held('invalid-local-state');
      previous = id; prefixes.set(prefix, fp); const occurrences = (vaults.get(vault) ?? 0) + 1; vaults.set(vault, occurrences); if (vaults.size > 64 || occurrences > 256) held('scope-too-large'); frontier.push({ vault, fp });
    }
    if (input.length !== count) held('invalid-local-state');
    for (const tuple of frontier) {
      const raw = await args.reader.get(rootKeyName(tuple.vault, tuple.fp)); current();
      if (!raw || rootFingerprint(toHex(raw)) !== tuple.fp) held('not-ready');
      const bytes = new Uint8Array(32); Uint8Array.prototype.set.call(bytes, raw); roots.push({ ...tuple, bytes });
    }
    const owned = captureDeviceSetupTargetRoots(roots, resources, current);
    const presence = await inspectDeviceSetupTargetRootOverlap({ frontier: owned, reader: args.reader, scope: args.scope, check: current }); current();
    if (presence.some(tuple => !tuple.indexed || !tuple.present)) held('not-ready');
    const store = args.rawStore, readAll = store.readAll, deletedRows = store.deletedRows; current();
    const rows = captureDeviceSetupSourceHeld(await args.reads.read(() => readAll.call(store)), current, args.reads.charge), barriers = captureDeviceSetupSourceBarriers(await args.reads.read(() => deletedRows.call(store)), current);
    const facts: VerifiedEvent[] = [], records = new Map<string, VerifiedEvent>(), newer = new Map<string, VerifiedEvent>(), barred = new Set(barriers.filter(row => row.type === 'event').map(row => row.id));
    for (const row of [...rows.events, ...rows.parked]) {
      work.visit(); const event = verifySignedEvent(parseWire(row.wire), args.reads.verified); current(); if (!event || event.id !== row.id || wireJson(event) !== row.wire) held('invalid-local-state');
      if (event.kind === 4460 && !barred.has(event.id)) facts.push(event);
      if (event.kind === 4464) {
        let body: unknown; try { body = JSON.parse(event.content); } catch { return held('invalid-local-state'); }
        if (!isPlainObject(body) || body.family_id !== chain.pin.familyId) continue;
        if (barred.has(event.id)) held('not-ready');
        if (!Number.isSafeInteger(body.v) || (body.v as number) < 1) held('invalid-local-state');
        if ((body.v as number) > 1) newer.set(event.id, event); else if (!chain.events.some(known => known.id === event.id)) records.set(event.id, event);
      }
    }
    if (chain.events.some(event => barred.has(event.id))) held('not-ready');
    work.charge(records.size + newer.size);
    const selected = extendDeviceSetupChain(chain, [...records.values()].map(wireJson), work.visit); current();
    if (selected.wires.length !== chain.wires.length || selected.wires.some((wire, index) => wire !== chain.wires[index])) held('not-ready');
    for (const event of newer.values()) {
      work.visit(); const body = JSON.parse(event.content) as Record<string, unknown>, version = body.version;
      if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 1) {
        const previous = chain.records.find(record => record.version === version - 1), floor = chain.records[0]!;
        if (previous && event.pubkey !== (previous.handoverTo ?? previous.managing)) continue;
        if (version === floor.version && event.pubkey !== floor.author) continue;
      }
      held('not-ready');
    }
    let configs = new Map<string, unknown>(), complete = false;
    for (let round = 0; round < 4; round++) {
      current(); const caches = { verify: args.reads.verified, open: new Map<string, OpenResult>() }, rings: KeyRing[] = [];
      const used: { ring: KeyRing | null } = { ring: null };
      try {
        work.charge(facts.length + barriers.length + chain.records.length);
        // The separate complete rooted owner already selected this full durable chain.
        // Use the canonical pinned-chain trial; discovered record changes must hold rather
        // than start an unmetered general rebuild's potentially many record rounds.
        const ring = await loadKeyRing({ keyStore: args.reader, record: chain.records.at(-1)!, vaultConfigs: configs, recipientPerson: person, records: chain.records, signal: resources.signal });
        rings.push(ring); used.ring = ring; current();
        const empty = buildLedger({ events: [], removals: [], records: chain.records, keyFor: () => null, tierIndex: ring.tierIndex }, { verifyCache: caches.verify, openCache: caches.open });
        const snapshot: Snapshot = { records: chain.records, ledger: empty, model: buildModel(empty), highWater: '0' };
        const ordinary = buildEpochTrialLedger({ snapshot, events: facts, barriers, keyFor: used.ring.keyFor, tierIndex: used.ring.tierIndex, caches, scope: args.scope }); current();
        const candidate: Snapshot = { ...snapshot, ledger: ordinary.ledger, model: buildModel(ordinary.ledger) }, next = foldedConfigs(candidate); current();
        if (configsKey(configs) !== configsKey(next)) { configs = next; continue; }
        const recipient = liveEpochBinding(candidate.ledger, device, person); if (!recipient || recipient.bindingFactId !== binding) held('not-ready');
        const plans = captureDeviceSetupRootPlan(candidate, person, work.visit, owned), tuples = plans.flatMap(plan => plan.roots.map(fp => ({ vault: plan.vault, fp }))).sort((a, b) => {
          const left = a.vault + ':' + a.fp, right = b.vault + ':' + b.fp; return left < right ? -1 : left > right ? 1 : 0;
        });
        if (plans.some(plan => plan.declaration !== null) || JSON.stringify(tuples) !== JSON.stringify(frontier)) held('not-ready');
        const knowledge = await captureDeviceSetupTargetKnowledge({ snapshot: candidate, person, frontier: owned, facts, reader: args.reader, scope: args.scope, check: current, work }); current();
        try {
          const union: KeyLookup = (tier, epoch) => {
            let ordinary: Uint8Array | null = null, negative: Uint8Array | null = null;
            try {
              current(); ordinary = used.ring!.keyFor(tier, epoch); negative = knowledge.keyFor(tier, epoch); current();
              if (ordinary && negative && !equalBytes(ordinary, negative)) held('not-ready');
              return ordinary ? new Uint8Array(ordinary) : negative ? new Uint8Array(negative) : null;
            } finally { ordinary?.fill(0); negative?.fill(0); }
          };
          const vetoCaches = { verify: args.reads.verified, open: new Map<string, OpenResult>() };
          try {
            work.charge(facts.length + barriers.length + chain.records.length);
            const veto = buildEpochTrialLedger({ snapshot: candidate, events: facts, barriers, keyFor: union, tierIndex: used.ring.tierIndex, caches: vetoCaches, scope: args.scope }); current(); knowledge.check();
            const live = liveEpochBinding(veto.ledger, device, person);
            if (!live || live.bindingFactId !== binding || configsKey(foldedConfigs({ records: candidate.records, model: buildModel(veto.ledger), ledger: veto.ledger })) !== configsKey(configs)
              || JSON.stringify([...veto.ledger.status]) !== JSON.stringify([...candidate.ledger.status]) || JSON.stringify([...veto.ledger.devices]) !== JSON.stringify([...candidate.ledger.devices])) held('not-ready');
            let highWater = '0'; for (const fact of veto.ledger.facts.values()) { work.visit(); highWater = maxL(highWater, fact.l); }
            outcome.value = { chain, recipientBinding: live.bindingFactId, configsDigest: wireDigest(configsKey(configs)), highWater };
          } finally { vetoCaches.open.clear(); }
        } finally { knowledge.close(); }
        complete = true; break;
      } finally { for (const ring of rings) ring.close(); caches.open.clear(); }
    }
    if (!complete) held('not-ready');
    const last = await inspectDeviceSetupTargetRootOverlap({ frontier: owned, reader: args.reader, scope: args.scope, check: current }); current();
    if (last.some(tuple => !tuple.indexed || !tuple.present)) held('not-ready');
    const closing = captureDeviceSetupSourceHeld(await args.reads.read(() => readAll.call(store)), current, args.reads.charge), closingBarriers = captureDeviceSetupSourceBarriers(await args.reads.read(() => deletedRows.call(store)), current);
    if (!deviceSetupSourceHeldUnchanged(rows, closing, barriers, closingBarriers, current)) held('not-ready');
  } finally { resources.cancel(); await args.reads.drain(); }
  args.scope.check(); args.check(); args.scope.check(); args.reader.check(); args.reads.check();
  if (!outcome.value) held('not-ready'); return Object.freeze(outcome.value);
}
