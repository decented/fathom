import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent } from 'nostr-tools/pure';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex, utf8 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { openFact, sealFact } from '../events/seal';
import { deviceItemId } from '../facts/fields';
import { epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { buildLedger } from '../model/ledger';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { buildDeviceSetupRoot, openDeviceSetupMessage } from './device-setup-message';
import { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { DeviceSetupReads } from './device-setup-store';
import { deriveDeviceSetupTargetBasis, deriveDeviceSetupTargetCompletedBasis } from './device-setup-target-basis';
import { captureDeviceSetupChain } from './device-setup-chain';
import { encodeDeviceSetupQr } from './device-setup-qr';
import { openDeviceRecordEnvelope } from './device-record-envelope';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr), accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture staging');
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } });
  const scope = new OpeningScope(), reads = new DeviceSetupReads(target.store, scope, () => {}); cleanup.push(async () => { scope.cancel(); await reads.drain(); });
  const run = (negativeKeyFor: Parameters<typeof deriveDeviceSetupTargetBasis>[0]['negativeKeyFor'] = () => null, protectedReader?: DeviceSetupProtectedRead, durableChain?: readonly string[]) => deriveDeviceSetupTargetBasis({ qr: issued.qr,
    originalChain: h.s.fx.recordEvents.map(wireJson), device: target.device, person: target.row.person, rawStore: target.store, reads, negativeKeyFor, protectedReader, durableChain, scope, check() {} });
  const rootRows = incoming.filter(row => row.kind === 1059).flatMap(row => {
    try { const opened = openDeviceSetupMessage(row.wire, target.device, scope, () => {}); return opened.kind === 'root' ? [{ row, opened }] : []; }
    catch { return []; }
  });
  const add = async (wire: string) => { const event = verifySignedEvent(parseWire(wire))!, tags = readFactTags(event); await target.store.commit({ events: { put: [{ id: event.id, wire, kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } }); };
  const root = (vault = h.s.fx.vaults.mum, binding = bound.fact, sender = h.s.fx.devices.mumPhone, raw = vault.root) => {
    const bytes = fromHex(raw, 32); try { return buildDeviceSetupRoot({ device: sender, recipient: target.device.pubkey, vault: vault.vaultId, root: bytes,
      recipientBinding: binding, rng: insecureSeededRng('target-basis-extra-' + vault.vaultId + binding + sender.pubkey + raw), clock: h.clock, scope, check() {} }); } finally { bytes.fill(0); }
  };
  return { ...h, target, issued, bound, scope, reads, run, incoming, rootRows, add, root };
}

it('independently derives the complete own and linked-child frontier from actual signed source staging without root installation', async () => {
  const h = await harness(), before = await h.target.store.readAll(), put = vi.spyOn(h.target.keys, 'put'), result = await h.run();
  const expected = [h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada].map(vault => ({ vault: vault.vaultId, fp: rootFingerprint(vault.root) })).sort((a, b) => a.vault < b.vault ? -1 : 1);
  expect(result.frontier).toEqual(expected); expect(result.recipientBinding).toBe(h.bound.fact); expect(result.sourceBinding).toBe(h.source.snapshot()!.ledger.devices.get(h.s.fx.devices.mumPhone.pubkey)!.bindingFactId);
  expect(result.chain.wires).toEqual(h.s.fx.recordEvents.map(wireJson)); expect(result.digest).toBe(h.bound.frontier);
  expect(await h.target.store.readAll()).toEqual(before); expect(put).not.toHaveBeenCalled();
  for (const tuple of expected) expect(await h.target.keys.get(rootKeyName(tuple.vault, tuple.fp))).toBeNull();
  expect(await h.target.store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(h.target.row.id))?.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('holds a missing promised root rather than accepting a favorable delivered subset', async () => {
  const h = await harness(), missing = h.rootRows.find(root => root.opened.vault === h.s.fx.vaults.sam.vaultId)!;
  await h.target.store.commit({ events: { del: [missing.row.id] } }); await expect(h.run()).rejects.toMatchObject({ reason: 'no-root' });
});
it('refuses an extra other-adult root even when correctly encrypted and signed by the pinned source', async () => {
  const h = await harness(); await h.add(h.root(h.s.fx.vaults.dad).wire); await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' });
});
it('rejects a genuine root from another source before using its candidate material', async () => {
  const h = await harness(); await h.add(h.root(h.s.fx.vaults.mum, h.bound.fact, h.s.fx.devices.dadPhone).wire);
  await expect(h.run()).rejects.toMatchObject({ reason: 'sender-not-bound' });
});
it('requires exact recipient binding equality across every independently verified root envelope', async () => {
  const h = await harness(); await h.add(h.root(h.s.fx.vaults.mum, 'ab'.repeat(32)).wire); await expect(h.run()).rejects.toMatchObject({ reason: 'recipient-not-bound' });
});
it.each(['outer', 'inner', 'record', 'binding'] as const)('preserves typed event-barrier knowledge for %s evidence', async evidence => {
  const h = await harness(), root = h.rootRows[0]!, id = evidence === 'outer' ? root.row.id : evidence === 'inner' ? root.opened.inner.id
    : evidence === 'record' ? h.s.fx.recordEvents[0]!.id : h.bound.fact;
  const barrier = { type: 'event' as const, id, author: null, c: null, at: 0 };
  await h.target.store.commit({ deleted: { put: [{ ...barrier, type: 'blob' }] } }); expect(await h.run()).toMatchObject({ recipientBinding: h.bound.fact });
  await h.target.store.commit({ deleted: { put: [barrier] } }); await expect(h.run()).rejects.toMatchObject({ reason: evidence === 'binding' ? 'recipient-not-bound' : 'barred' });
});
it('restarts from the fixed QR prefix when a consecutive extension is revealed only by an encrypted family fact', async () => {
  const h = await harness(), record = h.s.fx.signAs('mum', { kind: 4464, tags: [], created_at: h.clock.nowSeconds(),
    content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3 }) });
  const saved = await h.source.save({ vaultOwner: h.target.row.person, tierName: 'family', content: { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record } } });
  expect(saved.ok).toBe(true);
  const facts = (await h.sourceStore.events()).filter(row => row.kind === 4460); await h.target.store.commit({ events: { put: facts.map(row => ({ ...row, authored: false, imported: true })) } });
  const result = await h.run(); expect(result.chain.pin.head).toBe(record.id); expect(result.chain.wires.slice(0, 2)).toEqual(h.s.fx.recordEvents.map(wireJson)); expect(result.recipientBinding).toBe(h.bound.fact);
});
for (const kind of ['gap', 'newer'] as const) it(`holds signed ${kind} records revealed only by encrypted fact carriers`, async () => {
  const h = await harness(), record = h.s.fx.signAs('mum', { kind: 4464, tags: [], created_at: h.clock.nowSeconds(),
    content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), v: kind === 'newer' ? 2 : 1, version: kind === 'gap' ? 4 : 3 }) });
  expect((await h.source.save({ vaultOwner: h.target.row.person, tierName: 'family', content: { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record } } })).ok).toBe(true);
  const facts = (await h.sourceStore.events()).filter(row => row.kind === 4460); await h.target.store.commit({ events: { put: facts.map(row => ({ ...row, authored: false, imported: true })) } });
  await expect(h.run()).rejects.toMatchObject({ reason: kind === 'newer' ? 'missing-record' : 'state-not-ready' });
});
for (const carrier of ['direct', 'wrapped', 'fact'] as const) it(`ignores a known wrong-manager newer record consistently through ${carrier} input`, async () => {
  const h = await harness(), record = h.s.fx.signAs('dad', { kind: 4464, tags: [], created_at: h.clock.nowSeconds(),
    content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), v: 2, version: 3 }) });
  if (carrier === 'direct') await h.add(wireJson(record));
  if (carrier === 'wrapped') {
    // The v1 producer deliberately refuses future records; construct the genuine existing
    // encrypted wire format to test the decoder's supported newer-header behavior.
    const rng = insecureSeededRng('wrong-manager-newer-wrap'), sender = h.s.fx.devices.mumPhone, target = h.target.device.pubkey;
    const conversation = nip44.getConversationKey(sender.secretKey, target), ephemeral = newDeviceKey(rng), outerKey = nip44.getConversationKey(ephemeral.secretKey, target);
    try {
      const seal = finalizeEvent({ kind: 13, created_at: h.clock.nowSeconds(), tags: [], content: nip44.encrypt(wireJson(record), conversation, rng.bytes(32)) }, sender.secretKey);
      const event = verifySignedEvent(finalizeEvent({ kind: 1059, created_at: h.clock.nowSeconds(), tags: [['p', target]], content: nip44.encrypt(wireJson(verifySignedEvent(seal)!), outerKey, rng.bytes(32)) }, ephemeral.secretKey))!;
      const wire = wireJson(event); expect(openDeviceRecordEnvelope(wire, h.target.device, h.scope)).toMatchObject({ newer: true, record }); await h.add(wire);
    } finally { conversation.fill(0); ephemeral.secretKey.fill(0); outerKey.fill(0); }
  }
  if (carrier === 'fact') {
    expect((await h.source.save({ vaultOwner: h.target.row.person, tierName: 'family', content: { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record } } })).ok).toBe(true);
    const facts = (await h.sourceStore.events()).filter(row => row.kind === 4460); await h.target.store.commit({ events: { put: facts.map(row => ({ ...row, authored: false, imported: true })) } });
  }
  expect(await h.run()).toMatchObject({ recipientBinding: h.bound.fact });
});
it('restarts a provisional interior fork from the fixed QR base even when the selected head ID stays unchanged', async () => {
  const h = await harness(), content = JSON.parse(h.s.fx.recordEvent.content), make = (version: number, at: number) => h.s.fx.signAs('mum', {
    kind: 4464, tags: [], created_at: at, content: JSON.stringify({ ...content, version }) });
  const a = make(3, h.clock.nowSeconds()), b = make(3, h.clock.nowSeconds() + 1), lower = a.id < b.id ? a : b, higher = a.id < b.id ? b : a, head = make(4, h.clock.nowSeconds());
  await h.add(wireJson(higher)); await h.add(wireJson(head));
  expect((await h.source.save({ vaultOwner: h.target.row.person, tierName: 'family', content: { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record: lower } } })).ok).toBe(true);
  const facts = (await h.sourceStore.events()).filter(row => row.kind === 4460); await h.target.store.commit({ events: { put: facts.map(row => ({ ...row, authored: false, imported: true })) } });
  const result = await h.run(); expect(result.chain.pin.head).toBe(head.id); expect(result.chain.events[2]!.id).toBe(lower.id); expect(result.chain.wires.slice(0, 2)).toEqual(h.s.fx.recordEvents.map(wireJson));
});
it('never replaces a durable interior prefix when later encrypted evidence reveals a lower-ID fork under the same head', async () => {
  const h = await harness(), content = JSON.parse(h.s.fx.recordEvent.content), make = (version: number, at: number) => h.s.fx.signAs('mum', {
    kind: 4464, tags: [], created_at: at, content: JSON.stringify({ ...content, version }) });
  const a = make(3, h.clock.nowSeconds()), b = make(3, h.clock.nowSeconds() + 1), lower = a.id < b.id ? a : b, higher = a.id < b.id ? b : a, head = make(4, h.clock.nowSeconds());
  await h.add(wireJson(higher)); await h.add(wireJson(head));
  const retained = await h.run(); expect(retained.chain.events[2]!.id).toBe(higher.id); expect(retained.chain.pin.head).toBe(head.id);
  expect((await h.run(() => null, undefined, retained.chain.wires)).chain.wires).toEqual(retained.chain.wires);
  expect((await h.source.save({ vaultOwner: h.target.row.person, tierName: 'family', content: { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record: lower } } })).ok).toBe(true);
  const facts = (await h.sourceStore.events()).filter(row => row.kind === 4460); await h.target.store.commit({ events: { put: facts.map(row => ({ ...row, authored: false, imported: true })) } });
  const provisional = await h.run(); expect(provisional.chain.pin.head).toBe(head.id); expect(provisional.chain.events[2]!.id).toBe(lower.id);
  await expect(h.run(() => null, undefined, retained.chain.wires)).rejects.toMatchObject({ reason: 'pin-mismatch' });
});
it('refuses a replaced durable scanned prefix before actual held Store reads', async () => {
  const h = await harness(), read = vi.spyOn(h.target.store, 'readAll'), original = h.s.fx.recordEvents.map(wireJson);
  await expect(h.run(() => null, undefined, original.slice(0, 1))).rejects.toMatchObject({ reason: 'prefix-changed' }); expect(read).not.toHaveBeenCalled();
});
it('refuses a source-signed recipient binding in the wrong canonical tier even when all root envelopes cite it', async () => {
  const h = await harness(), original = verifySignedEvent(parseWire(h.incoming.find(row => row.id === h.bound.fact)!.wire))!, opened = openFact(original, h.s.fx.keyFor);
  if (!opened.ok) throw Error('fixture binding must decrypt');
  const wrong = h.s.fx.sealWith(h.s.fx.devices.mumPhone, 'mum', 'private', opened.fact.content, readFactTags(original)!.counter);
  await h.target.store.commit({ events: { del: [h.bound.fact, ...h.rootRows.map(root => root.row.id)] } }); await h.add(wireJson(wrong));
  for (const vault of [h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada]) await h.add(h.root(vault, wrong.id).wire);
  await expect(h.run()).rejects.toMatchObject({ reason: 'recipient-not-bound' });
});
it('retains the first negative provider failure and refuses changed protected key bytes', async () => {
  const h = await harness(), failure = Error('actual negative-key read failed'); await expect(h.run(() => { throw failure; })).rejects.toBe(failure);
  const second = await harness(); await expect(second.run((tier, epoch) => { const known = second.s.fx.keyFor(tier, epoch); if (known) known[0] = known[0]! ^ 1; return known; })).rejects.toMatchObject({ reason: 'key-conflict' });
});
it('preserves the first shared-meter failure ahead of later failed-read checks and lookup dispatch', async () => {
  const h = await harness(), lookup = vi.fn(() => { h.reads.charge(8 * 1024 * 1024 + 1); return null; });
  await expect(h.run(lookup)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(lookup).toHaveBeenCalledTimes(1);
});
it('withholds favorable metadata when cancellation occurs during the final actual read drain', async () => {
  const h = await harness(), drain = h.reads.drain.bind(h.reads);
  vi.spyOn(h.reads, 'drain').mockImplementation(async () => { await drain(); h.scope.cancel(); });
  await expect(h.run()).rejects.toMatchObject({ name: 'AbortError' });
});
it.each(['initial', 'completed'] as const)('requires independently rooted source and recipient ancestry rather than negative-only binding ancestors for %s proof', async phase => {
  const rng = insecureSeededRng('target-basis-negative-ancestry'), intermediate = newDeviceKey(rng), source = newDeviceKey(rng), target = newDeviceKey(rng);
  const s = scenario({ intermediate: { key: intermediate, owner: 'mum' }, source: { key: source, owner: 'mum' } }); s.standardFamily();
  const person = s.fx.people.mum.pubkey, vault = s.fx.vaults.mum, otherRoot = '42'.repeat(32), tier = vault.tiers.family!, epoch = epochId(1, otherRoot);
  const first = s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(intermediate.pubkey), op: 'create', set: { device: intermediate.pubkey, label: 'B', platform: 'web' } });
  const opened = openFact(first, s.fx.keyFor); if (!opened.ok) throw Error('fixture initial ancestor');
  const key = tierKey(otherRoot, epoch, tier);
  try { s.events[s.events.indexOf(first)] = sealFact({ key: s.fx.devices.mumPhone, tierId: tier, epochId: epoch, tierKey: key,
    content: opened.fact.content, counter: readFactTags(first)!.counter, createdAt: 1800000000, rng }); } finally { key.fill(0); }
  const sourceBinding = s.fact(intermediate, 'mum', 'family', { type: 'device', item: deviceItemId(source.pubkey), op: 'create', set: { device: source.pubkey, label: 'C', platform: 'web' } });
  const binding = s.fact(source, 'mum', 'family', { type: 'device', item: deviceItemId(target.pubkey), op: 'create', set: { device: target.pubkey, label: 'Target', platform: 'web' } });
  const negative = (t: string, e: string) => t === tier && e === epoch ? tierKey(otherRoot, epoch, tier) : null;
  const union = (t: string, e: string) => negative(t, e) ?? s.fx.keyFor(t, e);
  expect(buildLedger({ ...s.input(), keyFor: union }).devices.get(source.pubkey)?.person).toBe(person);
  expect(buildLedger({ ...s.input(), keyFor: union }).devices.get(target.pubkey)?.bindingFactId).toBe(binding.id);
  expect(buildLedger(s.input()).devices.has(source.pubkey)).toBe(false); expect(buildLedger(s.input()).devices.has(target.pubkey)).toBe(false);
  const chain = captureDeviceSetupChain(s.fx.recordEvents.map(wireJson), person, s.fx.familyId, () => {});
  const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-adult-device-setup', ...chain.pin, person, device: source.pubkey, code: '44'.repeat(16), issuedAt: 1800000000, expiresAt: 1800000600, relays: [] }, () => {});
  const store = memoryStore(), scope = new OpeningScope(), reads = new DeviceSetupReads(store, scope, () => {});
  cleanup.push(async () => { scope.cancel(); await reads.drain(); intermediate.secretKey.fill(0); source.secretKey.fill(0); target.secretKey.fill(0); await store.close(); });
  const outers = [s.fx.vaults.mum, s.fx.vaults.sam, s.fx.vaults.ada].map(vault => { const root = fromHex(vault.root, 32);
    try { return buildDeviceSetupRoot({ device: source, recipient: target.pubkey, vault: vault.vaultId, root, recipientBinding: binding.id, rng, clock: fixedClock(1800000000), scope, check() {} }).event; } finally { root.fill(0); } });
  await store.commit({ events: { put: [...s.events, ...outers].map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: 1800000000 })) } });
  const input = { qr, originalChain: chain.wires, device: target, person, rawStore: store, reads, negativeKeyFor: negative, sourceBinding: sourceBinding.id, scope, check() {} };
  await expect((phase === 'completed' ? deriveDeviceSetupTargetCompletedBasis : deriveDeviceSetupTargetBasis)(input)).rejects.toMatchObject({ reason: 'sender-not-bound' });
});
for (const materialized of [true, false]) it(`requires authenticated historical roots to remain ordinary materialized declarations (${materialized})`, async () => {
  const h = await harness(), own = h.s.fx.vaults.mum, historical = '42'.repeat(32), fp = rootFingerprint(historical), item = '31'.repeat(16);
  expect((await h.source.save({ vaultOwner: h.target.row.person, tierName: 'private', content: { type: 'vault.config', item, op: 'create',
    set: { vault: own.vaultId, roots: { [fp]: {} }, tiers: {} } } })).ok).toBe(true);
  if (!materialized) expect((await h.source.save({ vaultOwner: h.target.row.person, tierName: 'private', content: { type: 'vault.config', item, op: 'edit', set: { roots: {} } } })).ok).toBe(true);
  const facts = (await h.sourceStore.events()).filter(row => row.kind === 4460); await h.target.store.commit({ events: { put: facts.map(row => ({ ...row, authored: false, imported: true })) } });
  await h.add(h.root(own, h.bound.fact, h.s.fx.devices.mumPhone, historical).wire);
  if (materialized) expect((await h.run()).frontier).toContainEqual({ vault: own.vaultId, fp });
  else await expect(h.run()).rejects.toMatchObject({ reason: 'history-not-ready' });
});

