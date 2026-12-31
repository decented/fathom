import { parseBatch, positionOf, verifyChain, type Batch } from '../core/batches/batch';
import { carriedIdentityRemoval, parseRemovalEvent } from '../core/bindings/bindings';
import { deepFreeze, equalBytes, toHex } from '../core/bytes';
import { verifySignedEvent, type VerifiedEvent, type VerifyCache } from '../core/events/event';
import { readFactTags } from '../core/events/fact-event';
import { openFact, type KeyLookup, type OpenResult, type OpenedFact } from '../core/events/seal';
import { wireJson } from '../core/events/wire';
import { authorityFor, type TierName } from '../core/facts/authority';
import { validateFactFields } from '../core/facts/fields';
import { mediaRefs } from '../core/facts/media';
import { maxL } from '../core/facts/order';
import { allowedSigners, familyViewOf, parseFamilyRecord } from '../core/family/record';
import { tierNameOf } from '../core/keys/ring-metadata';
import { parseEpochId, rootFingerprint, tierKey } from '../core/keys/vault';
import { buildLedger, type Ledger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import { OpeningScope } from '../core/opening';
import type { Snapshot } from '../core/pipeline/rebuild';
import type { DeletedRow } from '../core/store/store';
import { extendDeviceSetupChain, verifyDeviceSetupChain, type DeviceSetupChain } from '../core/sync/device-setup-chain';
import { DEVICE_SETUP_TARGET_HISTORY_WORK, DeviceSetupHistoryWork } from '../core/sync/device-setup-config-claims';
import { closeDeviceSetupHistory, onlyIdentityRemoval } from '../core/sync/device-setup-history-closure';
import type { DeviceSetupRemovalCapture } from './device-setup-removal-capture';
import { withDeviceSetupRemovalRows, withDeviceSetupIngressRows, type DeviceSetupRemovalRows } from './device-setup-removal-rows';
import type { DeviceSetupIngressProposal } from '../platform/idb/device-setup-ingress-image';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { SESSION_KEY_NAME } from './key-names';

export class DeviceSetupRemovalAuthenticationHeld extends Error {
  constructor(readonly reason: 'missing-history' | 'invalid-record' | 'foreign-scope' | 'invalid-fact' | 'key-conflict' | 'unproved-device' | 'unproved-binding'
    | 'ambiguous-device' | 'unproved-barrier' | 'root-frontier' | 'root-namespace') { super('Device setup removal authentication: ' + reason); }
}
function held(reason: DeviceSetupRemovalAuthenticationHeld['reason']): never { throw new DeviceSetupRemovalAuthenticationHeld(reason); }
interface Place { owner: string; tier: TierName; vault: string }
interface Root { vault: string; fp: string; bytes: Uint8Array }
const rootId = (root: Pick<Root, 'vault' | 'fp'>) => root.vault + ':' + root.fp;

/** Whole-image ownership audit for a noninitial present setup image. The actual caller
 * retains profile/Store writers and SAME native cipher/key owner. This uses one captured
 * image, original material, phase and shared budget; it never opens an ordinary session,
 * asks a signer, checks a live lease, adopts roots or mutates anything. No proof escapes.
 * Initial/absent origins and original-receipt retries remain separate closed paths. */
export async function authenticateDeviceSetupRemovalImage(capture: DeviceSetupRemovalCapture): Promise<void> {
  capture.check(); await withDeviceSetupRemovalRows({ capture, work: rows => authenticateOwned(capture, rows) }); capture.check();
}
/** Full future-image proof under the original capture's SAME key/phase/budget.
 * Native provenance stays with the parent. This returns no removal/ready grant;
 * the retained ingress owner still owes the final exact native-image CAS. */
export async function authenticateDeviceSetupIngressImage(capture: DeviceSetupRemovalCapture, proposal: DeviceSetupIngressProposal): Promise<void> {
  capture.check(); await withDeviceSetupIngressRows({ capture, proposal, work: rows => authenticateOwned(capture, rows) }); capture.check();
}
async function authenticateOwned(capture: DeviceSetupRemovalCapture, rows: DeviceSetupRemovalRows): Promise<void> {
  let failed = false, failure: unknown;
  const owned = new Set<Uint8Array>(), resources = new OpeningScope(), decoded = new Map<string, OpenResult>();
  const roots = new Map<string, Root>(), prefixes = new Map<string, Root>(), places = new Map<string, Place>();
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => { if (failed) throw failure; try { capture.check(); rows.check(); resources.check(); } catch (error) { throw latch(error); } };
  try {
    current(); const material = capture.material, pending = material.bootstrap, person = pending.journal.person, device = material.device.pubkey;
    if (!rows.roots.length || !rows.facts.length) held('missing-history');
    const installing = capture.phase.phase === 'installing' ? capture.phase.installing : capture.phase.phase === 'completed' ? capture.phase.completed.installing : null;
    const records = new Map<string, VerifiedEvent>();
    const record = (event: VerifiedEvent): void => {
      current(); const parsed = parseFamilyRecord(event); current();
      if (!parsed || parsed.familyId !== pending.qr.familyId) held('invalid-record'); records.set(event.id, event);
    };
    for (const event of rows.records) record(event);
    if (installing) for (const event of installing.chain.events) record(event);
    const ordered = () => [...records.values()].sort((a, b) => parseFamilyRecord(a)!.version - parseFamilyRecord(b)!.version || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const initial = ordered(), pinAt = initial.findIndex(event => event.id === pending.qr.head);
    if (pinAt < 0) held('missing-history');
    let chain = verifyDeviceSetupChain(initial.slice(0, pinAt + 1).map(wireJson), pending.qr, current);
    const extend = (): void => {
      current(); chain = extendDeviceSetupChain(chain, ordered().filter(event => !chain.events.some(held => held.id === event.id)).map(wireJson), current);
      if ([...records.keys()].some(id => !chain.events.some(event => event.id === id))) held('invalid-record');
      if (installing && installing.chain.wires.some((wire, index) => chain.wires[index] !== wire)) held('invalid-record');
      places.clear();
      for (const record of chain.records) for (const vault of record.vaults) for (const [name, tier] of Object.entries(vault.tiers)) {
        current(); const place = { owner: vault.pubkey, tier: tierNameOf(name), vault: vault.vaultId }, old = places.get(tier);
        if (old && (old.owner !== place.owner || old.tier !== place.tier || old.vault !== place.vault)) held('foreign-scope'); places.set(tier, place);
      }
    };
    extend();
    for (const source of rows.roots) {
      current(); capture.charge(32); const bytes = new Uint8Array(32); owned.add(bytes); Uint8Array.prototype.set.call(bytes, source.bytes); current();
      if (rootFingerprint(toHex(bytes)) !== source.fp || prefixes.has(source.vault + ':' + source.fp.slice(0, 8))) held('key-conflict');
      const value = { vault: source.vault, fp: source.fp, bytes }; roots.set(rootId(value), value); prefixes.set(source.vault + ':' + source.fp.slice(0, 8), value);
    }
    const keyFor: KeyLookup = (tier, epoch) => {
      try { current(); const place = places.get(tier), parsed = parseEpochId(epoch), root = place && parsed ? prefixes.get(place.vault + ':' + parsed.fp8) : null;
        return root ? tierKey(toHex(root.bytes), epoch, tier) : null;
      } catch (error) { throw latch(error); }
    };
    // Each captured ciphertext was conservatively charged BEFORE opening by rows. Decode
    // once under a fixed candidate-key basis; decoding supplies no root authority.
    for (;;) {
      const before = decoded.size, beforeRecords = records.size;
      for (const event of rows.facts) {
        current(); if (decoded.has(event.id)) continue; const tags = readFactTags(event); if (!tags || !places.has(tags.tierId)) continue;
        const result = openFact(event, keyFor); current(); if (!result.ok) held('invalid-fact'); deepFreeze(result); decoded.set(event.id, result);
        if (result.fact.content.type === 'family') {
          const embedded = verifySignedEvent(result.fact.content.set?.record); current(); if (!embedded) held('invalid-record'); record(embedded);
        }
      }
      if (records.size !== beforeRecords) { extend(); continue; }
      if (decoded.size !== rows.facts.length) { if (decoded.size === before) held('invalid-fact'); continue; }
      break;
    }
    const head = chain.records.at(-1)!, view = familyViewOf(head);
    if (!view.guardians.has(person)) held('foreign-scope');
    const allowed = new Set(head.vaults.filter(vault => vault.pubkey === person || head.children.some(child => child.pubkey === vault.pubkey && child.links.some(link => link.guardian === person))).map(vault => vault.vaultId));
    for (const root of roots.values()) if (!allowed.has(root.vault)) held('foreign-scope');
    for (const result of decoded.values()) {
      current(); if (!result.ok) held('invalid-fact'); const place = places.get(result.fact.tierId)!;
      if (!allowed.has(place.vault) || !validateFactFields(result.fact.content, { owner: place.owner, child: view.children.has(place.owner) }, result.fact.createdAt)) held('invalid-fact');
    }
    const tierIndex = (tier: string) => { const place = places.get(tier); return place ? { vaultOwner: place.owner, tierName: place.tier } : null; };
    const empty = buildLedger({ events: [], removals: [], records: chain.records, tierIndex, keyFor: () => null });
    const snapshot: Snapshot = { records: chain.records, ledger: empty, model: buildModel(empty), highWater: '0' };
    // A cache view MUST omit unreadable predecessors and MUST compare actual keys. A
    // 32-byte wrong key cannot authorize a cached plaintext under another trial basis.
    const openedForBasis = (basis: KeyLookup): Map<string, OpenResult> => {
      const result = new Map<string, OpenResult>();
      for (const [id, opened] of decoded) {
        current(); if (!opened.ok) continue; let actual: Uint8Array | null = null, expected: Uint8Array | null = null;
        try {
          actual = basis(opened.fact.tierId, opened.fact.epochId); current(); if (actual === null) continue;
          expected = keyFor(opened.fact.tierId, opened.fact.epochId); current(); if (!expected || !equalBytes(actual, expected)) held('key-conflict'); result.set(id, opened);
        } catch (error) { throw latch(error); }
        finally { actual?.fill(0); expected?.fill(0); }
      }
      current(); return result;
    };
    const work = new DeviceSetupHistoryWork(current, DEVICE_SETUP_TARGET_HISTORY_WORK);
    const close = async (barriers: readonly DeletedRow[]) => {
      current(); const history = await closeDeviceSetupHistory({ snapshot, person, events: rows.facts, barriers, tierIndex, negativeKeyFor: () => null,
        openedForBasis, scope: resources, work, verify: capture.verified, check: current, async rootFor(vault, fp) {
          await capture.visit(); current(); const root = roots.get(vault + ':' + fp); if (!root) return null;
          capture.charge(64); const bytes = new Uint8Array(32); owned.add(bytes); Uint8Array.prototype.set.call(bytes, root.bytes); current(); return bytes;
        } }); current();
      const frontier = history.roots.map(rootId).sort(); if (frontier.length !== roots.size || frontier.some(id => !roots.has(id))) held('root-frontier'); return history;
    };
    const first = await close([]), firstModel = buildModel(first.ledger);
    if (rows.barriers.length) {
      for (const barrier of rows.barriers) {
        current(); const cause = barrier.cause ? first.ledger.facts.get(barrier.cause) : null;
        if (!cause || first.ledger.status.get(cause.id)?.kind !== 'accepted') held('unproved-barrier');
        if (barrier.type === 'event') {
          const result = decoded.get(barrier.id), target = result?.ok ? result.fact : null;
          if (!target || barrier.author !== target.author || barrier.c !== target.counter || barrier.l !== target.content.l || firstModel.deletedBy.get(barrier.id) !== cause.id) held('unproved-barrier');
        } else {
          if (barrier.author !== null || barrier.c !== null || barrier.l != null) held('unproved-barrier');
          let association = false;
          for (const [id, result] of decoded) if (result.ok && mediaRefs(result.fact.content).includes(barrier.id)) {
            if (firstModel.deletedBy.get(id) !== cause.id) held('unproved-barrier'); association = true;
          }
          if (!association) held('unproved-barrier');
        }
      }
    }
    const final = rows.barriers.length ? await close(rows.barriers) : first;
    for (const barrier of rows.barriers) if (!barrier.cause || final.ledger.status.get(barrier.cause)?.kind !== 'accepted') held('unproved-barrier');
    const ownership = historicalOwners(decoded, places, chain, final.ledger, current, work, capture.verified);
    const creates = [...decoded.values()].flatMap(result => result.ok && result.fact.content.type === 'device' && result.fact.content.op === 'create' ? [result.fact] : []);
    const expectedSource = installing?.basis.sourceBinding;
    const sourceBinding = expectedSource ? creates.find(fact => fact.id === expectedSource) : creates.filter(fact => fact.content.set?.device === pending.qr.device)
      .sort((a, b) => a.content.l.length - b.content.l.length || (a.content.l < b.content.l ? -1 : a.content.l > b.content.l ? 1 : a.id < b.id ? -1 : 1))[0];
    const recipient = rows.roots[0]!.recipientBinding, targetBinding = creates.find(fact => fact.id === recipient);
    const binding = (fact: OpenedFact | undefined, key: string): boolean => {
      if (!fact || fact.content.set?.device !== key) return false; const place = places.get(fact.tierId)!;
      return place.owner === person && place.tier === 'family' && ownership.get(fact.author) === person;
    };
    if (ownership.get(pending.qr.device) !== person || !binding(sourceBinding, pending.qr.device) || !binding(targetBinding, device)
      || targetBinding!.author !== pending.qr.device || maxL(sourceBinding!.content.l, targetBinding!.content.l) !== targetBinding!.content.l
      || sourceBinding!.content.l === targetBinding!.content.l || installing && recipient !== installing.basis.recipientBinding) held('unproved-binding');
    for (const result of decoded.values()) {
      current(); if (!result.ok) held('invalid-fact'); const fact = result.fact, place = places.get(fact.tierId)!;
      if (ownership.has(fact.author)) continue;
      // A bare identity-removal certificate is negative knowledge even when carried by
      // an unbound device. No unrelated edit may borrow that certificate's association.
      if (!onlyIdentityRemoval(fact.content, allowedSigners(head, place.owner))) held('unproved-device');
    }
    const frontier = new Set(roots.keys());
    if (installing && (installing.frontier.length !== roots.size || installing.frontier.some(root => !frontier.has(rootId(root))))) held('root-frontier');
    const indexed = new Set<string>(), raw = new Set<string>();
    for (const index of material.rootIndexes) {
      current(); if (capture.phase.phase === 'pending' || new Set(index.fingerprints).size !== index.fingerprints.length || !index.fingerprints.length) held('root-namespace');
      for (const fp of index.fingerprints) { const id = index.vault + ':' + fp; if (!frontier.has(id)) held('root-namespace'); indexed.add(id); }
    }
    for (const name of material.names) {
      current(); if (['device', 'signer', SESSION_KEY_NAME, 'meta', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY].includes(name) || name.startsWith('roots:')) continue;
      if (!name.startsWith('root:') || capture.phase.phase === 'pending') held('root-namespace');
      const id = name.slice(5), root = roots.get(id); if (!root || !indexed.has(id)) held('root-namespace');
      await capture.visit(); current(); const bytes = await material.keys.get(name); current();
      if (!bytes) held('root-namespace'); capture.charge(bytes.byteLength); if (!equalBytes(bytes, root.bytes)) held('key-conflict'); raw.add(id);
    }
    if (capture.phase.phase === 'completed' && (indexed.size !== frontier.size || raw.size !== frontier.size)) held('root-namespace');
    current();
  } catch (error) { throw latch(error); }
  finally {
    try { resources.cancel(); } catch (error) { latch(error); }
    for (const bytes of owned) { try { bytes.fill(0); } catch (error) { latch(error); } }
    owned.clear(); decoded.clear(); roots.clear(); prefixes.clear(); places.clear();
    if (failed) throw failure;
  }
}

/** Removal-only historical association. Identity-signed batches commit to actual
 * qualifying same-family device creates; applying cuts do not erase that ownership evidence.
 * These associations NEVER supply root-configuration authority, ordinary bindings,
 * readiness or publication. Root claims above retain the full negative ledger trial. */
function historicalOwners(decoded: ReadonlyMap<string, OpenResult>, places: ReadonlyMap<string, Place>, chain: DeviceSetupChain, ledger: Ledger, check: () => void, work: DeviceSetupHistoryWork, verified: VerifyCache): ReadonlyMap<string, string> {
  const head = chain.records.at(-1)!, view = familyViewOf(head), candidates = new Map<string, Set<string>>(), batches = new Map<string, Batch[]>(), bindingL = new Map<string, string>();
  const visit = (): void => { work.visit(); check(); };
  const add = (device: string, person: string, l: string): boolean => {
    let values = candidates.get(device); if (!values) candidates.set(device, values = new Set()); const size = values.size; values.add(person); if (values.size > 1) held('ambiguous-device');
    const before = bindingL.get(device), earlier = before === undefined || maxL(before, l) === before && before !== l;
    if (earlier) bindingL.set(device, l); return size !== values.size || earlier;
  };
  const facts = [...decoded.values()].flatMap(value => value.ok ? [value.fact] : []);
  const byAuthor = new Map<string, OpenedFact[]>(), removals = new Map<string, Set<string>>();
  for (const fact of facts) {
    visit(); const authored = byAuthor.get(fact.author) ?? []; authored.push(fact); byAuthor.set(fact.author, authored);
    const removal = carriedIdentityRemoval(fact.content, parseRemovalEvent);
    if (removal) { const signers = removals.get(removal.device) ?? new Set<string>(); signers.add(removal.signer); removals.set(removal.device, signers); }
  }
  for (const [device, binding] of ledger.devices) { visit(); if (ledger.conflicts.has(device)) held('ambiguous-device'); add(device, binding.person, binding.bindingL); }
  for (const fact of facts) {
    visit(); if (fact.content.type !== 'batch') continue; const event = verifySignedEvent(fact.content.set?.batch, verified), batch = event ? parseBatch(event) : null, place = places.get(fact.tierId)!;
    if (!batch || batch.device !== fact.author || place.tier !== (view.children.has(place.owner) ? 'own' : 'family') || !allowedSigners(head, place.owner).has(batch.signer)) continue;
    const id = fact.author + ':' + place.owner, list = batches.get(id) ?? []; list.push(batch); batches.set(id, list);
  }
  for (const [id, heldBatches] of batches) {
    visit(); work.charge(heldBatches.length); const [device, person] = id.split(':') as [string, string], valid = verifyChain(device, heldBatches, allowedSigners(head, person)).valid;
    if (!view.guardians.has(person)) continue;
    for (const fact of byAuthor.get(device) ?? []) {
      visit(); const place = places.get(fact.tierId)!;
      if (fact.author !== device || place.owner !== person || place.tier !== 'family' || fact.content.type !== 'device' || fact.content.op !== 'create'
        || fact.content.set?.device !== device || positionOf(valid, { id: fact.id, author: fact.author, counter: fact.counter }) === null) continue;
      const start = chain.records.findIndex(record => record.version === fact.content.set?.record_version); if (start < 0) continue;
      let qualified = true;
      for (let index = start; index < chain.records.length; index++) {
        visit(); const record = chain.records[index]!; if (index > start && Object.values(record.devices).some(list => list.includes(device))) break;
        if (!record.guardians.some(member => member.pubkey === person)) { qualified = false; break; }
        for (const old of record.devices[person] ?? []) {
          visit(); const removed = [...(removals.get(old) ?? [])].some(signer => allowedSigners(record, person).has(signer));
          if (!removed) { qualified = false; break; }
        }
        if (!qualified) break;
      }
      if (qualified) add(device, person, fact.content.l);
    }
  }
  // Every derived edge must be later than its author's binding. Clock order is therefore
  // a topological order; one bounded pass replaces repeated scans of the entire graph.
  const creates = facts.filter(fact => fact.content.type === 'device' && fact.content.op === 'create').sort((a, b) => a.content.l.length - b.content.l.length
    || (a.content.l < b.content.l ? -1 : a.content.l > b.content.l ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const fact of creates) {
      visit();
      const author = candidates.get(fact.author), place = places.get(fact.tierId)!, target = fact.content.set?.device;
      const prior = bindingL.get(fact.author);
      if (author?.size !== 1 || typeof target !== 'string' || prior === undefined || maxL(prior, fact.content.l) !== fact.content.l || prior === fact.content.l) continue;
      const auth = authorityFor({ family: view, vaultOwner: place.owner, tierName: place.tier, personOfDevice: device => [...(candidates.get(device) ?? [])][0] ?? null });
      if (auth({ id: fact.id, author: fact.author, content: fact.content }, 'create', null).ok) add(target, place.owner, fact.content.l);
  }
  check(); work.check(); return new Map([...candidates].map(([device, people]) => [device, [...people][0]!]));
}
