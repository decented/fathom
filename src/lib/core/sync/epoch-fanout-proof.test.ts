import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey } from '../events/fact-event';
import type { OpenResult } from '../events/seal';
import { wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { parseFamilyRecord } from '../family/record';
import { epochIndexName, epochKeyName, loadKeyRing, rootKeyName } from '../keys/keyring';
import { foldedConfigs } from '../keys/vault-configs';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { rebuild, type Snapshot } from '../pipeline/rebuild';
import { insecureSeededRng, memoryKeyStore, type KeyStore } from '../ports';
import type { DeletedRow, EventRow } from '../store/store';
import { inspectEpochHeld } from './device-epoch-held';
import { EpochProtectedReads, freshEpochBaseline } from './device-epoch-state';
import { captureSourceEpochPlan } from './epoch-fanout-inventory';
import { captureEpochFanoutTargets, checkEpochFanoutTupleCount, proveEpochFanout } from './epoch-fanout-proof';

type Scenario = ReturnType<typeof scenario>;
const keyPrimitives = { loadKeyRing, epochKeyName, epochIndexName, rootKeyName };
const caches = () => ({ verify: new Set<string>(), open: new Map<string, OpenResult>() });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0)) await close(); });
async function put(store: KeyStore, name: string, key: Uint8Array) { try { await store.put(name, key); } finally { key.fill(0); } }
function nextRecord(s: Scenario, change: (body: Record<string, unknown>) => void) {
  const last = s.fx.recordEvents.at(-1)!, body = JSON.parse(last.content) as Record<string, unknown>;
  body.version = (body.version as number) + 1; change(body);
  s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, created_at: last.created_at + 1, tags: [], content: JSON.stringify(body) }));
}
/** The next record version lists `device` for `person` too. */
const lists = (s: ReturnType<typeof scenario>, person: string, device: string): void => { nextRecord(s, body => { const devices = body.devices as Record<string, string[]>; devices[person] = [...(devices[person] ?? []), device]; }); };
async function setup(s = scenario(), includeRecipientKey = true) {
  if (!s.events.length) s.standardFamily();
  const store = memoryKeyStore(), own = s.fx.vaults.mum, other = s.fx.vaults.dad;
  await put(store, rootKeyName(own.vaultId, rootFingerprint(own.root)), fromHex(own.root, 32));
  const addRecipientKey = async () => {
    const epoch = epochId(1, other.root), tier = other.tiers.family!;
    await put(store, epochKeyName(tier, epoch), tierKey(other.root, epoch, tier));
    await put(store, epochIndexName(tier), utf8(JSON.stringify([epoch])));
  };
  if (includeRecipientKey) await addRecipientKey();
  const record = parseFamilyRecord(s.fx.recordEvents.at(-1)!)!;
  const actual = await loadKeyRing({ records: [], keyStore: store, record, vaultConfigs: new Map(), recipientPerson: own.owner });
  const snapshot = (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: own.owner, familyId: s.fx.familyId,
    keys: async () => actual, caches: caches() }))!;
  const scope = new OpeningScope(), check = () => scope.check(), reads = new EpochProtectedReads(store, scope, check);
  cleanups.push(async () => { scope.cancel(); actual.close(); await reads.drain(); });
  const configs = foldedConfigs(snapshot), get = vi.spyOn(store, 'get');
  const source = captureSourceEpochPlan({ snapshot, person: own.owner, device: s.fx.devices.mumPhone, configs, reads, check });
  const targets = captureEpochFanoutTargets(snapshot, source, check);
  expect(get).not.toHaveBeenCalled();
  const run = async (events: readonly VerifiedEvent[] = s.events, barriers: DeletedRow[] = []) => {
    const baseline = await freshEpochBaseline({ keyPrimitives, actual, reads, record, records: snapshot.records, vaultConfigs: configs, person: own.owner, scope });
    const held = inspectEpochHeld({ events: events.map(event => row(event)), parked: [] }, check);
    const ledger = proveEpochFanout({ snapshot, targets, events: held.facts, barriers, keyFor: baseline.keyFor, tierIndex: actual.tierIndex,
      vaultConfigs: configs, caches: caches(), scope, check });
    baseline.check(); return ledger;
  };
  return { s, store, actual, snapshot, scope, check, reads, source, targets, configs, get, run, addRecipientKey };
}
function row(event: VerifiedEvent): EventRow { return { id: event.id, wire: wireJson(event), kind: 9999, author: event.pubkey, v: null, c: null, authored: false, storedAt: 1 }; }
const extra = (seed: string) => newDeviceKey(insecureSeededRng(seed));
function bind(s: Scenario, owner: 'mum' | 'dad', device: string) {
  return s.fact(owner === 'mum' ? 'mumPhone' : 'dadPhone', owner, 'family', { type: 'device', item: deviceItemId(device), op: 'create',
    set: { device, label: 'Discovered device', platform: 'web' } });
}
const reason = (value: string) => expect.objectContaining({ reason: value });