function protectedReaderFor(h: Awaited<ReturnType<typeof harness>>) {
  const reader = new DeviceSetupProtectedRead({ source: h.target.keys, reads: h.reads, scope: h.scope, check() {} });
  cleanup.push(() => reader.close()); return reader;
}
it('re-proves the actual staged target after a wholly absent protected audit without installing roots or clearing its hold', async () => {
  const h = await harness(), reader = protectedReaderFor(h), before = await h.target.store.readAll(), put = vi.spyOn(h.target.keys, 'put');
  const result = await h.run(() => null, reader); expect(result.digest).toBe(h.bound.frontier); expect(await h.target.store.readAll()).toEqual(before); expect(put).not.toHaveBeenCalled();
  expect(await h.target.store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(h.target.row.id))?.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('accepts exact partial protected prefixes as negative evidence without completing missing root writes', async () => {
  const h = await harness(), vault = h.s.fx.vaults.mum, fp = rootFingerprint(vault.root), reader = protectedReaderFor(h);
  await h.target.keys.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([fp])));
  expect(await h.run(() => null, reader)).toMatchObject({ digest: h.bound.frontier }); expect(await h.target.keys.get(rootKeyName(vault.vaultId, fp))).toBeNull();
  await h.target.keys.put(rootKeyName(vault.vaultId, fp), fromHex(vault.root, 32)); expect(await h.run(() => null, reader)).toMatchObject({ digest: h.bound.frontier });
});
it('refuses a conflicting actual protected root before the repeated trial can claim success', async () => {
  const h = await harness(), vault = h.s.fx.vaults.mum, fp = rootFingerprint(vault.root), reader = protectedReaderFor(h);
  await h.target.keys.put(rootKeyName(vault.vaultId, fp), fromHex('42'.repeat(32), 32)); await expect(h.run(() => null, reader)).rejects.toMatchObject({ reason: 'key-conflict' });
});
it('refuses a changed complete held Store after an actual protected provider callback', async () => {
  const h = await harness(), reader = protectedReaderFor(h), get = h.target.keys.get.bind(h.target.keys); let armed = true;
  vi.spyOn(h.target.keys, 'get').mockImplementation(async name => {
    if (armed) { armed = false; await h.target.store.commit({ deleted: { put: [{ id: '42'.repeat(32), type: 'blob', author: null, c: null, at: 0 }] } }); }
    return get(name);
  });
  await expect(h.run(() => null, reader)).rejects.toMatchObject({ reason: 'history-not-ready' });
});
it('performs no protected lookup before an independent rooted recipient proof succeeds', async () => {
  const h = await harness(), reader = protectedReaderFor(h), get = vi.spyOn(h.target.keys, 'get');
  await h.target.store.commit({ events: { del: [h.bound.fact] } }); await expect(h.run(() => null, reader)).rejects.toMatchObject({ reason: 'recipient-not-bound' }); expect(get).not.toHaveBeenCalled();
});
it('retains the actual protected provider failure before the shared failed-meter diagnostic', async () => {
  const h = await harness(), reader = protectedReaderFor(h), failure = Error('actual target protected read failed'), get = vi.spyOn(h.target.keys, 'get').mockRejectedValue(failure);
  await expect(h.run(() => null, reader)).rejects.toBe(failure); expect(get).toHaveBeenCalledTimes(1);
});
it('retains the protected byte-budget failure and performs no later protected dispatch', async () => {
  const h = await harness(), reader = protectedReaderFor(h), get = vi.spyOn(h.target.keys, 'get').mockResolvedValue(new Uint8Array(8 * 1024 * 1024 + 1));
  await expect(h.run(() => null, reader)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(get).toHaveBeenCalledTimes(1);
});
it('lets an actual unindexed non-frontier epoch veto a favorable rooted source proof', async () => {
  const h = await harness(), original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor);
  if (!opened.ok) throw Error('fixture removal');
  const dad = h.s.fx.vaults.dad, tier = dad.tiers.family!, epoch = epochId(1, dad.root), key = tierKey(dad.root, epoch, tier);
  try {
    const removal = sealFact({ key: h.s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: key, content: opened.fact.content,
      counter: readFactTags(original)!.counter, createdAt: h.clock.nowSeconds(), rng: insecureSeededRng('target-protected-veto') });
    await h.add(wireJson(removal)); expect(await h.run()).toMatchObject({ digest: h.bound.frontier });
    await h.target.keys.put(epochKeyName(tier, epoch), key); const reader = protectedReaderFor(h);
    await expect(h.run(() => null, reader)).rejects.toMatchObject({ reason: 'sender-not-bound' });
    expect(await h.target.keys.get(rootKeyName(dad.vaultId, rootFingerprint(dad.root)))).toBeNull();
  } finally { key.fill(0); }
});
it('withholds metadata if its admitted protected reader retires during the final physical drain', async () => {
  const h = await harness(), reader = protectedReaderFor(h), drain = h.reads.drain.bind(h.reads); let armed = true;
  vi.spyOn(h.reads, 'drain').mockImplementation(async () => { await drain(); if (armed) { armed = false; await reader.close(); } });
  await expect(h.run(() => null, reader)).rejects.toMatchObject({ reason: 'invalid-local-state' });
});
