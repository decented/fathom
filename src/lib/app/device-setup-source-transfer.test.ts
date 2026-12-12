import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { deviceItemId } from '../core/facts/fields';
import { OpeningScope } from '../core/opening';
import { openFathom, type Fathom } from '../core/session';
import { insecureSeededRng } from '../core/ports';
import { rootFingerprint } from '../core/keys/vault';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { writerLockName } from './key-names';
import { dbName, META } from '../core/store/store';
import { createDeviceSetupSourceTransfer, DeviceSetupSourceTransferHeld, type DeviceSetupSourceTransferPorts } from './device-setup-source-transfer';
const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const finish of unblock.splice(0)) finish(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise,resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve,0));
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }),error => ({ error }));
async function harness(stage = true) {
  vi.stubGlobal('IDBKeyRange',IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr); target.keys.lock();
  const candidate = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (candidate.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(candidate.candidate); if (bound.kind !== 'bound') throw Error('fixture confirmation');
  if (stage) { const staged = await h.source.stageDeviceSetupSource(bound.fact,{ maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage'); }
  await h.source.close();
  async function openCore(signal?: AbortSignal) {
    const device = { ...h.s.fx.devices.mumPhone,secretKey: h.s.fx.devices.mumPhone.secretKey.slice() };
    try { return await openFathom({ store: h.sourceStore,keyStore: h.sourceKeys,locks: h.locks,device,person: h.s.fx.people.mum.pubkey,signer: null,rng: insecureSeededRng('source-owned-reader'),clock: h.clock,outboxEndpoints: browserEndpointCodec,signal }); }
    finally { device.secretKey.fill(0); }
  }
  async function withCore<T>(work: (core: Fathom) => Promise<T>): Promise<T> { const core = await openCore(); try { return await work(core); } finally { await core.close(); } }
  const openOwned = vi.fn<DeviceSetupSourceTransferPorts['open']>(async ({signal}) => openCore(signal));
  return { ...h,target,bound,openOwned,withCore,packet: (fact: string) => withCore(core => core.readDeviceSetupSourcePacket(fact)) };
}
function transfer(h: Awaited<ReturnType<typeof harness>>,send: DeviceSetupSourceTransferPorts['send'],overrides: Partial<DeviceSetupSourceTransferPorts> = {}) {
  const controller = createDeviceSetupSourceTransfer({ open: h.openOwned,clock: h.clock,send,...overrides }); cleanup.push(() => controller.close().catch(() => {}));
  return { controller,reference: { fact: h.bound.fact } };
}
it('source transfer construction is inert and output is the exact actual authorized ciphertext with an undefined receiver', async () => {
  const h = await harness(), packet = await h.packet(h.bound.fact); if (packet.kind !== 'packet') throw Error('fixture packet');
  const before = await h.sourceStore.readAll(), commit = vi.spyOn(h.sourceStore,'commit'), read = h.openOwned, observations: unknown[] = [];
  const send = vi.fn(async function(this: void,input: Parameters<DeviceSetupSourceTransferPorts['send']>[0]) { observations.push({ receiver: this,keys: Reflect.ownKeys(input),frozen: Object.isFrozen(input),wiresFrozen: Object.isFrozen(input.wires),wires: input.wires }); });
  const p = transfer(h,send); expect(read).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  expect(await p.controller.send(p.reference)).toEqual({ kind: 'finished',delivery: 'unverified',fact: packet.fact,device: packet.device,head: packet.head,frontier: packet.frontier,occurrences: packet.wires.length });
  expect(observations).toEqual([{ receiver: undefined,keys: ['wires','index','relays','signal'],frozen: true,wiresFrozen: true,wires: packet.wires }]); expect(read).toHaveBeenCalledTimes(2); expect(read.mock.contexts).toEqual([undefined,undefined]); for (const [input] of read.mock.calls) { expect(Reflect.ownKeys(input)).toEqual(['signal']); expect(Object.isFrozen(input)).toBe(true); } expect(commit).not.toHaveBeenCalled(); expect(await h.sourceStore.readAll()).toEqual(before);
  expect(p.controller.state.known).toEqual({ dispatched: true,settled: true,fulfilled: true }); expect(Object.isFrozen(p.controller.state.known)).toBe(true);
});
it('source transfer holds neither actual profile nor Store writer during physical output', async () => {
  const h = await harness(); let acquired = false, observed = false, profileAvailable = false, writer: Promise<void> | undefined;
  const p = transfer(h,async () => {
    const lease = await h.locks.tryHold(writerLockName(h.s.fx.devices.mumPhone.pubkey)); profileAvailable = lease !== null; await lease?.release();
    writer = h.locks.withLock('fathom-write-' + dbName(h.s.fx.devices.mumPhone.pubkey),async () => { acquired = true; }); await tick(); observed = acquired;
  });
  const result = await outcome(p.controller.send(p.reference)); await writer; expect(profileAvailable).toBe(true); expect(observed).toBe(true); expect(result).toMatchObject({ value: { kind: 'finished',delivery: 'unverified' } });
});
it.each(['barrier','queue','seed','recipient'] as const)('source transfer freshly rejects changed native %s history after actual output settles', async change => {
  const h = await harness(), first = await h.packet(h.bound.fact); if (first.kind !== 'packet') throw Error('fixture packet');
  const send = vi.fn(async () => {
    if (change === 'barrier') await h.sourceStore.commit({ deleted: { put: [{ type: 'blob',id: 'ab'.repeat(32),author: null,c: null,at: h.clock.nowSeconds() }] } });
    else if (change === 'queue') { const envelope = (await h.sourceStore.events()).find(row => row.kind === 1059); if (!envelope) throw Error('fixture blocked envelope'); await h.sourceStore.commit({ outbox: { del: ['event:' + envelope.id] } }); }
    else if (change === 'seed') await h.sourceStore.commit({ meta: { [META.records]: 'm1:tampered' } });
    else {
      const event = h.s.fx.signAs('mum',{ kind: 4469,created_at: h.clock.nowSeconds(),tags: [['p',h.target.device.pubkey],['cut','0'],['app','fathom']],content: '' });
      const saved = await h.withCore(core => core.save({ vaultOwner: h.s.fx.people.mum.pubkey,tierName: 'family',content: { type: 'device',item: deviceItemId(h.target.device.pubkey),op: 'edit',set: { removal: { by: 'identity',cut: '0',event } } } })); if (!saved.ok) throw Error('fixture removal');
    }
  });
  const p = transfer(h,send), result = await outcome(p.controller.send(p.reference)); expect(result).toMatchObject({ error: { known: { dispatched: true,settled: true,fulfilled: true } } }); expect('error' in result && result.error).toBeInstanceOf(DeviceSetupSourceTransferHeld); expect(send).toHaveBeenCalledTimes(1);
});
it('source transfer refuses incomplete actual preparation before dispatch', async () => {
  const h = await harness(false), send = vi.fn(async () => {}), p = transfer(h,send);
  expect(await outcome(p.controller.send(p.reference))).toMatchObject({ error: { cause: { kind: 'refused',reason: 'state-not-ready' },known: { dispatched: false,settled: false,fulfilled: false } } }); expect(send).not.toHaveBeenCalled();
});
it('source transfer clocks cannot roll back across independently owned packet reads and physical I/O', async () => {
  const h = await harness(); let shift = 0; const p = transfer(h,async () => { shift = -1; },{ clock: { nowSeconds: () => h.clock.nowSeconds() + shift } });
  expect(await outcome(p.controller.send(p.reference))).toMatchObject({ error: { cause: expect.any(TypeError),known: { dispatched: true,settled: true,fulfilled: true } } });
});
it('source transfer compares every ciphertext occurrence after a fresh actual native proof', async () => {
  const h = await harness(), before = await h.packet(h.bound.fact); if (before.kind !== 'packet') throw Error('fixture packet');
  let after: Awaited<ReturnType<typeof h.packet>> | undefined, saved: Awaited<ReturnType<Fathom['save']>> | undefined;
  const p = transfer(h,async () => {
    // A fact the packet names (02 §3: device, batch and vault.config facts); an ordinary entry arrives by catch-up and leaves the packet as it was.
    const own = h.s.fx.vaults.mum;
    saved = await h.withCore(core => core.save({ vaultOwner: h.s.fx.people.mum.pubkey,tierName: 'private',content: { type: 'vault.config',item: own.vaultId,op: 'create',set: { vault: own.vaultId,roots: { [rootFingerprint(own.root)]: { current: true,n: 1 } },tiers: {} } } })); if (!saved.ok) return;
    after = await h.packet(h.bound.fact);
  });
  const result = await outcome(p.controller.send(p.reference)); expect(saved?.ok, JSON.stringify(saved && !saved.ok ? saved : undefined)).toBe(true); expect(after?.kind).toBe('packet'); if (after?.kind !== 'packet') return;
  expect(after.wires.length).toBe(before.wires.length + 1); expect(result).toMatchObject({ error: { cause: expect.any(TypeError),known: { dispatched: true,settled: true,fulfilled: true } } });
});
it('source transfer close retains a late actual producer and one reentrant physical completion', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(); unblock.push(finish.resolve); let nested: Promise<void> | undefined;
  const p = transfer(h,async ({signal}) => { signal.addEventListener('abort',() => { nested = p.controller.close(); }); entered.resolve(); await finish.promise; });
  const result = outcome(p.controller.send(p.reference)); await Promise.race([entered.promise,result.then(() => { throw Error('source producer did not enter'); })]); const closing = p.controller.close(); let settled = false; void closing.then(() => { settled = true; });
  try { expect(nested).toBe(closing); expect(p.controller.close()).toBe(closing); await tick(); expect(settled).toBe(false); expect(p.controller.state.known).toEqual({ dispatched: true,settled: false,fulfilled: false }); } finally { finish.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' },known: { dispatched: true,settled: true,fulfilled: true } } }); await closing;
});
it('source transfer caller cancellation requests immediate stop without detaching actual output', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(), abort = new AbortController(); unblock.push(finish.resolve); let child: AbortSignal | undefined;
  const p = transfer(h,async ({signal}) => { child = signal; entered.resolve(); await finish.promise; }); let settled = false;
  const result = outcome(p.controller.send({ ...p.reference,signal: abort.signal })); void result.then(() => { settled = true; }); await Promise.race([entered.promise,result.then(() => { throw Error('source producer did not enter'); })]); abort.abort();
  try { await tick(); expect(settled).toBe(false); expect(child?.aborted).toBe(true); expect(p.controller.state.known.settled).toBe(false); } finally { finish.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' },known: { dispatched: true,settled: true,fulfilled: true } } });
});
it.each([false,null,0,undefined])('source transfer preserves first producer failure %s and a separate child cleanup hold', async cause => {
  const h = await harness(), p = transfer(h,async () => { vi.spyOn(OpeningScope.prototype,'cancel').mockImplementationOnce(() => { throw 'later-source-cleanup'; }); throw cause; });
  expect(await outcome(p.controller.send(p.reference))).toMatchObject({ error: { cause,known: { dispatched: true,settled: true,fulfilled: false } } }); expect(await outcome(p.controller.close())).toEqual({ error: 'later-source-cleanup' });
});
it('source transfer reserves across facades before any refused caller reference getters', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(); unblock.push(finish.resolve); const one = transfer(h,async () => { entered.resolve(); await finish.promise; }), two = transfer(h,async () => {}), getter = vi.fn(() => h.bound.fact);
  const result = outcome(one.controller.send(one.reference)); await Promise.race([entered.promise,result.then(() => { throw Error('source producer did not enter'); })]);
  try { expect(await two.controller.send({ get fact() { return getter(); } })).toEqual({ kind: 'refused',reason: 'busy' }); expect(getter).not.toHaveBeenCalled(); expect(one.controller.state.known.settled).toBe(false); } finally { finish.resolve(); }
  expect(await result).toMatchObject({ value: { kind: 'finished' } });
});
it('closed source transfer refuses before options or actual Core providers', async () => {
  const h = await harness(), p = transfer(h,async () => {}), getter = vi.fn(() => h.bound.fact), read = h.openOwned; await p.controller.close();
  expect(await p.controller.send({ get fact() { return getter(); } })).toEqual({ kind: 'refused',reason: 'closed' }); expect(getter).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
});
it('source transfer ignores synthetic abort events and caller shadow signal methods', async () => {
  const h = await harness(), abort = new AbortController(), getter = vi.fn(() => { throw false; }); Object.defineProperties(abort.signal,{ aborted: { get: getter },addEventListener: { get: getter },removeEventListener: { get: getter } });
  const p = transfer(h,async () => { abort.signal.dispatchEvent(new Event('abort')); }); expect(await outcome(p.controller.send({ ...p.reference,signal: abort.signal }))).toMatchObject({ value: { kind: 'finished' } }); expect(getter).not.toHaveBeenCalled();
});
it('source transfer denies success when caller cancellation arrives during final owned cleanup', async () => {
  const h = await harness(), abort = new AbortController(), p = transfer(h,async ({signal}) => { signal.addEventListener('abort',() => abort.abort(),{ once: true }); });
  expect(await outcome(p.controller.send({ ...p.reference,signal: abort.signal }))).toMatchObject({ error: { cause: { name: 'AbortError' },known: { dispatched: true,settled: true,fulfilled: true } } });
});
it('source transfer forbids caller output and backend selectors before invoking actual Core or their getters', async () => {
  const h = await harness(), p = transfer(h,async () => {}), getter = vi.fn(), read = h.openOwned;
  expect(await outcome(p.controller.send({ ...p.reference,get wires() { return getter(); } } as never))).toMatchObject({ error: { cause: expect.any(TypeError),known: { dispatched: false,settled: false,fulfilled: false } } }); expect(getter).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
});
it('source transfer close owns a late actual reader factory and retires its unused Core before settling', async () => {
  const h = await harness(), original = h.openOwned.getMockImplementation()!, entered = deferred(), finish = deferred(); unblock.push(finish.resolve); let reads = 0, retired = false;
  h.openOwned.mockImplementationOnce(async input => { const reader = await original(input); entered.resolve(); await finish.promise; return { readDeviceSetupSourcePacket: async (...args) => { reads++; return reader.readDeviceSetupSourcePacket(...args); },close: async () => { await reader.close(); retired = true; } }; });
  const send = vi.fn(async () => {}), p = transfer(h,send), result = outcome(p.controller.send(p.reference)); await Promise.race([entered.promise,result.then(() => { throw Error('owned reader did not open'); })]); let settled = false; const closing = p.controller.close(); void closing.then(() => { settled = true; });
  try { await tick(); expect(settled).toBe(false); expect(retired).toBe(false); } finally { finish.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' },known: { dispatched: false,settled: false,fulfilled: false } } }); await closing; expect(retired).toBe(true); expect(reads).toBe(0); expect(send).not.toHaveBeenCalled();
  const lease = await h.locks.tryHold(writerLockName(h.s.fx.devices.mumPhone.pubkey)); expect(lease).not.toBeNull(); await lease?.release();
});
it('source transfer never dispatches before actual reader close and cancellation owns a late native retirement', async () => {
  const h = await harness(), original = h.openOwned.getMockImplementation()!, entered = deferred(), finish = deferred(); unblock.push(finish.resolve);
  h.openOwned.mockImplementationOnce(async input => { const reader = await original(input); return { readDeviceSetupSourcePacket: reader.readDeviceSetupSourcePacket,close: async () => { entered.resolve(); await finish.promise; await reader.close(); } }; });
  const send = vi.fn(async () => {}), p = transfer(h,send), result = outcome(p.controller.send(p.reference)); await Promise.race([entered.promise,result.then(() => { throw Error('owned reader did not start physical close'); })]);
  let settled = false; const closing = p.controller.close(); void closing.then(() => { settled = true; });
  try { await tick(); expect(settled).toBe(false); expect(send).not.toHaveBeenCalled(); expect(await h.locks.tryHold(writerLockName(h.s.fx.devices.mumPhone.pubkey))).toBeNull(); } finally { finish.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' },known: { dispatched: false,settled: false,fulfilled: false } } }); await closing;
});
it('source transfer retains an actual reader close failure as a hold before any output dispatch', async () => {
  const h = await harness(), original = h.openOwned.getMockImplementation()!;
  h.openOwned.mockImplementationOnce(async input => { const reader = await original(input); return { readDeviceSetupSourcePacket: reader.readDeviceSetupSourcePacket,close: async () => { await reader.close(); throw false; } }; });
  const send = vi.fn(async () => {}), p = transfer(h,send); expect(await outcome(p.controller.send(p.reference))).toMatchObject({ error: { cause: false,known: { dispatched: false,settled: false,fulfilled: false } } }); expect(send).not.toHaveBeenCalled(); expect(await outcome(p.controller.close())).toEqual({ error: false });
});
it.each([false,null,0,undefined])('source transfer preserves first reader failure %s across later actual reader close failure', async cause => {
  const h = await harness(), original = h.openOwned.getMockImplementation()!;
  h.openOwned.mockImplementationOnce(async input => { const reader = await original(input); return { readDeviceSetupSourcePacket: async () => { throw cause; },close: async () => { await reader.close(); throw 'later-reader-close'; } }; });
  const send = vi.fn(async () => {}), p = transfer(h,send); expect(await outcome(p.controller.send(p.reference))).toMatchObject({ error: { cause,known: { dispatched: false,settled: false,fulfilled: false } } }); expect(send).not.toHaveBeenCalled(); expect(await outcome(p.controller.close())).toEqual({ error: 'later-reader-close' });
});