/** Children's listed devices whose binding this harness cannot read (it holds no child root): they wait for a binding like any member's, since a child's devices
 * read the guardians' `family` tiers (04 §5, M4 task 10). */
const childWaiting = (snapshot: { ledger: { record: { children: readonly { pubkey: string }[]; devices: Record<string, string[]> }; devices: ReadonlyMap<string, unknown> } }): number => {
  const record = snapshot.ledger.record, children = new Set(record.children.map(child => child.pubkey));
  return Object.entries(record.devices).filter(([person]) => children.has(person)).flatMap(([, devices]) => devices).filter(device => !snapshot.ledger.devices.has(device)).length;
};

describe('private owner-family epoch disclosure readiness', () => {
  it('freezes real independently accepted recipient proof before fresh reads using only own root and the recipient family epoch', async () => {
    const h = await setup(), recipient = h.s.fx.devices.dadPhone.pubkey;
    expect(h.targets.recipients).toEqual([{ person: h.s.fx.people.dad.pubkey, device: recipient, binding: h.snapshot.ledger.devices.get(recipient)!.bindingFactId }]);
    expect(Object.isFrozen(h.targets)).toBe(true); expect(Object.isFrozen(h.targets.recipients)).toBe(true); expect(Object.isFrozen(h.targets.recipients[0])).toBe(true);
    expect(h.targets.waitingForBindings).toBe(childWaiting(h.snapshot));
    const ledger = await h.run(); expect(ledger.devices.get(recipient)?.bindingFactId).toBe(h.targets.recipients[0]!.binding);
    expect(await h.store.get(rootKeyName(h.s.fx.vaults.dad.vaultId, rootFingerprint(h.s.fx.vaults.dad.root)))).toBeNull();
    expect(h.actual.keyFor(h.s.fx.vaults.dad.tiers.private!, epochId(1, h.s.fx.vaults.dad.root))).toBeNull();
  });

  it('leaves out a device a rotation of the tier names as removed, even while this ledger still shows it bound (M4 task 10)', async () => {
    const { snapshot, source, targets, check } = await setup();
    const dad = targets.recipients.find(target => target.person === snapshot.ledger.record.guardians.find(g => g.pubkey !== source.person)!.pubkey)!.device;
    const marked = captureEpochFanoutTargets(snapshot, { ...source, metadata: { ...source.metadata, removed: [dad] } }, check);
    expect(marked.recipients.map(target => target.device)).not.toContain(dad);
    expect(marked.excluded).toEqual([dad]);
  });

  it('leaves out a device an accepted removal names before its batch makes it take effect, and before any rotation answers it (04 §6, M4 task 10)', async () => {
    const dad = extra('proof-removal-pending'), s = scenario({ dad: { key: dad, owner: 'dad' } });
    s.standardFamily(); bind(s, 'dad', dad.pubkey); lists(s, s.fx.people.dad.pubkey, dad.pubkey);
    const before = await setup(s);
    expect(before.targets.recipients.map(target => target.device)).toContain(dad.pubkey);
    // Dad's phone writes the removal; no batch carries it yet, so the ledger still shows the device bound.
    s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(dad.pubkey), op: 'edit', set: { removal: { cut: '0', by: 'device' } } });
    const after = await setup(s);
    expect(after.snapshot.ledger.devices.get(dad.pubkey)!.cut).toBeNull(); expect(after.snapshot.ledger.devices.get(dad.pubkey)!.cuts).toEqual([]);
    expect(after.targets.recipients.map(target => target.device)).not.toContain(dad.pubkey);
    expect(after.targets.recipients.map(target => target.device)).toContain(s.fx.devices.dadPhone.pubkey);
    await after.run();
  });

  it('includes every listed, bound device, excludes own-person devices, and sorts independently of directory order', async () => {
    const dad = extra('proof-extra-dad'), mum = extra('proof-extra-mum'), s = scenario({ dad: { key: dad, owner: 'dad' }, mum: { key: mum, owner: 'mum' } });
    s.standardFamily(); bind(s, 'dad', dad.pubkey); bind(s, 'mum', mum.pubkey); lists(s, s.fx.people.dad.pubkey, dad.pubkey);
    const h = await setup(s), recipients = h.targets.recipients;
    expect(recipients.map(target => target.device)).toEqual([dad.pubkey, s.fx.devices.dadPhone.pubkey].sort());
    expect(recipients.some(target => target.device === mum.pubkey)).toBe(false); await h.run();
  });

  it('leaves out a bound, live device the record does not list for its person, or lists for someone else (04 §5)', async () => {
    const one = extra('proof-unlisted'), two = extra('proof-elsewhere'), s = scenario({ one: { key: one, owner: 'dad' }, two: { key: two, owner: 'dad' } });
    s.standardFamily(); bind(s, 'dad', one.pubkey); bind(s, 'dad', two.pubkey); lists(s, s.fx.people.mum.pubkey, two.pubkey);
    const h = await setup(s);
    for (const device of [one, two]) expect(h.snapshot.ledger.devices.get(device.pubkey)).toMatchObject({ person: s.fx.people.dad.pubkey, cut: null });
    expect(h.targets.recipients.map(target => target.device)).toEqual([s.fx.devices.dadPhone.pubkey]);
    await h.run();
  });

  describe('attested devices of another guardian (the two-step join, M4 task 11c)', () => {
    /** Dad's new device, listed by the record but not bound here (its `device` fact is under a tier this device cannot read yet). */
    function joined(seed: string) {
      const s = scenario(), added = extra(seed).pubkey; s.standardFamily();
      nextRecord(s, body => { const devices = body.devices as Record<string, string[]>; devices[s.fx.people.dad.pubkey] = [...devices[s.fx.people.dad.pubkey]!, added]; });
      return { s, added, attestation: { person: s.fx.people.dad.pubkey, device: added, binding: 'ab'.repeat(32), batch: 'cd'.repeat(32) } };
    }
    it('delivers the family tier to exactly the attested device, citing the attested device fact, and does not count it as waiting', async () => {
      const { s, added, attestation } = joined('attested-listed');
      const h = await setup(s);
      expect(h.targets.recipients.map(target => target.device)).not.toContain(added);
      const waiting = h.targets.waitingForBindings;
      const targets = captureEpochFanoutTargets(h.snapshot, h.source, h.check, [attestation]);
      expect(targets.recipients.find(target => target.device === added)).toEqual({ person: attestation.person, device: added, binding: attestation.binding, attested: true });
      expect(targets.recipients.filter(target => target.attested)).toHaveLength(1);
      expect(targets.waitingForBindings).toBe(waiting - 1);
      // The proof re-captures with the same attestations and finds the same recipients.
      const baseline = await freshEpochBaseline({ keyPrimitives, actual: h.actual, reads: h.reads, record: h.snapshot.ledger.record, records: h.snapshot.records, vaultConfigs: h.configs, person: h.source.person, scope: h.scope });
      const held = inspectEpochHeld({ events: s.events.map(event => row(event)), parked: [] }, h.check);
      expect(() => proveEpochFanout({ snapshot: h.snapshot, targets, events: held.facts, barriers: [], keyFor: baseline.keyFor, tierIndex: h.actual.tierIndex,
        vaultConfigs: h.configs, caches: caches(), scope: h.scope, check: h.check })).not.toThrow();
    });
    it('never delivers on an attestation for an unlisted device, a child, the managing guardian itself, a removal-named device or another tier', async () => {
      const { s, added, attestation } = joined('attested-refused');
      const h = await setup(s);
      const devices = (list: readonly { device: string }[]) => list.map(target => target.device);
      const other = extra('attested-unlisted').pubkey;
      expect(devices(captureEpochFanoutTargets(h.snapshot, h.source, h.check, [{ ...attestation, device: other }]).recipients), 'not listed').not.toContain(other);
      expect(devices(captureEpochFanoutTargets(h.snapshot, h.source, h.check, [{ ...attestation, person: s.fx.people.sam.pubkey }]).recipients), 'a child').not.toContain(added);
      expect(devices(captureEpochFanoutTargets(h.snapshot, h.source, h.check, [{ ...attestation, person: s.fx.people.mum.pubkey }]).recipients), 'the source person').not.toContain(added);
      expect(devices(captureEpochFanoutTargets(h.snapshot, { ...h.source, metadata: { ...h.source.metadata, removed: [added] } }, h.check, [attestation]).recipients), 'a rotation answered it').not.toContain(added);
      expect(devices(captureEpochFanoutTargets(h.snapshot, { ...h.source, tierClass: 'audience', readers: [s.fx.people.sam.pubkey] }, h.check, [attestation]).recipients), 'not the family tier').not.toContain(added);
      // The attestation does not reach a guardian who is no longer managing: a record whose managing guardian is someone else gives it nothing.
    });
    it('stops once the binding folds: the folded device is an ordinary recipient, and an attestation of another device fact is ignored', async () => {
      const dadNew = extra('attested-folds'), s = scenario({ dadNew: { key: dadNew, owner: 'dad' } }); s.standardFamily();
      nextRecord(s, body => { const devices = body.devices as Record<string, string[]>; devices[s.fx.people.dad.pubkey] = [...devices[s.fx.people.dad.pubkey]!, dadNew.pubkey]; });
      bind(s, 'dad', dadNew.pubkey);
      const h = await setup(s), folded = h.snapshot.ledger.devices.get(dadNew.pubkey)!.bindingFactId;
      const stale = { person: s.fx.people.dad.pubkey, device: dadNew.pubkey, binding: 'ab'.repeat(32), batch: 'cd'.repeat(32) };
      const targets = captureEpochFanoutTargets(h.snapshot, h.source, h.check, [stale]);
      expect(targets.recipients.filter(target => target.device === dadNew.pubkey)).toEqual([{ person: s.fx.people.dad.pubkey, device: dadNew.pubkey, binding: folded }]);
      const same = captureEpochFanoutTargets(h.snapshot, h.source, h.check, [{ ...stale, binding: folded }]);
      expect(same.recipients.filter(target => target.device === dadNew.pubkey)).toEqual([{ person: s.fx.people.dad.pubkey, device: dadNew.pubkey, binding: folded }]);
    });
  });

  it('targets every other guardian\'s live devices for an audience tier, never a removal-named, signer-only or rotated-out one, nor an attested one (Ruling 6)', async () => {
    const pending = extra('audience-pending'), signer = extra('audience-signer-only'), rotated = extra('audience-rotated');
    const s = scenario({ pending: { key: pending, owner: 'dad' }, signer: { key: signer, owner: 'dad' }, rotated: { key: rotated, owner: 'dad' } });
    s.standardFamily();
    for (const device of [pending, signer, rotated]) bind(s, 'dad', device.pubkey);
    // A removal Dad's phone wrote that no batch carries yet, and a device that marked itself signer-only (02 §3).
    s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(pending.pubkey), op: 'edit', set: { removal: { cut: '0', by: 'device' } } });
    s.fact(signer, 'dad', 'family', { type: 'device', item: deviceItemId(signer.pubkey), op: 'edit', set: { signer_only: true } });
    const h = await setup(s), dad = s.fx.people.dad.pubkey, sam = s.fx.people.sam.pubkey;
    // Mum's audience tier, read by Dad (from the record) and Sam (chosen); a rotation of it already answered `rotated`.
    const audience = { ...h.source, tierClass: 'audience' as const, readers: [dad, sam].sort(), metadata: { ...h.source.metadata, removed: [rotated.pubkey] } };
    const targets = captureEpochFanoutTargets(h.snapshot, audience, h.check);
    expect(targets.recipients.map(target => target.device)).toEqual([s.fx.devices.dadPhone.pubkey]);
    expect(targets.excluded).toEqual([rotated.pubkey]);
    // An attestation of Dad's newly listed device never carries an audience tier: it is for the managing guardian's `family` tier only.
    const added = extra('audience-attested').pubkey;
    nextRecord(s, body => { const devices = body.devices as Record<string, string[]>; devices[dad] = [...devices[dad]!, added]; });
    const joined = await setup(s);
    const attested = captureEpochFanoutTargets(joined.snapshot, { ...joined.source, tierClass: 'audience', readers: [dad, sam].sort() }, joined.check,
      [{ person: dad, device: added, binding: 'ab'.repeat(32), batch: 'cd'.repeat(32) }]);
    expect(attested.recipients.map(target => target.device)).not.toContain(added);
    // The vault's owner is never a reader of its own audience tier.
    expect(() => captureEpochFanoutTargets(h.snapshot, { ...audience, readers: [h.source.person, dad].sort() }, h.check)).toThrowError(reason('invalid-local-state'));
  });

  it('counts directory-only hints once as waiting and never grants them recipient authority', async () => {
    const s = scenario(), hint = extra('proof-unbound').pubkey; s.standardFamily();
    nextRecord(s, body => { body.devices = { [s.fx.people.mum.pubkey]: [s.fx.devices.mumPhone.pubkey], [s.fx.people.dad.pubkey]: [s.fx.devices.dadPhone.pubkey, hint, hint], [s.fx.people.sam.pubkey]: [extra('proof-child-hint').pubkey] }; });
    const h = await setup(s); expect(h.targets.waitingForBindings).toBe(1 + childWaiting(h.snapshot)); expect(h.targets.recipients.map(target => target.device)).toEqual([s.fx.devices.dadPhone.pubkey]); await h.run();
  });

  it('does not turn a known wrong-person directory entry into a target or waiting binding', async () => {
    const s = scenario(); s.standardFamily();
    nextRecord(s, body => { body.devices = { [s.fx.people.mum.pubkey]: [s.fx.devices.mumPhone.pubkey], [s.fx.people.dad.pubkey]: [s.fx.devices.dadPhone.pubkey, s.fx.devices.mumPhone.pubkey] }; });
    const h = await setup(s); expect(h.targets.waitingForBindings).toBe(0); expect(h.targets.recipients).toHaveLength(1); await h.run();
  });

  it('refuses adopting a positive recipient proof opened only by freshly added protected keys', async () => {
    const h = await setup(undefined, false); expect(h.targets.recipients).toEqual([]); expect(h.targets.waitingForBindings).toBe(1 + childWaiting(h.snapshot));
    await h.addRecipientKey(); await expect(h.run()).rejects.toEqual(reason('state-not-ready'));
    expect(h.snapshot.ledger.devices.has(h.s.fx.devices.dadPhone.pubkey)).toBe(false);
  });

  it('refuses a newly held accepted listed target instead of silently extending the frozen target set', async () => {
    const device = extra('proof-late-target'), s = scenario({ device: { key: device, owner: 'dad' } }); s.standardFamily(); lists(s, s.fx.people.dad.pubkey, device.pubkey);
    const h = await setup(s); bind(s, 'dad', device.pubkey); await expect(h.run()).rejects.toEqual(reason('state-not-ready'));
  });

  it.each(['mumPhone', 'dadPhone'] as const)('refuses the entire invocation when held identity removal cuts %s after capture', async device => {
    const h = await setup(); h.s.removeByIdentity(device, device, device === 'mumPhone' ? 'mum' : 'dad', '0');
    await expect(h.run()).rejects.toEqual(reason(device === 'mumPhone' ? 'sender-not-bound' : 'state-not-ready'));
    expect(h.snapshot.ledger.devices.get(h.s.fx.devices[device].pubkey)?.cut).toBeNull();
  });

  it('retains old actual key knowledge of a late recipient cut when its fresh raw key disappears', async () => {
    const h = await setup(), v = h.s.fx.vaults.dad;
    h.s.removeByIdentity('dadPhone', 'dadPhone', 'dad', '0');
    await h.store.delete(epochKeyName(v.tiers.family!, epochId(1, v.root))); await h.store.delete(epochIndexName(v.tiers.family!));
    await expect(h.run()).rejects.toEqual(reason('state-not-ready'));
  });

  it('excludes an already cut recipient without reporting the directory hint as waiting', async () => {
    const s = scenario(); s.standardFamily(); s.removeByIdentity('dadPhone', 'dadPhone', 'dad', '0');
    const h = await setup(s); expect(h.targets.recipients).toEqual([]); expect(h.targets.waitingForBindings).toBe(childWaiting(h.snapshot)); await h.run();
  });

  it('refuses a newly held cross-person conflict instead of omitting its previously accepted target', async () => {
    const s = scenario(), device = extra('proof-conflicted-target'); s.standardFamily(); bind(s, 'dad', device.pubkey); lists(s, s.fx.people.dad.pubkey, device.pubkey);
    const h = await setup(s); expect(h.targets.recipients.some(target => target.device === device.pubkey)).toBe(true);
    bind(s, 'mum', device.pubkey); await expect(h.run()).rejects.toEqual(reason('state-not-ready'));
    expect(h.snapshot.ledger.conflicts.has(device.pubkey)).toBe(false);
  });

  it('excludes already accepted cross-person conflicts without reviving a directory-only hint', async () => {
    const s = scenario(), device = extra('proof-existing-conflict'); s.standardFamily(); bind(s, 'dad', device.pubkey); bind(s, 'mum', device.pubkey);
    nextRecord(s, body => { body.devices = { [s.fx.people.mum.pubkey]: [s.fx.devices.mumPhone.pubkey], [s.fx.people.dad.pubkey]: [device.pubkey] }; });
    const h = await setup(s); expect(h.snapshot.ledger.conflicts.has(device.pubkey)).toBe(true);
    expect(h.targets.recipients.some(target => target.device === device.pubkey)).toBe(false); expect(h.targets.waitingForBindings).toBe(0); await h.run();
  });

  it('leaves out 256 bound devices the record doesn\'t list, and they don\'t use up the room for the listed one', async () => {
    const s = scenario(); s.standardFamily();
    for (let index = 0; index < 256; index++) bind(s, 'dad', extra(`proof-recipient-limit-${index}`).pubkey);
    const h = await setup(s); expect(h.targets.recipients.map(target => target.device)).toEqual([s.fx.devices.dadPhone.pubkey]); await h.run();
  });

  it('refuses a held changed vault configuration without adopting the private model', async () => {
    const h = await setup(); h.s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: {
      vault: h.s.fx.vaults.mum.vaultId, roots: {}, tiers: {} } });
    await expect(h.run()).rejects.toEqual(reason('missing-proof')); expect(foldedConfigs(h.snapshot)).toEqual(h.configs);
  });

  it('refuses newly opened signed record knowledge before adopting new membership', async () => {
    const h = await setup(); nextRecord(h.s, body => { body.devices = {}; });
    h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record: h.s.fx.recordEvents.at(-1)! } });
    await expect(h.run()).rejects.toEqual(reason('missing-record'));
    expect(h.snapshot.ledger.record.eventId).toBe(h.targets.head);
  });

  it.each(['head', 'source', 'recipient'] as const)('rejects an EVENT barrier on the frozen %s proof and allows equal BLOB IDs', async part => {
    const h = await setup(), id = part === 'head' ? h.targets.head : part === 'source' ? h.targets.sourceBinding : h.targets.recipients[0]!.binding;
    const barrier: DeletedRow = { id, type: 'blob', author: null, c: null, at: 1 };
    await h.run(undefined, [barrier]); await expect(h.run(undefined, [{ ...barrier, type: 'event' }])).rejects.toEqual(reason('state-not-ready'));
  });

  it('uses actual parked wire headers rather than the retained kind column when a cut arrives', async () => {
    const h = await setup(), cut = h.s.removeByIdentity('dadPhone', 'dadPhone', 'dad', '0');
    const held = inspectEpochHeld({ events: h.s.events.filter(event => event.id !== cut.id).map(row), parked: [{ ...row(cut), reason: 'missing-key', since: 1, nextRetry: null }] }, h.check);
    expect(held.facts.some(event => event.id === cut.id)).toBe(true);
    await expect(h.run(held.facts)).rejects.toEqual(reason('state-not-ready'));
  });

  it.each(['guardian', 'child'] as const)('refuses a recipient device colliding with a current %s identity', async role => {
    const h = await setup(), record = h.snapshot.ledger.record, person = h.targets.recipients[0]!.device;
    // Role collision witness at the already accepted Snapshot boundary, independent of record parser policy.
    const malformed = { ...h.snapshot, ledger: { ...h.snapshot.ledger, record: { ...record,
      guardians: role === 'guardian' ? [...record.guardians, { ...record.guardians[1]!, pubkey: person }] : record.guardians,
      children: role === 'child' ? [...record.children, { ...record.children[0]!, pubkey: person }] : record.children } } } as Snapshot;
    expect(() => captureEpochFanoutTargets(malformed, h.source, h.check)).toThrowError(reason('invalid-local-state'));
  });

  it('counts duplicate directory occurrences before deduplication and refuses without protected reads', async () => {
    const h = await setup(), record = h.snapshot.ledger.record;
    const oversized = { ...h.snapshot, ledger: { ...h.snapshot.ledger, record: { ...record,
      devices: { [h.s.fx.people.dad.pubkey]: Array(16385).fill(extra('proof-duplicate-hint').pubkey) } } } } as Snapshot;
    expect(() => captureEpochFanoutTargets(oversized, h.source, h.check)).toThrowError(reason('scope-too-large')); expect(h.get).not.toHaveBeenCalled();
  });

  it('refuses a changed exact binding basis and changed head before the full trial', async () => {
    const h = await setup();
    expect(() => captureEpochFanoutTargets(h.snapshot, { ...h.source, binding: 'ab'.repeat(32) }, h.check)).toThrowError(reason('state-not-ready'));
    expect(() => captureEpochFanoutTargets(h.snapshot, { ...h.source, head: 'cd'.repeat(32) }, h.check)).toThrowError(reason('state-not-ready'));
    expect(h.get).not.toHaveBeenCalled();
  });

  it('checks cancellation during synchronous capture and before trial', async () => {
    const h = await setup(); h.scope.cancel();
    expect(() => captureEpochFanoutTargets(h.snapshot, h.source, h.check)).toThrow(); await expect(h.run()).rejects.toThrow();
  });

  it('bounds the actual recipient/chunk product and rejects invalid chunk counts', async () => {
    const h = await setup(); checkEpochFanoutTupleCount(h.targets, 5);
    const maximum = { ...h.targets, recipients: Array(256).fill(h.targets.recipients[0]!) };
    checkEpochFanoutTupleCount(maximum, 5);
    expect(() => checkEpochFanoutTupleCount({ ...maximum, recipients: [...maximum.recipients, h.targets.recipients[0]!] }, 5)).toThrowError(reason('scope-too-large'));
    for (const count of [0, 6, 1.5, NaN]) expect(() => checkEpochFanoutTupleCount(h.targets, count)).toThrowError(reason('invalid-local-state'));
  });
});
