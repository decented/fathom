import * as nip44 from 'nostr-tools/nip44';
import { describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { parseFamilyRecord } from '../family/record';
import { type DeviceKey, newDeviceKey, readFactTags } from '../events/fact-event';
import { openFact, sealFact, type KeyLookup, type OpenResult } from '../events/seal';
import { epochKeyName, loadKeyRing, rootKeyName, epochIndexName } from '../keys/keyring';
import { foldedConfigs } from '../keys/vault-configs';
import { EpochProtectedReads, freshEpochBaseline } from './device-epoch-state';
import { wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { buildLedger } from '../model/ledger';
import { buildModel } from '../model/model';
import { OpeningScope } from '../opening';
import { rebuild, type Snapshot } from '../pipeline/rebuild';
import { insecureSeededRng, memoryKeyStore } from '../ports';
import type { DeletedRow } from '../store/store';
import { openDeviceEpochEnvelope } from './device-epoch-envelope';
import { checkEpochRefold, epochRecipient, proveDeviceEpoch } from './device-epoch-proof';
import { audienceRecord } from '../../../../test/fixtures/adult-audience';
import { removalNamedDevices } from '../bindings/signer-only';

const keyPrimitives = { loadKeyRing, epochKeyName, epochIndexName, rootKeyName };
type Scenario = ReturnType<typeof scenario>;
const emptyCaches = () => ({ verify: new Set<string>(), open: new Map<string, OpenResult>() });
function dadKeys(s: Scenario): KeyLookup {
  return (tier, epoch) => s.fx.tierIndex(tier)?.vaultOwner === s.fx.people.dad.pubkey ? s.fx.keyFor(tier, epoch) : null;
}
async function baseline(s: Scenario, keyFor = dadKeys(s)): Promise<Snapshot> {
  return (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: s.fx.people.mum.pubkey,
    familyId: s.fx.familyId, keys: async () => ({ keyFor, tierIndex: s.fx.tierIndex }), caches: emptyCaches() }))!;
}
function envelope(s: Scenario, snapshot: Snapshot, options: { epochs?: number[]; sender?: 'mumPhone' | 'dadPhone' | 'samPhone'; senderDevice?: DeviceKey; binding?: string; tierName?: 'family' | 'audience' } = {}) {
  const f = s.fx, recipient = f.devices.dadPhone, sender = options.senderDevice ?? f.devices[options.sender ?? 'mumPhone'];
  const binding = options.binding ?? snapshot.ledger.devices.get(recipient.pubkey)!.bindingFactId;
  const vault = f.vaults.mum, tier = vault.tiers[options.tierName ?? 'family']!, rng = insecureSeededRng('epoch-proof-wrap'), ephemeral = newDeviceKey(rng);
  const entries = (options.epochs ?? [1]).map(n => { const epoch = epochId(n, vault.root), key = tierKey(vault.root, epoch, tier); try { return [epoch, toHex(key)]; } finally { key.fill(0); } });
  const contentKey = nip44.getConversationKey(sender.secretKey, recipient.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, recipient.pubkey);
  try {
    const inner = signDeterministic({ kind: 4462, created_at: 1800000000, tags: [['p', recipient.pubkey], ['e', binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: vault.vaultId, tiers: { [tier]: Object.fromEntries(entries) } }), contentKey, rng.bytes(32)) }, sender.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: 1800000000, tags: [], content: nip44.encrypt(wireJson(inner), contentKey, rng.bytes(32)) }, sender.secretKey);
    return wireJson(signDeterministic({ kind: 1059, created_at: 1800000000, tags: [['p', recipient.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
  } finally { contentKey.fill(0); outerKey.fill(0); ephemeral.secretKey.fill(0); }
}
function trial(s: Scenario, snapshot: Snapshot, options: Parameters<typeof envelope>[2] & { events?: VerifiedEvent[]; baseline?: KeyLookup; barriers?: DeletedRow[] } = {}) {
  const scope = new OpeningScope(), opened = openDeviceEpochEnvelope(envelope(s, snapshot, options), s.fx.devices.dadPhone, scope), caches = emptyCaches();
  try { return proveDeviceEpoch({ snapshot, events: options.events ?? s.events, barriers: options.barriers ?? [], person: s.fx.people.dad.pubkey,
    device: s.fx.devices.dadPhone.pubkey, envelope: opened, vaultConfigs: foldedConfigs(snapshot), baseline: options.baseline ?? dadKeys(s), tierIndex: s.fx.tierIndex, caches, scope }); }
  finally { scope.cancel(); }
}
const expectReason = (run: () => unknown, reason: string) => expect(run).toThrow(expect.objectContaining({ reason }));
function familyCarrier(s: Scenario, record: VerifiedEvent) {
  return s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record } });
}
function nextRecord(s: Scenario, updates: Record<string, unknown> = {}, signer: 'mum' | 'dad' = 'mum') {
  return s.fx.signAs(signer, { kind: 4464, created_at: 1800000000, tags: [], content: JSON.stringify({ ...JSON.parse(s.fx.recordEvent.content), version: 3, ...updates }) });
}

