import { afterEach, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex, toHex, utf8 } from '../bytes';
import { readFactTags } from '../events/fact-event';
import { sealFact } from '../events/seal';
import { epochSetName } from '../keys/epoch-set';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { buildLedger } from '../model/ledger';
import { buildModel } from '../model/model';
import { OpeningScope } from '../opening';
import { insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { DeviceSetupReads } from './device-setup-store';
import { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { captureDeviceSetupTargetKnowledge } from './device-setup-target-knowledge';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
function harness() {
  const s = scenario(); s.standardFamily(); const ledger = buildLedger(s.input()), snapshot = { records: s.fx.records, ledger, model: buildModel(ledger), highWater: '0' };
  const scope = new OpeningScope(), source = memoryKeyStore(), store = memoryStore(), reads = new DeviceSetupReads(store, scope, () => {}), reader = new DeviceSetupProtectedRead({ source, reads, scope, check() {} });
  const frontier = [s.fx.vaults.mum, s.fx.vaults.sam, s.fx.vaults.ada].map(vault => ({ vault: vault.vaultId, fp: rootFingerprint(vault.root), bytes: fromHex(vault.root, 32) }));
  const args = { snapshot, person: s.fx.people.mum.pubkey, frontier, facts: [...s.events], reader, scope, check() {} };
  const run = async () => { const result = await captureDeviceSetupTargetKnowledge(args); cleanup.push(() => result.close()); return result; };
  cleanup.push(async () => { await reader.close(); scope.cancel(); for (const root of frontier) root.bytes.fill(0); await store.close(); });
  const vault = s.fx.vaults.mum, tier = vault.tiers.family!, epoch = epochId(1, vault.root);
  const capsule = (epochs: Record<string, string>, overrides: Record<string, unknown> = {}) => utf8(JSON.stringify({ v: 1, familyId: s.fx.familyId,
    recipientPerson: args.person, vaultOwner: args.person, vaultId: vault.vaultId, tierId: tier, tierClass: 'family', epochs,
    receipt: Object.fromEntries(['record', 'recipientBinding', 'senderBinding', 'sender', 'outer'].map(field => [field, '11'.repeat(32)])), ...overrides }));
  return { s, source, reader, scope, args, run, vault, tier, epoch, capsule };
}
it('keeps a wholly absent protected view empty without adopting candidate roots or writing repairs', async () => {
  const h = harness(), put = vi.spyOn(h.source, 'put'), remove = vi.spyOn(h.source, 'delete'), result = await h.run();
  expect(result.keyFor(h.tier, h.epoch)).toBeNull(); expect(result.presence.every(root => !root.indexed && !root.present)).toBe(true);
  expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); result.close(); expect(() => result.keyFor(h.tier, h.epoch)).toThrow();
});
for (const present of [false, true]) it(`derives negative knowledge only from an actual present root, indexed root present=${present}`, async () => {
  const h = harness(), fp = rootFingerprint(h.vault.root); await h.source.put(rootsIndexName(h.vault.vaultId), utf8(JSON.stringify([fp])));
  if (present) await h.source.put(rootKeyName(h.vault.vaultId, fp), fromHex(h.vault.root, 32));
  const result = await h.run(), key = result.keyFor(h.tier, h.epoch); expect(key).toEqual(present ? tierKey(h.vault.root, h.epoch, h.tier) : null); key?.fill(0);
});
it('captures a raw unindexed epoch referenced only by an encrypted held fact header', async () => {
  const h = harness(), root = '42'.repeat(32), epoch = epochId(7, root), key = tierKey(root, epoch, h.tier);
  try {
    h.args.facts.push(sealFact({ key: h.s.fx.devices.mumPhone, tierId: h.tier, epochId: epoch, tierKey: key, counter: 99, createdAt: 1800000000,
      content: { v: 1, type: 'entry', item: '31'.repeat(16), op: 'create', l: '99', set: { text: 'header knowledge' } }, rng: insecureSeededRng('negative-header') }));
    await h.source.put(epochKeyName(h.tier, epoch), key); const result = await h.run(), first = result.keyFor(h.tier, epoch), second = result.keyFor(h.tier, epoch);
    expect(first).toEqual(key); expect(second).toEqual(key); expect(first).not.toBe(second); first?.fill(0); expect(second).toEqual(key); second?.fill(0);
  } finally { key.fill(0); }
});
for (const carrier of ['raw', 'capsule', 'both'] as const) it(`refuses ${carrier} protected keys that disagree with a candidate root before any positive precedence`, async () => {
  const h = harness(), wrong = '42'.repeat(32);
  if (carrier !== 'capsule') await h.source.put(epochKeyName(h.tier, h.epoch), fromHex(wrong, 32));
  if (carrier !== 'raw') await h.source.put(epochSetName(h.tier), h.capsule({ [h.epoch]: wrong }));
  await expect(h.run()).rejects.toMatchObject({ reason: 'key-conflict' }); expect(await h.source.get(rootKeyName(h.vault.vaultId, rootFingerprint(h.vault.root)))).toBeNull();
});
it('retains accepted capsule-only keys for unknown root epochs without claiming a root is present', async () => {
  const h = harness(), epoch = epochId(3, '42'.repeat(32)), key = '43'.repeat(32); await h.source.put(epochSetName(h.tier), h.capsule({ [epoch]: key }));
  const result = await h.run(), found = result.keyFor(h.tier, epoch); expect(found && toHex(found)).toBe(key); found?.fill(0); expect(result.presence.every(root => !root.present)).toBe(true);
});
it('refuses raw/capsule disagreement even when neither key belongs to a candidate root', async () => {
  const h = harness(), epoch = epochId(3, '42'.repeat(32)); await h.source.put(epochSetName(h.tier), h.capsule({ [epoch]: '43'.repeat(32) }));
  await h.source.put(epochKeyName(h.tier, epoch), fromHex('44'.repeat(32), 32)); await expect(h.run()).rejects.toMatchObject({ reason: 'key-conflict' });
});
for (const [overrides, reason] of [[{ v: 2 }, 'newer-format'], [{ recipientPerson: '44'.repeat(32) }, 'context'], [{ tierClass: 'private' }, 'malformed']] as const) it(`retains a ${reason} capsule as a hold`, async () => {
  const h = harness(); await h.source.put(epochSetName(h.tier), h.capsule({ [h.epoch]: '43'.repeat(32) }, overrides)); await expect(h.run()).rejects.toMatchObject({ reason });
});
for (const value of ['{}', '[null]', '["invalid-epoch"]', '\uFEFF[]']) it(`refuses malformed epoch indexes ${JSON.stringify(value)}`, async () => {
  const h = harness(); await h.source.put(epochIndexName(h.tier), utf8(value)); await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' });
});
it('takes an index of more than 256 epochs, and counts every entry of one past the bound', async () => {
  const many = harness(); await many.source.put(epochIndexName(many.tier), utf8(JSON.stringify(Array.from({ length: 257 }, () => many.epoch)))); await many.run();
  const h = harness(); await h.source.put(epochIndexName(h.tier), utf8(JSON.stringify(Array.from({ length: 4097 }, () => 'e1-1'))));
  await expect(h.run()).rejects.toMatchObject({ reason: 'scope-too-large' });
});
for (const indexed of [true, false]) it(`holds protected other-adult roots outside the authenticated target frontier (${indexed})`, async () => {
  const h = harness(), other = h.s.fx.vaults.dad, fp = rootFingerprint(other.root);
  if (indexed) await h.source.put(rootsIndexName(other.vaultId), utf8(JSON.stringify([fp]))); else await h.source.put(rootKeyName(other.vaultId, fp), fromHex(other.root, 32));
  await expect(h.run()).rejects.toMatchObject({ reason: 'history-not-ready' });
});
it('owns candidate root bytes before the first provider callback and keeps caller mutation from changing the audit', async () => {
  const h = harness(), get = h.source.get.bind(h.source); await h.source.put(rootKeyName(h.vault.vaultId, rootFingerprint(h.vault.root)), fromHex(h.vault.root, 32));
  vi.spyOn(h.source, 'get').mockImplementation(async name => { for (const root of h.args.frontier) root.bytes.fill(0); return get(name); });
  const result = await h.run(), key = result.keyFor(h.tier, h.epoch); expect(key).toEqual(tierKey(h.vault.root, h.epoch, h.tier)); key?.fill(0);
});

it('retains an unindexed canonical first epoch for a non-frontier adult tier without adopting its root', async () => {
  const h = harness(), vault = h.s.fx.vaults.dad, tier = vault.tiers.private!, epoch = epochId(1, vault.root), key = tierKey(vault.root, epoch, tier);
  try {
    expect(h.args.facts.some(event => readFactTags(event)?.tierId === tier)).toBe(false);
    await h.source.put(epochKeyName(tier, epoch), key); const result = await h.run(), held = result.keyFor(tier, epoch);
    expect(held).toEqual(key); held?.fill(0); expect(result.presence.some(root => root.vault === vault.vaultId)).toBe(false);
    expect(await h.source.get(rootKeyName(vault.vaultId, rootFingerprint(vault.root)))).toBeNull();
  } finally { key.fill(0); }
});

it('captures capsule family context before the first provider can mutate the supplied snapshot', async () => {
  const h = harness(), record = structuredClone(h.args.snapshot.ledger.record), records = h.args.snapshot.records.map(value => value.eventId === record.eventId ? record : value);
  h.args.snapshot = { ...h.args.snapshot, records, ledger: { ...h.args.snapshot.ledger, record } };
  const expected = tierKey(h.vault.root, h.epoch, h.tier); await h.source.put(epochSetName(h.tier), h.capsule({ [h.epoch]: toHex(expected) }));
  const get = h.source.get.bind(h.source); vi.spyOn(h.source, 'get').mockImplementation(async name => { record.familyId = '42'.repeat(16); return get(name); });
  const result = await h.run(), key = result.keyFor(h.tier, h.epoch); expect(key).toEqual(expected); key?.fill(0); expected.fill(0);
});
