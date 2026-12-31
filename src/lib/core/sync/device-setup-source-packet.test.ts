import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { fakeSigner } from '../../../../test/fake-signer';
import { deviceItemId } from '../facts/fields';
import { readFactTags } from '../events/fact-event';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import * as ports from '../ports';
import { OpeningScope } from '../opening';
import { META, type EventRow } from '../store/store';
import { prepareDeviceSetupTargetInstallationFromHeld } from '../../app/device-setup-target-inspect';
import { withExistingDeviceSetupJournalStore } from '../../platform/idb/device-setup-existing-store';
import { epochId, rootFingerprint } from '../keys/vault';
import { encodeRerootLocksMarker, rerootLocksMarkerName } from './reroot-locks-marker';
import { fromHex } from '../bytes';
import { buildDeviceSetupDirectory, buildDeviceSetupHello, buildDeviceSetupIndex, buildDeviceSetupRoot } from './device-setup-message';
import { buildRecordWrap } from './record-wrap';
import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function harness(stage = true) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr); target.keys.lock();
  const accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  if (stage) { const result = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (result.kind !== 'staged' || result.pending) throw Error('fixture staging'); }
  const tiers = new Set([h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada].flatMap(vault => Object.values(vault.tiers)));
  const rows = await h.sourceStore.events(), expected = rows.filter(row => row.kind === 4460 && tiers.has(readFactTags(verifySignedEvent(parseWire(row.wire))!)!.tierId)
    || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  return { ...h, target, bound, tiers, expected, run: (options?: { signal?: AbortSignal }) => h.source.readDeviceSetupSourcePacket(bound.fact, options) };
}