describe('private device epoch proof against the accepted record chain', () => {
  it('opens the accepted source self-binding and identity batch without changing the pinned snapshot', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), before = [...snapshot.ledger.status];
    expect(snapshot.ledger.devices.has(s.fx.devices.mumPhone.pubkey)).toBe(false);
    const result = trial(s, snapshot, { epochs: [1, 2] });
    expect(result.source.person).toBe(s.fx.people.mum.pubkey);
    expect(result.source.bindingFactId).toBe(s.events[0]!.id);
    expect(result.recipient.bindingFactId).toBe(snapshot.ledger.devices.get(s.fx.devices.dadPhone.pubkey)!.bindingFactId);
    expect(result.ledger.status.get(result.source.bindingFactId)?.kind).toBe('accepted');
    expect(snapshot.ledger.devices.has(s.fx.devices.mumPhone.pubkey)).toBe(false); expect([...snapshot.ledger.status]).toEqual(before);
  });
  it.each(['directory-only', 'missing-batch', 'wrong-batch', 'missing-positive'] as const)('holds insufficient positive evidence (%s)', async fault => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    let events = [...s.events];
    if (fault === 'directory-only') events = events.filter(event => event.pubkey !== s.fx.devices.mumPhone.pubkey);
    if (fault === 'missing-batch') events = events.filter(event => event.id !== s.events[1]!.id);
    if (fault === 'missing-positive') events = events.filter(event => event.id !== s.events[0]!.id);
    if (fault === 'wrong-batch') {
      const t = scenario(); t.selfBind('dadPhone'); t.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(t.fx.devices.mumPhone.pubkey), op: 'create', set: { device: t.fx.devices.mumPhone.pubkey, label: 'Device', platform: 'web', record_version: 1 } }); t.batch('mumPhone', 'dad'); events = [...s.events.filter(event => event.pubkey === s.fx.devices.dadPhone.pubkey), ...t.events.filter(event => event.pubkey === t.fx.devices.mumPhone.pubkey)];
    }
    expectReason(() => trial(s, snapshot, { events }), 'missing-proof');
  });
  it('does not accept an unrelated future key merely because baseline keys already prove the source', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s, s.fx.keyFor);
    expectReason(() => trial(s, snapshot, { baseline: s.fx.keyFor, epochs: [2] }), 'missing-proof');
    expect(trial(s, snapshot, { baseline: s.fx.keyFor, epochs: [1, 2] }).source.person).toBe(s.fx.people.mum.pubkey);
  });
  it('requires the source binding to belong to this vault owner specifically', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    expectReason(() => trial(s, snapshot, { sender: 'dadPhone' }), 'sender-not-bound');
    expectReason(() => trial(s, snapshot, { sender: 'samPhone', baseline: s.fx.keyFor }), 'sender-not-bound');
  });
  it('anchors the exact recipient binding independently of the candidates', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    expectReason(() => trial(s, snapshot, { binding: 'ab'.repeat(32) }), 'recipient-not-bound');
    // A child's device receives the guardians' `family` tiers (04 §5, M4 task 10); someone outside the record does not.
    // (Here the snapshot cannot read Sam's `own` tier, so Sam's phone binding is not independently accepted.)
    expectReason(() => epochRecipient(snapshot, s.fx.people.sam.pubkey, s.fx.devices.samPhone.pubkey), 'recipient-not-bound');
    expectReason(() => epochRecipient(snapshot, 'cd'.repeat(32), s.fx.devices.samPhone.pubkey), 'not-member');
    const noBinding = await baseline(s, () => null);
    expectReason(() => epochRecipient(noBinding, s.fx.people.dad.pubkey, s.fx.devices.dadPhone.pubkey), 'recipient-not-bound');
  });
  it.each([false, true])('respects a source identity removal opened by candidates or baseline (baseline=%s)', async known => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0');
    expectReason(() => trial(s, snapshot, { baseline: known ? s.fx.keyFor : dadKeys(s) }), 'sender-not-bound');
  });
  it('respects a recipient removal newly learned in the complete private trial', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0');
    expectReason(() => trial(s, snapshot), 'recipient-not-bound');
  });
  it('refuses a sending device with conflicting live person bindings', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    const contested = newDeviceKey(insecureSeededRng('contested-epoch-source'));
    for (const [device, owner] of [['mumPhone', 'mum'], ['dadPhone', 'dad']] as const) {
      s.fact(device, owner, 'family', { type: 'device', item: deviceItemId(contested.pubkey), op: 'create', set: { device: contested.pubkey, label: 'Device', platform: 'web' } });
    }
    expectReason(() => trial(s, snapshot, { senderDevice: contested }), 'sender-not-bound');
    contested.secretKey.fill(0);
  });
  it.each(['next', 'future-gap', 'newer-format'] as const)('holds genuine same-family record knowledge (%s)', async kind => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    familyCarrier(s, nextRecord(s, kind === 'future-gap' ? { version: 4 } : kind === 'newer-format' ? { v: 2 } : {}));
    expectReason(() => trial(s, snapshot), 'missing-record');
    expect(snapshot.records.map(record => record.version)).toEqual([1, 2]);
  });
  it('recognizes identity-authorized record knowledge carried by an otherwise unbound device', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    s.events.push(s.fx.seal('samPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', l: '100', set: { record: nextRecord(s) } }, 1));
    expectReason(() => trial(s, snapshot), 'missing-record');
  });
  it.each(['foreign-family', 'wrong-signer', 'invalid-signature', 'malformed'] as const)('ignores nonauthoritative record content (%s)', async kind => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    let record = nextRecord(s, kind === 'foreign-family' ? { family_id: 'aa'.repeat(16) } : kind === 'malformed' ? { guardians: [] } : kind === 'wrong-signer' ? { managing: s.fx.people.dad.pubkey } : {}, kind === 'wrong-signer' ? 'dad' : 'mum');
    if (kind === 'invalid-signature') record = { ...record, sig: '00'.repeat(64) } as VerifiedEvent;
    if (kind === 'wrong-signer') expect(parseFamilyRecord(record)).not.toBeNull();
    familyCarrier(s, record); expect(trial(s, snapshot).source.person).toBe(s.fx.people.mum.pubkey);
  });
  it('does not turn erased positive source binding metadata into accepted proof', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), removed = s.events[0]!;
    const barrier = { type: 'event', id: removed.id, author: null, c: null, l: null, cause: null } as DeletedRow;
    expectReason(() => trial(s, snapshot, { barriers: [barrier] }), 'missing-proof');
  });
  it.each([true, false])('uses the ordinary same-version tie rule (new record wins=%s)', async wins => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), head = s.fx.recordEvent;
    let candidate: VerifiedEvent | undefined;
    for (let nonce = 0; nonce < 1000; nonce++) {
      const record = nextRecord(s, { version: 2, nonce });
      if ((record.id < head.id) === wins) { candidate = record; break; }
    }
    expect(candidate).toBeDefined(); expect(parseFamilyRecord(candidate!)).not.toBeNull(); familyCarrier(s, candidate!);
    if (wins) expectReason(() => trial(s, snapshot), 'missing-record');
    else expect(trial(s, snapshot).source.person).toBe(s.fx.people.mum.pubkey);
  });
  it('holds a historical winning handover that shortens the formerly accepted chain', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), floor = s.fx.recordEvents[0]!;
    let candidate: VerifiedEvent | undefined;
    for (let nonce = 0; nonce < 1000; nonce++) {
      const record = nextRecord(s, { version: 1, handover_to: s.fx.people.dad.pubkey, nonce });
      if (record.id < floor.id) { candidate = record; break; }
    }
    expect(candidate).toBeDefined(); expect(parseFamilyRecord(candidate!)).not.toBeNull(); familyCarrier(s, candidate!);
    expectReason(() => trial(s, snapshot), 'missing-record'); expect(snapshot.records.map(record => record.version)).toEqual([1, 2]);
  });
  it('honors a held managing handover when judging newly revealed records', async () => {
    const s = scenario(); s.standardFamily();
    const handed = nextRecord(s, { version: 2, handover_to: s.fx.people.dad.pubkey }); s.fx.recordEvents.splice(1, 1, handed);
    const snapshot = await baseline(s), wrong = nextRecord(s), right = nextRecord(s, { managing: s.fx.people.dad.pubkey }, 'dad');
    expect(snapshot.ledger.record.handoverTo).toBe(s.fx.people.dad.pubkey); expect(parseFamilyRecord(right)).not.toBeNull();
    familyCarrier(s, wrong); expect(trial(s, snapshot).source.person).toBe(s.fx.people.mum.pubkey);
    familyCarrier(s, right); expectReason(() => trial(s, snapshot), 'missing-record');
  });
  it.each(['head', 'floor', 'outer', 'inner'] as const)('refuses typed EVENT barriers on proof authority or addressed wrapper (%s)', async target => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), scope = new OpeningScope();
    const opened = openDeviceEpochEnvelope(envelope(s, snapshot), s.fx.devices.dadPhone, scope);
    const id = target === 'head' ? snapshot.ledger.record.eventId : target === 'floor' ? snapshot.records[0]!.eventId : opened[target].id; scope.cancel();
    const barrier = { type: 'event', id, author: null, c: null, l: null, cause: null } as DeletedRow;
    expectReason(() => trial(s, snapshot, { barriers: [barrier] }), 'barred');
    expect(trial(s, snapshot, { barriers: [{ ...barrier, type: 'blob' }] }).source.person).toBe(s.fx.people.mum.pubkey);
  });
  it('excludes an EVENT-barred record carrier or original without suppressing independent BLOB identity', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), record = nextRecord(s), carrier = familyCarrier(s, record);
    for (const id of [record.id, carrier.id]) {
      const barrier = { type: 'event', id, author: null, c: null, l: null, cause: null } as DeletedRow;
      expect(trial(s, snapshot, { barriers: [barrier] }).source.person).toBe(s.fx.people.mum.pubkey);
      expectReason(() => trial(s, snapshot, { barriers: [{ ...barrier, type: 'blob' }] }), 'missing-record');
    }
  });
  it.each(['known-wrong', 'actual-manager', 'unknown-version'] as const)('handles common newer-format authority headers conservatively (%s)', async kind => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s);
    const signer = kind === 'known-wrong' ? 'dad' : 'mum';
    const record = nextRecord(s, { v: 2, managing: s.fx.people[signer].pubkey, ...(kind === 'unknown-version' ? { version: 'future' } : {}) }, signer);
    familyCarrier(s, record);
    if (kind === 'known-wrong') expect(trial(s, snapshot).source.person).toBe(s.fx.people.mum.pubkey);
    else expectReason(() => trial(s, snapshot), 'missing-record');
  });
  it.each([true, false])('settles accepted-cause erased predecessor evidence or holds an unstable dependency (stable=%s)', async stable => {
    const s = scenario(); s.selfBind('mumPhone'); s.selfBind('dadPhone'); const snapshot = await baseline(s);
    const author = s.fx.devices.mumPhone.pubkey, far = '1000';
    const entry = (counter: number, l: string, item: string) => s.fx.seal('mumPhone', 'mum', 'family', { type: 'entry', item: item.repeat(16), op: 'create', l, set: { date: '2026-01-01', mode: 'write', text: 'sequence' } }, counter);
    const erased = entry(3, far, '40'), later = entry(4, '20', '41'), cause = entry(5, stable ? '1100' : '30', '42');
    s.events.push(later, cause);
    const barrier: DeletedRow = { type: 'event', id: erased.id, author, c: 3, l: far, cause: cause.id, at: 0 };
    if (stable) {
      const proof = trial(s, snapshot, { barriers: [barrier] });
      expect(proof.ledger.status.get(later.id)).toEqual({ kind: 'refused', reason: 'sequence:not-increasing' });
      expect(proof.ledger.status.get(cause.id)?.kind).toBe('accepted'); expect(proof.ledger.facts.has(erased.id)).toBe(false);
    } else expectReason(() => trial(s, snapshot, { barriers: [barrier] }), 'missing-proof');
  });
  it('includes a prior accepted capsule after a failed live refold, even when the new bundle omits its removal epoch', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), v = s.fx.vaults.mum, tier = v.tiers.family!, removalEpoch = epochId(2, v.root);
    const original = s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, s.fx.keyFor); expect(opened.ok).toBe(true);
    if (!opened.ok) throw Error('fixture removal must decrypt');
    const removal = sealFact({ key: s.fx.devices.dadPhone, tierId: tier, epochId: removalEpoch, tierKey: tierKey(v.root, removalEpoch, tier), content: opened.fact.content,
      counter: readFactTags(original)!.counter, createdAt: 1800000000, rng: insecureSeededRng('prior-accepted-removal') });
    s.events.splice(s.events.indexOf(original), 1, removal);
    // Without the previously accepted knowledge, this incomplete view would incorrectly regard the source as live.
    expect(trial(s, snapshot).source.person).toBe(s.fx.people.mum.pubkey);
    const store = memoryKeyStore(), bytes = tierKey(v.root, removalEpoch, tier);
    await store.put(`epoch-set:${tier}`, utf8(JSON.stringify({ v: 1, familyId: s.fx.familyId, recipientPerson: s.fx.people.dad.pubkey, vaultOwner: v.owner, vaultId: v.vaultId, tierId: tier, tierClass: 'family', epochs: { [removalEpoch]: toHex(bytes) },
      receipt: { record: snapshot.ledger.record.eventId, recipientBinding: snapshot.ledger.devices.get(s.fx.devices.dadPhone.pubkey)!.bindingFactId, senderBinding: s.events[0]!.id, sender: s.fx.devices.mumPhone.pubkey, outer: '33'.repeat(32) } })));
    bytes.fill(0); const actual = await loadKeyRing({ records: [s.fx.record], keyStore: memoryKeyStore(), record: s.fx.record, vaultConfigs: new Map() }), scope = new OpeningScope(), reads = new EpochProtectedReads(store, scope, () => {});
    try {
      const fresh = await freshEpochBaseline({ keyPrimitives, reads, actual, record: s.fx.record, records: s.fx.records, vaultConfigs: new Map(), person: s.fx.people.dad.pubkey, scope });
      const accepted: KeyLookup = (t, e) => fresh.keyFor(t, e) ?? dadKeys(s)(t, e);
      expectReason(() => trial(s, snapshot, { baseline: accepted }), 'sender-not-bound'); fresh.check();
      expect(actual.keyFor(tier, removalEpoch)).toBeNull(); expect(snapshot.ledger.devices.has(s.fx.devices.mumPhone.pubkey)).toBe(false);
    } finally { scope.cancel(); actual.close(); await reads.drain(); }
  });
  it('holds a newly readable authorized private config before ordinary refold can discover its additional keys', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), v = s.fx.vaults.mum, privateTier = v.tiers.private!;
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '79'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: {} } });
    const accepted: KeyLookup = (tier, epoch) => tier === privateTier ? s.fx.keyFor(tier, epoch) : dadKeys(s)(tier, epoch);
    expectReason(() => trial(s, snapshot, { baseline: accepted }), 'missing-proof');
  });
  it('does not let an unauthorized family-tier config manufacture a readiness hold', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), v = s.fx.vaults.mum;
    s.fact('mumPhone', 'mum', 'family', { type: 'vault.config', item: '79'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: {} } });
    expect(trial(s, snapshot).source.person).toBe(s.fx.people.mum.pubkey);
  });
  it('holds when fresh accepted config names a held historical root that reveals a source removal', async () => {
    const s = scenario(); s.standardFamily(); const snapshot = await baseline(s), v = s.fx.vaults.mum, tier = v.tiers.family!, privateTier = v.tiers.private!;
    const historicalRoot = 'ab'.repeat(32), fingerprint = rootFingerprint(historicalRoot), historicalEpoch = epochId(1, historicalRoot);
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '79'.repeat(16), op: 'create', set: { vault: v.vaultId,
      roots: { [fingerprint]: { created: '1' } }, tiers: { [tier]: { name: 'family', members: [], epochs: [{ id: historicalEpoch, root_fp: fingerprint }] } } } });
    const original = s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), decoded = openFact(original, s.fx.keyFor); if (!decoded.ok) throw Error('fixture removal must decrypt');
    const hidden = sealFact({ key: s.fx.devices.dadPhone, tierId: tier, epochId: historicalEpoch, tierKey: tierKey(historicalRoot, historicalEpoch, tier), content: decoded.fact.content,
      counter: readFactTags(original)!.counter, createdAt: 1800000000, rng: insecureSeededRng('config-hidden-cut') }); s.events.splice(s.events.indexOf(original), 1, hidden);
    const store = memoryKeyStore(); await store.put(rootKeyName(v.vaultId, fingerprint), fromHex(historicalRoot, 32));
    const ownEpoch = epochId(1, v.root); for (const t of [tier, privateTier]) await store.put(epochKeyName(t, ownEpoch), tierKey(v.root, ownEpoch, t));
    const scope = new OpeningScope(), actual = await loadKeyRing({ records: [s.fx.record], keyStore: memoryKeyStore(), record: s.fx.record, vaultConfigs: new Map() }), reads = new EpochProtectedReads(store, scope, () => {});
    try {
      const fresh = await freshEpochBaseline({ keyPrimitives, reads, actual, record: s.fx.record, records: s.fx.records, vaultConfigs: new Map(), person: s.fx.people.dad.pubkey, scope });
      const accepted: KeyLookup = (t, e) => fresh.keyFor(t, e) ?? dadKeys(s)(t, e);
      expect(openFact(hidden, accepted)).toMatchObject({ ok: false, reason: 'no-key' });
      expectReason(() => trial(s, snapshot, { baseline: accepted }), 'missing-proof'); fresh.check();
      const ledger = buildLedger({ removals: [], events: s.events, records: snapshot.records, keyFor: accepted, tierIndex: s.fx.tierIndex });
      const config = foldedConfigs({ records: snapshot.records, model: buildModel(ledger), ledger }); expect(config.has(v.vaultId)).toBe(true);
      const expanded = await loadKeyRing({ records: [s.fx.record], keyStore: store, record: s.fx.record, vaultConfigs: config, recipientPerson: s.fx.people.dad.pubkey });
      try {
        expect(openFact(hidden, expanded.keyFor).ok).toBe(true);
        const complete = buildLedger({ removals: [], events: s.events, records: snapshot.records, keyFor: (t, e) => expanded.keyFor(t, e) ?? dadKeys(s)(t, e), tierIndex: s.fx.tierIndex });
        expect(complete.identityCuts(s.fx.devices.mumPhone.pubkey, s.fx.people.mum.pubkey)).toHaveLength(1);
      } finally { expanded.close(); }
      expect(snapshot.ledger.devices.has(s.fx.devices.mumPhone.pubkey)).toBe(false);
    } finally { scope.cancel(); actual.close(); await reads.drain(); }
  });
});

// 02 §4: what an unfinished removal here holds back is only what would be sent to such a device.
describe('an audience delivery from a device that this one only holds back', () => {
  it('is proved and taken as before, while nothing would be sent to that device', async () => {
    const s = scenario({}, { audience: audienceRecord }); s.standardFamily();
    const all: KeyLookup = (tier, epoch) => s.fx.keyFor(tier, epoch), read = await baseline(s, all), phone = s.fx.devices.mumPhone.pubkey, frozen = { ...read, ledger: { ...read.ledger, heldBack: new Set([phone]) } };
    const scope = new OpeningScope(), caches = emptyCaches(), device = s.fx.devices.dadPhone.pubkey, person = s.fx.people.dad.pubkey;
    try {
      expect(removalNamedDevices(frozen.ledger).has(phone)).toBe(true);
      const opened = openDeviceEpochEnvelope(envelope(s, frozen, { tierName: 'audience', epochs: [1] }), s.fx.devices.dadPhone, scope);
      const proof = proveDeviceEpoch({ snapshot: frozen, events: s.events, barriers: [], person, device, envelope: opened, vaultConfigs: foldedConfigs(frozen), baseline: all, tierIndex: s.fx.tierIndex, caches, scope });
      expect(() => checkEpochRefold({ frozen, candidate: frozen, proof, person, device, envelope: opened, barriers: [], caches, scope })).not.toThrow();
    } finally { scope.cancel(); }
  });
});