it('reads exactly current target ciphertext and permitted family history without writes or randomness', async () => {
  const make = ports.insecureSeededRng, random = vi.fn<(n: number) => Uint8Array>();
  vi.spyOn(ports, 'insecureSeededRng').mockImplementation(seed => {
    const rng = make(seed); if (seed !== 'pair-source') return rng;
    random.mockImplementation(size => rng.bytes(size)); return { bytes: random };
  });
  const h = await harness(); await h.clock.advance(1000); random.mockClear();
  const before = await h.sourceStore.readAll(), commit = vi.spyOn(h.sourceStore, 'commit');
  const packet = await h.run(); expect(packet.kind).toBe('packet'); if (packet.kind !== 'packet') return;
  expect(packet.fact).toBe(h.bound.fact); expect(packet.device).toBe(h.target.device.pubkey);
  expect(new Set(packet.wires)).toEqual(new Set(h.expected.map(row => row.wire)));
  expect(Object.isFrozen(packet)).toBe(true); expect(Object.isFrozen(packet.wires)).toBe(true);
  expect(commit).not.toHaveBeenCalled(); expect(random).not.toHaveBeenCalled(); expect(await h.sourceStore.readAll()).toEqual(before);
  const foreign = before.events.filter(row => row.kind === 4460 && !h.expected.some(expected => expected.id === row.id)); expect(foreign.length).toBeGreaterThan(0);
  for (const row of foreign) expect(packet.wires).not.toContain(row.wire);
  // Every staged wrap is the target's: the ceremony stages no hello to the managing guardian (M4 task 11c).
  expect(before.events.filter(row => row.kind === 1059 && !h.expected.some(expected => expected.id === row.id))).toEqual([]);
});
it('feeds an independent actual held-chain target preparation without an original-chain parameter', async () => {
  const h = await harness(), packet = await h.run(); expect(packet.kind).toBe('packet'); if (packet.kind !== 'packet') return;
  const rows: EventRow[] = packet.wires.map(wire => { const event = verifySignedEvent(parseWire(wire))!, tags = event.kind === 4460 ? readFactTags(event) : null;
    return { id: event.id, wire, kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, imported: true, storedAt: h.clock.nowSeconds() }; });
  await h.target.store.commit({ events: { put: rows } });
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  await expect(prepareDeviceSetupTargetInstallationFromHeld({ db: h.db, locks: h.locks, rng: h.ports.rng,
    signer: fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) }, h.target.row.id, h.target.row.deviceSetup!, { scope, check() {} })).resolves.toMatchObject({ kind: 'installing' });
});
it('holds incomplete staging instead of returning a favorable target subset', async () => {
  const h = await harness(false); await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'state-not-ready' });
});
it('rechecks actual recipient removal after local staging: no packet, since the set-up has ended', async () => {
  const h = await harness(), event = h.s.fx.signAs('mum', { kind: 4469, created_at: h.clock.nowSeconds(), tags: [['p', h.target.device.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
  expect((await h.source.save({ vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'family', content: { type: 'device', item: deviceItemId(h.target.device.pubkey), op: 'edit', set: { removal: { by: 'identity', cut: '0', event } } } })).ok).toBe(true);
  expect((await h.run()).kind).toBe('ignored');
});
it('holds typed negative history rather than silently omitting a barrier', async () => {
  const h = await harness(); await h.sourceStore.commit({ deleted: { put: [{ type: 'blob', id: 'ab'.repeat(32), author: null, c: null, at: h.clock.nowSeconds() }] } });
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'unsupported-history' });
});
it('owns the exact original blocked queue rather than an old staging receipt', async () => {
  const h = await harness(), row = h.expected.find(value => value.kind === 1059)!;
  await h.sourceStore.commit({ outbox: { del: ['event:' + row.id] } }); expect((await h.run()).kind).toBe('refused');
});
it('refuses a changed authenticated source seed before returning ciphertext', async () => {
  const h = await harness(); await h.sourceStore.commit({ meta: { [META.records]: 'm1:tampered' } }); expect((await h.run()).kind).toBe('refused');
});
it('pins busy before another packet request can inspect caller options', async () => {
  const h = await harness(), entered = deferred<void>(), release = deferred<void>(), get = h.sourceKeys.get.bind(h.sourceKeys);
  vi.spyOn(h.sourceKeys, 'get').mockImplementation(async name => { if (name === 'meta') { entered.resolve(); await release.promise; } return get(name); });
  const reading = h.run(); await entered.promise; const aborted = new AbortController(); aborted.abort(); const signal = vi.fn(() => aborted.signal);
  let repeated: Awaited<ReturnType<typeof h.run>>;
  try { repeated = await h.run({ get signal() { return signal(); } }); } finally { release.resolve(); }
  expect(repeated).toEqual({ kind: 'refused', reason: 'busy' }); expect(signal).not.toHaveBeenCalled();
  expect((await reading).kind).toBe('packet');
});
it('keeps physical source work owned until a cancelled provider really settles', async () => {
  const h = await harness(), entered = deferred<void>(), release = deferred<void>(), get = h.sourceKeys.get.bind(h.sourceKeys), abort = new AbortController();
  vi.spyOn(h.sourceKeys, 'get').mockImplementation(async name => { if (name === 'meta') { entered.resolve(); await release.promise; } return get(name); });
  let settled = false; const reading = h.run({ signal: abort.signal }).then(value => { settled = true; return value; }); await entered.promise; abort.abort(); await tick(); expect(settled).toBe(false);
  release.resolve(); expect((await reading).kind).toBe('refused');
});
it('rejects data after a caller cleanup callback closes the actual Core', async () => {
  const h = await harness(), controller = new AbortController(), remove = controller.signal.removeEventListener.bind(controller.signal);
  vi.spyOn(controller.signal, 'removeEventListener').mockImplementation((...args) => { void h.source.close(); return remove(...args); });
  expect((await h.run({ signal: controller.signal })).kind).toBe('refused');
});
it('ignores an unknown fact without using it as target or root authority', async () => {
  const h = await harness(); expect(await h.source.readDeviceSetupSourcePacket('ef'.repeat(32))).toEqual({ kind: 'ignored' });
});
it('rejects stage-only packet options before any protected provider', async () => {
  const h = await harness(), get = vi.spyOn(h.sourceKeys, 'get');
  expect(await h.source.readDeviceSetupSourcePacket(h.bound.fact, { maxWraps: 1 } as never)).toEqual({ kind: 'refused', reason: 'invalid-options' });
  expect(get).not.toHaveBeenCalled();
});
it('compares the entire closing ordinary fact row rather than only retained envelope counters', async () => {
  const h = await harness(), read = h.sourceStore.readAll.bind(h.sourceStore); let calls = 0;
  vi.spyOn(h.sourceStore, 'readAll').mockImplementation(async () => {
    const rows = await read();
    if (++calls === 2) { const index = rows.events.findIndex(row => row.kind === 4460); rows.events[index] = { ...rows.events[index]!, author: 'cd'.repeat(32) }; }
    return rows;
  });
  expect((await h.run()).kind).toBe('refused'); expect(calls).toBeGreaterThanOrEqual(2);
});
it('refuses noncanonical stored wire data rather than rewriting it into an export subset', async () => {
  const h = await harness(), row = (await h.sourceStore.events()).find(value => value.kind === 4460 && !h.expected.some(expected => expected.id === value.id))!;
  await h.sourceStore.commit({ events: { put: [{ ...row, wire: row.wire + '\n' }] } }); expect((await h.run()).kind).toBe('refused');
});
// Spec 02 §3: anyone may publish a wrap to a device key, and it stays in the store. What holds the send is who sent it.
const putWrap = async (h: Awaited<ReturnType<typeof harness>>, built: { event: { id: string; pubkey: string }; wire: string }) => {
  const row = { id: built.event.id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: h.clock.nowSeconds() };
  await h.sourceStore.commit({ events: { put: [row] } }); return row;
};
/** A stranger's wrap with good layers around any inner event: the attacker encrypts to the public device key. */
const strangerWrap = (h: Awaited<ReturnType<typeof harness>>, sealer: Uint8Array, inner: { kind: number; tags: string[][]; content: string }, innerKey = sealer) => {
  const device = h.s.fx.devices.mumPhone.pubkey, now = h.clock.nowSeconds();
  const signed = finalizeEvent({ ...inner, created_at: now }, innerKey);
  const sealContent = nip44.encrypt(JSON.stringify(signed), nip44.getConversationKey(sealer, device));
  const seal = finalizeEvent({ kind: 13, tags: [], created_at: now, content: sealContent }, sealer);
  const outerKey = ports.insecureSeededRng('stranger-outer-' + inner.kind + inner.content).bytes(32);
  const event = finalizeEvent({ kind: 1059, tags: [['p', device]], created_at: now, content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(outerKey, device)) }, outerKey);
  return { event, wire: wireJson(event) };
};
const stranger = () => ports.insecureSeededRng('a key the family has never seen').bytes(32);
it('is not held by a wrap this key cannot open: garbage content, or layers sealed to another key', async () => {
  const h = await harness(), garbage = h.s.fx.signAs('mum', { kind: 1059, created_at: h.clock.nowSeconds(), tags: [['p', h.s.fx.devices.mumPhone.pubkey]], content: 'opaque pending input' });
  await putWrap(h, { event: garbage, wire: wireJson(garbage) });
  expect((await h.run()).kind).toBe('packet');
});
it('is not held by a stranger, whatever the wrap holds: an unknown inner kind, a record, a made-up root for the real vault, a directory hello', async () => {
  const h = await harness(), key = stranger(), mumPhone = h.s.fx.devices.mumPhone.pubkey, own = h.s.fx.vaults.mum;
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const device = { secretKey: key, pubkey: getPublicKey(key) };
  const message = { device, recipient: mumPhone, rng: ports.insecureSeededRng('packet-stranger'), clock: h.clock, scope, check() {} };
  await putWrap(h, strangerWrap(h, key, { kind: 4999, tags: [], content: 'unknown' }));
  expect((await h.run()).kind).toBe('packet');
  await putWrap(h, strangerWrap(h, key, { kind: 4464, tags: [], content: JSON.stringify({ family_id: 'ab'.repeat(16), v: 2 }) }));
  expect((await h.run()).kind).toBe('packet');
  await putWrap(h, buildDeviceSetupRoot({ ...message, vault: own.vaultId, root: new Uint8Array(32).fill(9), recipientBinding: 'ab'.repeat(32) }));
  expect((await h.run()).kind).toBe('packet');
  await putWrap(h, buildDeviceSetupDirectory({ ...message, member: h.s.fx.people.mum.pubkey, add: '56'.repeat(32) }));
  expect((await h.run()).kind).toBe('packet');
});
it('is held, for the named reason, by what a bound device of the family sends that cannot be settled: an opaque inner layer included', async () => {
  const h = await harness(), sender = h.s.fx.devices.dadPhone;
  const row = await putWrap(h, strangerWrap(h, sender.secretKey, { kind: 4999, tags: [], content: 'unknown' }));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
  await h.sourceStore.commit({ events: { del: [row.id] } });
  expect((await h.run()).kind).toBe('packet');
});
it('a device the family has cut can no longer hold it', async () => {
  const h = await harness(), sender = h.s.fx.devices.dadPhone;
  await putWrap(h, strangerWrap(h, sender.secretKey, { kind: 4999, tags: [], content: 'unknown' }));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
  const counter = Math.max(0, ...(await h.sourceStore.events()).filter(row => row.author === sender.pubkey).map(row => row.c ?? 0)) + 1;
  const removal = h.s.fx.signAs('dad', { kind: 4469, created_at: h.clock.nowSeconds(), tags: [['p', sender.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
  const fact = h.s.fx.sealWith(sender, 'dad', 'family', { l: '99999', type: 'device', item: deviceItemId(sender.pubkey), op: 'edit', set: { removal: { by: 'identity', cut: '0', event: removal } } }, counter);
  await h.source.receive([JSON.parse(wireJson(fact))]);
  expect(h.source.snapshot()!.ledger.devices.get(sender.pubkey)?.cut ?? null).not.toBeNull();
  expect((await h.run()).kind).toBe('packet');
});
it('is not held by a stranger\'s facts, whatever their tags: they stay parked and go nowhere', async () => {
  const shapes = (tier: string): string[][][] => [[['v', tier], ['e', '11'.repeat(8)], ['c', '1']], [], [['v', 'ab'.repeat(16)], ['c', '1']], [['v', tier], ['c', '99999']]];
  const h = await harness(), key = stranger(), known = verifySignedEvent(parseWire(h.expected.find(row => row.kind === 4460)!.wire))!;
  for (const tags of shapes(known.tags.find(tag => tag[0] === 'v')![1]!)) {
    const event = finalizeEvent({ kind: 4460, created_at: h.clock.nowSeconds(), tags, content: known.content }, key);
    expect((await h.source.receive([JSON.parse(wireJson(event))])).stored).toEqual([event.id]);
    expect((await h.run()).kind).toBe('packet');
  }
});
it('is not held by the wraps a set-up leaves: an index, a hello, and a root this device holds; a root it does not hold and a directory hello still hold it (02 §3)', async () => {
  const h = await harness(), mumPhone = h.s.fx.devices.mumPhone.pubkey, own = h.s.fx.vaults.mum, scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const ports_ = { device: h.s.fx.devices.dadPhone, recipient: mumPhone, rng: ports.insecureSeededRng('packet-own-setup'), clock: h.clock, scope, check() {} };
  const put = async (built: { event: { id: string; pubkey: string }; wire: string }) => {
    const row = { id: built.event.id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: h.clock.nowSeconds() };
    await h.sourceStore.commit({ events: { put: [row] } }); return row;
  };
  const drop = (row: { id: string }) => h.sourceStore.commit({ events: { del: [row.id] } });
  const held = fromHex(own.root, 32);
  await put(buildDeviceSetupRoot({ ...ports_, vault: own.vaultId, root: held, recipientBinding: 'ab'.repeat(32) }));
  await put(buildDeviceSetupIndex({ ...ports_, packet: 'cd'.repeat(32), part: 0, parts: 1, ids: ['ef'.repeat(32)] }));
  await put(buildDeviceSetupHello({ ...ports_, code: '34'.repeat(16) }));
  expect((await h.run()).kind).toBe('packet');
  // The same vault under a root this device's proof does not hold may be knowledge it lacks; so may a vault its proof does not cover.
  const other = await put(buildDeviceSetupRoot({ ...ports_, vault: own.vaultId, root: new Uint8Array(32).fill(7), recipientBinding: 'ab'.repeat(32) }));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' }); await drop(other);
  const foreign = await put(buildDeviceSetupRoot({ ...ports_, vault: '12'.repeat(16), root: held, recipientBinding: 'ab'.repeat(32) }));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' }); await drop(foreign);
  const directory = await put(buildDeviceSetupDirectory({ ...ports_, member: h.s.fx.people.mum.pubkey, add: '56'.repeat(32) }));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' }); await drop(directory);
  expect((await h.run()).kind).toBe('packet');
});
it('is not held by a received record envelope of a version in the accepted chain, and is held by one of a version it does not know (M4 task 11c)', async () => {
  const h = await harness(), mumPhone = h.s.fx.devices.mumPhone.pubkey, chain = await h.source.snapshot()!.records.map(record => record.eventId);
  const known = h.s.fx.recordEvents.find(event => chain.includes(event.id))!;
  const put = async (record: typeof known) => {
    const built = buildRecordWrap({ record, device: h.s.fx.devices.dadPhone, recipient: mumPhone, rng: ports.insecureSeededRng('packet-received-' + record.id), clock: h.clock, scope: new OpeningScope() });
    await h.sourceStore.commit({ events: { put: [{ id: built.event.id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: h.clock.nowSeconds() }] } });
  };
  await put(known);
  expect((await h.run()).kind).toBe('packet');
  const body = JSON.parse(known.content) as Record<string, unknown>;
  await putWrap(h, strangerWrap(h, h.s.fx.devices.dadPhone.secretKey, { kind: 4464, tags: [], content: JSON.stringify({ ...body, version: 98 }) }, h.s.fx.people.dad.key.secretKey));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' }); // dad is a listed guardian but not the managing one: he may have become it in a version not here yet
});
it('a record of a version it does not know, signed by the managing guardian, holds it, and the same body signed by no listed guardian does not', async () => {
  const h = await harness(), mumPhone = h.s.fx.devices.mumPhone.pubkey, known = h.s.fx.recordEvents.at(-1)!, body = JSON.parse(known.content) as Record<string, unknown>;
  const key = stranger(), forged = strangerWrap(h, key, { kind: 4464, tags: [], content: JSON.stringify({ ...body, version: 99 }) });
  await putWrap(h, forged);
  expect((await h.run()).kind).toBe('packet');
  const real = h.s.fx.signAs('mum', { kind: 4464, created_at: known.created_at + 5, tags: [], content: JSON.stringify({ ...body, version: 99 }) });
  const built = buildRecordWrap({ record: real, device: { secretKey: key, pubkey: getPublicKey(key) }, recipient: mumPhone, rng: ports.insecureSeededRng('packet-real-record'), clock: h.clock, scope: new OpeningScope() });
  await putWrap(h, built); // a stranger can pass a real record on: the record speaks for itself
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
});
// Spec 01 §3: two of the managing guardian's devices can sign the same version (one offering to list itself from a record the other has already moved on from); the lower event id wins everywhere.
// Spec 02 §3: the loser's wrap stays in the store, and nothing it holds can ever be accepted: the same signer's lower id at that version is held for good.
/** The same version as `at`, signed as `who`, its event id on the chosen side of `at`'s. */
const tied = (h: Awaited<ReturnType<typeof harness>>, at: ReturnType<Awaited<ReturnType<typeof harness>>['s']['fx']['signAs']>, side: 'above' | 'below', who: 'mum' | 'dad' = 'mum', extra: Record<string, unknown> = {}) => {
  const body = JSON.parse(at.content) as Record<string, unknown>;
  for (let step = 1; step < 256; step++) {
    const event = h.s.fx.signAs(who, { kind: 4464, created_at: at.created_at + step, tags: [], content: JSON.stringify({ ...body, ...extra }) });
    if (side === 'above' ? event.id > at.id : event.id < at.id) return event;
  }
  throw Error('fixture id');
};
const carried = (h: Awaited<ReturnType<typeof harness>>, record: Parameters<typeof buildRecordWrap>[0]['record']) =>
  buildRecordWrap({ record, device: h.s.fx.devices.dadPhone, recipient: h.s.fx.devices.mumPhone.pubkey, rng: ports.insecureSeededRng('packet-tie-' + record.id), clock: h.clock, scope: new OpeningScope() });
/** The ordinary receive pipeline keeps a wrap in the store whatever its router makes of it. */
const kept = (h: Awaited<ReturnType<typeof harness>>, built: { event: { id: string; pubkey: string }; wire: string }) =>
  h.sourceStore.commit({ events: { put: [{ id: built.event.id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: h.clock.nowSeconds() }] } });
const headOf = (h: Awaited<ReturnType<typeof harness>>) => { const id = h.source.snapshot()!.records.at(-1)!.eventId; return h.s.fx.recordEvents.find(event => event.id === id)!; };
it('a tie-losing record signed by a listed guardian: the real core answers unchanged, and its wrap does not hold the send, now or after later versions', async () => {
  const h = await harness(), head = headOf(h), loser = tied(h, head, 'above'), built = carried(h, loser);
  await expect(h.source.acceptDeviceRecordEnvelope(built.wire, { expectedRecord: head.id })).resolves.toEqual({ kind: 'unchanged' });
  expect(h.source.snapshot()!.records.at(-1)!.eventId).toBe(head.id);
  await kept(h, built);
  expect((await h.run()).kind).toBe('packet');
  // A later version of the accepted chain changes nothing: the wrap is still there, and still holds nothing.
  await h.clock.advance(1000);
  const body = JSON.parse(head.content) as { version: number };
  const next = h.s.fx.signAs('mum', { kind: 4464, created_at: head.created_at + 300, tags: [], content: JSON.stringify({ ...body, version: body.version + 1 }) });
  await expect(h.source.acceptDeviceRecordEnvelope(carried(h, next).wire, { expectedRecord: head.id })).resolves.toMatchObject({ kind: 'accepted', change: 'advanced' });
  const again = await h.source.stageDeviceSetupSource(h.bound.fact, { maxWraps: 32 }); expect(again).toMatchObject({ kind: 'staged', pending: 0 });
  expect((await h.sourceStore.events()).some(row => row.id === built.event.id)).toBe(true);
  expect((await h.run()).kind).toBe('packet');
});
it('a tied record that would win (the lower id), not yet judged here, still holds the send: this device is behind until it has taken it', async () => {
  const h = await harness(), head = headOf(h), winner = tied(h, head, 'below');
  await kept(h, carried(h, winner));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
});
it('a higher id at the same version from a different listed guardian still holds the send: nothing says that signer could not be the one a version not here yet names', async () => {
  const h = await harness(), head = headOf(h);
  await kept(h, carried(h, tied(h, head, 'above', 'dad', { managing: h.s.fx.people.dad.pubkey })));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
});
it('a tie-losing record of an earlier version of the chain does not hold the send, and a version above the head still does', async () => {
  const h = await harness(), chain = h.source.snapshot()!.records;
  if (chain.length < 2) throw Error('fixture chain');
  const earlier = h.s.fx.recordEvents.find(event => event.id === chain.at(-2)!.eventId)!;
  await kept(h, carried(h, tied(h, earlier, 'above')));
  expect((await h.run()).kind).toBe('packet');
  const head = headOf(h), body = JSON.parse(head.content) as { version: number };
  await kept(h, carried(h, tied(h, head, 'above', 'mum', { version: body.version + 1 })));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
});
it('a record of another family at a tied version still holds the send: the rule is about this chain alone', async () => {
  const h = await harness(), head = headOf(h);
  await kept(h, carried(h, tied(h, head, 'above', 'mum', { family_id: 'ab'.repeat(16) })));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
});
/** A wrap whose seal is signed by `sealer` around any inner wire, however wrong: `buildRecordWrap` refuses to build one that is unsigned or does not read, and these cases need exactly those. */
const rawRecordWrap = (h: Awaited<ReturnType<typeof harness>>, sealer: { secretKey: Uint8Array; pubkey: string }, inner: { id: string; wire: string }) => {
  const device = h.s.fx.devices.mumPhone.pubkey, now = h.clock.nowSeconds();
  const seal = finalizeEvent({ kind: 13, tags: [], created_at: now, content: nip44.encrypt(inner.wire, nip44.getConversationKey(sealer.secretKey, device)) }, sealer.secretKey);
  const outerKey = ports.insecureSeededRng('raw-record-outer-' + inner.id).bytes(32);
  const event = finalizeEvent({ kind: 1059, tags: [['p', device]], created_at: now, content: nip44.encrypt(wireJson(seal), nip44.getConversationKey(outerKey, device)) }, outerKey);
  return { event, wire: wireJson(event) };
};
it('a tied record that does not read still holds the send: only a record that reads can be said to have lost', async () => {
  const h = await harness(), head = headOf(h), body = JSON.parse(head.content) as Record<string, unknown>;
  // Signed by a listed guardian, same family and version, a higher id than the chain's, and not a record: nothing says what it would be.
  const unreadable = h.s.fx.signAs('mum', { kind: 4464, created_at: head.created_at + 1, tags: [], content: JSON.stringify({ ...body, guardians: 'none' }) });
  expect(verifySignedEvent(unreadable)).not.toBeNull();
  await kept(h, rawRecordWrap(h, h.s.fx.devices.dadPhone, { id: unreadable.id, wire: wireJson(unreadable) }));
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
});
it('a forged tied record from a bound device still holds the send: its signature is checked before it is called a loser, and a forgery claims nothing', async () => {
  const h = await harness(), head = headOf(h), real = tied(h, head, 'above');
  // The tie-losing record exactly as a guardian signed it, but the signature is not theirs: the id is the real one, so only the signature check can tell.
  const forged = { ...real, sig: '00'.repeat(64) };
  expect(verifySignedEvent(forged as never)).toBeNull();
  const control = rawRecordWrap(h, h.s.fx.devices.dadPhone, { id: real.id, wire: wireJson(real) });
  await kept(h, control);
  expect((await h.run()).kind).toBe('packet'); // The genuine tie-loser, sent by the same bound device, does not hold.
  const forgedWrap = rawRecordWrap(h, h.s.fx.devices.dadPhone, { id: forged.id + 'f', wire: wireJson(forged as never) });
  await kept(h, forgedWrap);
  await expect(h.run()).resolves.toEqual({ kind: 'refused', reason: 'unread-wrap' });
});
// Spec 02 §3: anyone who once held a family key can seal a fact carrying a record they signed themselves, and it stays in the store. What holds is who signed the record.
const recordFact = (h: Awaited<ReturnType<typeof harness>>, device: { secretKey: Uint8Array; pubkey: string }, signer: (template: { kind: number; created_at: number; tags: string[][]; content: string }) => unknown, counter: number, format = 2, managing?: string) => {
  const known = h.s.fx.recordEvents.at(-1)!, body = JSON.parse(known.content) as Record<string, unknown> & { guardians: { pubkey: string }[] };
  // A record that reads as one needs its signer to be the managing guardian it names.
  if (managing) Object.assign(body, { managing, guardians: [...body.guardians, { ...body.guardians[0]!, pubkey: managing }] });
  const record = signer({ kind: 4464, created_at: known.created_at + 5, tags: [], content: JSON.stringify({ ...body, v: format, version: 999 }) });
  return h.s.fx.sealWith(device as never, 'mum', 'family', { l: '99999', type: 'family', item: h.s.fx.familyId, op: 'edit', set: { record } } as never, counter);
};
it.each([2, 1])('is not held by a fact from an unbound holder of an old family key, carrying a record it signed itself (format %i)', async format => {
  const h = await harness(), key = stranger(), holder = { secretKey: key, pubkey: getPublicKey(key) };
  expect((await h.run()).kind).toBe('packet');
  const fact = recordFact(h, holder, template => finalizeEvent(template, key), 1, format, holder.pubkey);
  await h.source.receive([JSON.parse(wireJson(fact))]);
  expect((await h.sourceStore.parked()).map(row => row.id)).toContain(fact.id);
  expect((await h.run()).kind).toBe('packet');
});
it('is not held by such a fact from a device the family has cut, using its own key', async () => {
  const h = await harness(), sender = h.s.fx.devices.dadPhone;
  const counter = Math.max(0, ...(await h.sourceStore.events()).filter(row => row.author === sender.pubkey).map(row => row.c ?? 0)) + 1;
  const removal = h.s.fx.signAs('dad', { kind: 4469, created_at: h.clock.nowSeconds(), tags: [['p', sender.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
  const cut = h.s.fx.sealWith(sender, 'dad', 'family', { l: '99999', type: 'device', item: deviceItemId(sender.pubkey), op: 'edit', set: { removal: { by: 'identity', cut: '0', event: removal } } }, counter);
  await h.source.receive([JSON.parse(wireJson(cut))]);
  expect(h.source.snapshot()!.ledger.devices.get(sender.pubkey)?.cut ?? null).not.toBeNull();
  const fact = recordFact(h, sender, template => finalizeEvent(template, sender.secretKey), counter + 1);
  await h.source.receive([JSON.parse(wireJson(fact))]);
  expect((await h.run()).kind).toBe('packet');
});
it.each([2, 1])('is still held by such a fact when a guardian the record lists signed the record: it may be a real newer version (format %i)', async format => {
  const h = await harness(), key = stranger(), holder = { secretKey: key, pubkey: getPublicKey(key) };
  const fact = recordFact(h, holder, template => h.s.fx.signAs('mum', template as never), 1, format);
  await h.source.receive([JSON.parse(wireJson(fact))]);
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
});
it('excludes another adult private ciphertext even when extra local root keys exist', async () => {
  const h = await harness(), rows = await h.sourceStore.events(), device = h.s.fx.devices.dadPhone;
  const counter = Math.max(0, ...rows.filter(row => row.author === device.pubkey).map(row => row.c ?? 0)) + 1;
  const event = h.s.fx.sealWith(device, 'dad', 'private', { l: '99999', type: 'todo', item: 'ba'.repeat(16), op: 'create', set: { title: 'Other adult private data' } }, counter);
  const tags = readFactTags(event)!;
  await h.sourceStore.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  const packet = await h.run(); expect(packet.kind).toBe('packet'); if (packet.kind !== 'packet') return;
  expect(packet.wires).not.toContain(wireJson(event)); expect(new Set(packet.wires)).toEqual(new Set(h.expected.map(row => row.wire)));
});
it('holds a tier with unknown historical ownership rather than guessing it is unrelated', async () => {
  const h = await harness(), content = verifySignedEvent(parseWire(h.expected.find(row => row.kind === 4460)!.wire))!.content;
  const event = h.s.fx.signAs('mum', { kind: 4460, created_at: h.clock.nowSeconds(), tags: [['v', 'ef'.repeat(16)], ['c', '1']], content });
  await h.sourceStore.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: 'ef'.repeat(16), c: 1, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  expect((await h.run()).kind).toBe('refused');
});

// Spec 02 §3, 05 §5 Repair (M4 task 6 review, F1): the packet names only the facts the install needs, each one this device may republish.
it('names the device, batch and vault.config facts only, never an ordinary entry (the rest arrives by catch-up)', async () => {
  const h = await harness(), mum = h.s.fx.people.mum.pubkey, own = h.s.fx.vaults.mum;
  expect((await h.source.save({ vaultOwner: mum, tierName: 'family', content: { type: 'entry', item: 'ab'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Shopping' } } })).ok).toBe(true);
  expect((await h.source.save({ vaultOwner: mum, tierName: 'private', content: { type: 'vault.config', item: own.vaultId, op: 'create',
    set: { vault: own.vaultId, roots: { [rootFingerprint(own.root)]: { current: true, n: 1 } }, tiers: {} } } })).ok).toBe(true);
  const added = (await h.sourceStore.events()).filter(row => row.kind === 4460 && h.tiers.has(row.v!) && !h.expected.some(expected => expected.id === row.id));
  const packet = await h.run(); expect(packet.kind).toBe('packet'); if (packet.kind !== 'packet') return;
  const types = added.map(row => h.source.snapshot()!.ledger.facts.get(row.id)!.content.type);
  expect(types).toEqual(expect.arrayContaining(['entry', 'vault.config']));
  for (const [at, row] of added.entries()) expect(packet.wires.includes(row.wire)).toBe(['device', 'batch', 'vault.config'].includes(types[at]!));
});
it('never names a receive-parked or not ledger-accepted fact', async () => {
  const h = await harness(), rows = await h.sourceStore.events(), device = h.s.fx.devices.dadPhone;
  const counter = Math.max(0, ...rows.filter(row => row.author === device.pubkey).map(row => row.c ?? 0)) + 1;
  // A device fact in the person's family tier from a device that is not the person's: not accepted by the ledger.
  const stranger = h.s.fx.sealWith(device, 'mum', 'family', { l: '99998', type: 'device', item: deviceItemId('cd'.repeat(32)), op: 'create', set: { device: 'cd'.repeat(32), label: 'X', platform: 'web' } }, counter);
  const parked = h.s.fx.sealWith(device, 'mum', 'family', { l: '99999', type: 'device', item: deviceItemId('ce'.repeat(32)), op: 'create', set: { device: 'ce'.repeat(32), label: 'Y', platform: 'web' } }, counter + 1);
  const tags = readFactTags(stranger)!;
  await h.sourceStore.commit({ events: { put: [{ id: stranger.id, wire: wireJson(stranger), kind: stranger.kind, author: stranger.pubkey, v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] },
    parked: { put: [{ id: parked.id, wire: wireJson(parked), author: parked.pubkey, reason: 'unknown-device', since: h.clock.nowSeconds(), nextRetry: null }] } } as never);
  const packet = await h.run(); expect(packet.kind).toBe('packet'); if (packet.kind !== 'packet') return;
  expect(packet.wires).not.toContain(wireJson(stranger)); expect(packet.wires).not.toContain(wireJson(parked));
  expect(new Set(packet.wires)).toEqual(new Set(h.expected.map(row => row.wire)));
});
it('holds while an own vault.config names a re-rooted root whose queued locks lack quorum (the outbox root hold)', async () => {
  const h = await harness(), mum = h.s.fx.people.mum.pubkey, own = h.s.fx.vaults.mum, fp = rootFingerprint(own.root), lock = 'ad'.repeat(32);
  expect((await h.source.save({ vaultOwner: mum, tierName: 'private', content: { type: 'vault.config', item: own.vaultId, op: 'create',
    set: { vault: own.vaultId, roots: { [fp]: { current: true, n: 1 } }, tiers: {} } } })).ok).toBe(true);
  const ok = { state: 'ok' as const, attempts: 0, nextAt: null }, put = (relays: Record<string, typeof ok>) => h.sourceStore.commit({
    meta: { [rerootLocksMarkerName(own.vaultId, fp)]: encodeRerootLocksMarker([lock]) },
    outbox: { put: [{ id: 'event:' + lock, type: 'event', ref: lock, relays, createdAt: h.clock.nowSeconds() }] } });
  await put({});
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'removal-pending' });
  // Receipts on a relay the QR does not name, or on another spelling of its relay, do not release the hold (the outbox's own quorum rule, 05 §5).
  await put({ 'wss://gone.example': ok, 'wss://relay.example/': ok });
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'removal-pending' });
  await put({ 'wss://relay.example': ok });
  expect((await h.run()).kind).toBe('packet');
  await h.sourceStore.commit({ outbox: { del: ['event:' + lock] } });
  expect((await h.run()).kind).toBe('packet');
});
it('refuses to issue a code while the queued locks of a re-root that is named lack quorum, and issues once they have it; one nothing names yet holds nothing (04 §6)', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const mum = h.s.fx.people.mum.pubkey, own = h.s.fx.vaults.mum, fp = rootFingerprint(own.root), lock = 'ad'.repeat(32);
  const put = (relays: Record<string, { state: 'ok'; attempts: number; nextAt: null }>) => h.sourceStore.commit({
    meta: { [rerootLocksMarkerName(own.vaultId, fp)]: encodeRerootLocksMarker([lock]) },
    outbox: { put: [{ id: 'event:' + lock, type: 'event', ref: lock, relays, createdAt: h.clock.nowSeconds() }] } });
  await put({ 'wss://gone.example': { state: 'ok', attempts: 0, nextAt: null } });
  expect((await h.source.issueDeviceSetupSource()).kind).toBe('issued');
  expect((await h.source.save({ vaultOwner: mum, tierName: 'private', content: { type: 'vault.config', item: own.vaultId, op: 'create',
    set: { vault: own.vaultId, roots: { [fp]: { current: true, n: 1 } }, tiers: {} } } })).ok).toBe(true);
  expect(await h.source.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'removal-pending' });
  await put({ 'wss://relay.example': { state: 'ok', attempts: 0, nextAt: null } });
  expect((await h.source.issueDeviceSetupSource()).kind).toBe('issued');
});
it('waits after a removal known from a notice alone until the settings name the removed device (02 §3), and doesn\'t send the notice: the new device asks the relays for them (02 §4)', async () => {
  const h = await harness(), removed = h.s.fx.devices.samPhone.pubkey, event = h.s.fx.signAs('mum', { kind: 4469, created_at: h.clock.nowSeconds(), tags: [['p', removed], ['cut', '0'], ['app', 'fathom']], content: '' });
  expect(await h.source.keepRemovals([{ event, from: h.s.fx.devices.mumPhone.pubkey }])).toBe(true);
  const notices = (await h.sourceStore.events()).filter(row => row.kind === 4470); expect(notices).toHaveLength(1);
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
  const v = h.s.fx.vaults.sam, fp = rootFingerprint(v.root);
  expect((await h.source.save({ vaultOwner: v.owner, tierName: 'keepers', content: { type: 'vault.config', item: v.vaultId, op: 'create', set: { vault: v.vaultId, roots: { [fp]: { current: true, n: 1 } },
    tiers: { [v.tiers.own!]: { name: 'own', members: [v.owner], epochs: [{ id: epochId(1, v.root), root_fp: fp }, { id: epochId(2, v.root), root_fp: fp, removed: [removed] }] } } } } })).ok).toBe(true);
  const packet = await h.run(); expect(packet.kind).toBe('packet'); if (packet.kind !== 'packet') return;
  expect(packet.wires).not.toContain(notices[0]!.wire);
});