// Ruling 6 (06 §6): the refold judges a removal-named sender as the first proof did, so a removal that folds in between the two is not taken (F2).
describe('an audience delivery at refold', () => {
  it('refuses a sender a removal newly names, as the first proof does; with no removal the refold passes', async () => {
    const s = scenario({}, { audience: audienceRecord }); s.standardFamily();
    const all: KeyLookup = (tier, epoch) => s.fx.keyFor(tier, epoch), frozen = await baseline(s, all);
    const scope = new OpeningScope(), caches = emptyCaches(), device = s.fx.devices.dadPhone.pubkey, person = s.fx.people.dad.pubkey;
    try {
      const opened = openDeviceEpochEnvelope(envelope(s, frozen, { tierName: 'audience', epochs: [1] }), s.fx.devices.dadPhone, scope);
      const proof = proveDeviceEpoch({ snapshot: frozen, events: s.events, barriers: [], person, device, envelope: opened, vaultConfigs: foldedConfigs(frozen), baseline: all,
        tierIndex: s.fx.tierIndex, caches, scope });
      const refold = (candidate: Snapshot | null) => () => checkEpochRefold({ frozen, candidate, proof, person, device, envelope: opened, barriers: [], caches, scope });
      expect(refold(await baseline(s, all))).not.toThrow();
      // A removal of Mum's phone that no batch carries yet: pending, so the phone is still bound but named.
      s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(s.fx.devices.mumPhone.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
      const candidate = await baseline(s, all);
      expect(removalNamedDevices(candidate.ledger).has(s.fx.devices.mumPhone.pubkey)).toBe(true);
      expectReason(refold(candidate), 'sender-not-bound');
    } finally { scope.cancel(); }
  });
});
