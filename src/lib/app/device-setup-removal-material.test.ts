import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { toHex, utf8 } from '../core/bytes';
import { rootFingerprint } from '../core/keys/vault';
import { OpeningScope } from '../core/opening';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { withDeviceSetupRemovalMaterial, type DeviceSetupRemovalMaterial } from './device-setup-removal-material';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
type Args = Parameters<typeof withDeviceSetupRemovalMaterial>[0];
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const map = new Map<string, Uint8Array>(), handed: Uint8Array[] = [];
  for (const name of ['device', 'signer', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, 'meta']) { const raw = await target.keys.get(name); if (raw) map.set(name, raw); }
  cleanup.push(() => { for (const raw of [...map.values(), ...handed]) raw.fill(0); });
  const get = vi.fn(async (name: string) => { const value = map.get(name); if (!value) return null; const raw = new Uint8Array(value); handed.push(raw); return raw; });
  const expected = { profile: target.row.id, reservation: target.row.deviceSetup!, person: target.row.person, device: target.row.device };
  const run = <T>(work: (material: DeviceSetupRemovalMaterial) => Promise<T>, overrides: Partial<Args> = {}) => withDeviceSetupRemovalMaterial({ source: { get }, names: [...map.keys()].sort(), expected, check() {}, work, ...overrides });
  return { h, target, map, handed, get, expected, run };
}
it('captures each named value once, authenticates original device/bootstrap without a signer, and expires every plaintext copy', async () => {
  const h = await harness(), before = new Uint8Array(h.map.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)!), borrowed: Uint8Array[] = []; let retained!: DeviceSetupRemovalMaterial;
  await expect(h.run(async material => {
    retained = material; expect(material.device.pubkey).toBe(h.expected.device); expect(material.bootstrap.hello.wire).toBe(h.target.original.wire);
    expect(material.bootstrapSha256).toBe(toHex(sha256(before))); expect(material.names).toEqual([...h.map.keys()].sort());
    expect(material.metaKey).toHaveLength(32); expect(Object.isFrozen(material)).toBe(true); expect(Object.isFrozen(material.names)).toBe(true);
    for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
    for (let index = 0; index < 2; index++) { const value = (await material.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!; expect(value).toEqual(before); borrowed.push(value); }
    borrowed.push(material.device.secretKey, material.metaKey!); material.check(); return 42;
  })).resolves.toBe(42);
  expect(h.get.mock.calls.map(([name]) => name)).toEqual([...h.map.keys()].sort());
  for (const raw of [...h.handed, ...borrowed]) expect(raw.every(byte => byte === 0)).toBe(true);
  expect(h.map.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)).toEqual(before); expect(retained.check).toThrowError(expect.objectContaining({ reason: 'retired' }));
});
it('accepts protected bootstrap with optional meta absent without creating, repairing or opening a Store', async () => {
  const h = await harness(); h.map.delete('meta');
  await expect(h.run(async material => { expect(material.metaKey).toBeNull(); expect(await material.keys.get('meta')).toBeNull(); return material.bootstrap.journal.ceremony; })).resolves.toBeDefined();
  expect(h.get.mock.calls.map(([name]) => name)).toEqual([...h.map.keys()].sort());
});
it('privately captures earlier returned bytes before a later source getter mutates every handed-out buffer', async () => {
  const h = await harness(), before = new Uint8Array(h.map.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)!); h.get.mockImplementation(async name => {
    for (const raw of h.handed) raw.fill(9); const raw = new Uint8Array(h.map.get(name)!); h.handed.push(raw); return raw;
  });
  await expect(h.run(async material => { expect(await material.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)).toEqual(before); expect(material.bootstrapSha256).toBe(toHex(sha256(before))); })).resolves.toBeUndefined();
});
for (const field of ['profile', 'reservation', 'person', 'device'] as const) it('holds independently replaced original bootstrap context ' + field, async () => {
  const h = await harness(), work = vi.fn(async () => {}), expected = { ...h.expected, [field]: '42'.repeat(field === 'profile' || field === 'reservation' ? 16 : 32) };
  await expect(h.run(work, { expected })).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled(); for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
});
for (const name of ['device', 'signer', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY] as const) it('holds an incomplete captured namespace missing ' + name + ' before any protected get', async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.map.delete(name);
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(h.get).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
});
it('captures a session value beside the signer (spec 01 §2), wipes every copy, and a target made before the session key has none and still passes', async () => {
  const h = await harness(), work = vi.fn(async (material: DeviceSetupRemovalMaterial) => { expect(material.names).toContain('session'); expect(await material.keys.get('session')).toEqual(utf8('11'.repeat(32))); });
  h.map.set('session', utf8('11'.repeat(32)));
  await expect(h.run(work)).resolves.toBeUndefined(); expect(work).toHaveBeenCalledOnce(); for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
  h.map.delete('session'); const without = vi.fn(async () => {});
  await expect(h.run(without)).resolves.toBeUndefined(); expect(without).toHaveBeenCalledOnce();
});
it('an unreadable session value is a lost one, not a hold: the person can still give up the set-up', async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.map.set('session', new Uint8Array([0xc3, 0x28]));
  await expect(h.run(work)).resolves.toBeUndefined(); expect(work).toHaveBeenCalledOnce(); for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
});
for (const name of ['drafts', 'epoch:' + '11'.repeat(16) + ':0:12345678', 'future']) it('refuses unsupported captured name ' + name + ' before a protected get', async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.map.set(name, new Uint8Array([1]));
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'unknown-key' }); expect(h.get).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
});
for (const name of ['device', 'meta', 'signer', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY]) it('holds malformed protected ' + name + ' and wipes every started acquisition', async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.map.set(name, new Uint8Array([0xc3, 0x28]));
  await expect(h.run(work)).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled(); for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
});
for (const shape of ['indexed-present', 'indexed-missing', 'unindexed', 'wrong-fingerprint', 'unknown-index-value'] as const) it('captures root structure ' + shape + ' without granting frontier authority', async () => {
  const h = await harness(), work = vi.fn(async (material: DeviceSetupRemovalMaterial) => { material.check(); }), vault = '11'.repeat(16), root = new Uint8Array(32).fill(3), fp = rootFingerprint(toHex(root));
  h.map.set('roots:' + vault, shape === 'unknown-index-value' ? utf8('{}') : utf8(JSON.stringify(shape === 'unindexed' ? [] : [fp])));
  if (shape !== 'indexed-missing') h.map.set('root:' + vault + ':' + fp, shape === 'wrong-fingerprint' ? new Uint8Array(32).fill(4) : root);
  if (shape === 'indexed-present' || shape === 'indexed-missing') { await expect(h.run(work)).resolves.toBeUndefined(); expect(work).toHaveBeenCalledOnce(); }
  else { await expect(h.run(work)).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled(); }
});
for (const failure of [false, 0, '', undefined]) it('retains first falsy source failure ' + String(failure), async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.get.mockImplementationOnce(async () => { throw failure; });
  await expect(h.run(work)).rejects.toBe(failure); expect(work).not.toHaveBeenCalled();
});
for (const failure of [false, 0, '', undefined]) it('drains a late actual protected get and wipes its value before returning first falsy cancellation ' + String(failure), async () => {
  const h = await harness(), entered = deferred(), release = deferred(), work = vi.fn(async () => {}), actual = h.get.getMockImplementation()!; let cancelled = false, settled = false;
  h.get.mockImplementationOnce(async name => { entered.resolve(); await release.promise; return await actual(name); });
  const running = h.run(work, { check() { if (cancelled) throw failure; } }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; cancelled = true; await Promise.resolve(); expect(settled).toBe(false); expect(work).not.toHaveBeenCalled(); } finally { release.resolve(); }
  await expect(running).rejects.toBe(failure); expect(work).not.toHaveBeenCalled(); for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
});
for (const operation of ['put', 'delete'] as const) it('poisons material on a caught readonly ' + operation + ' attempt', async () => {
  const h = await harness();
  await expect(h.run(async material => { if (operation === 'put') await expect(material.keys.put('meta', new Uint8Array(32))).rejects.toMatchObject({ reason: 'readonly' }); else await expect(material.keys.delete('meta')).rejects.toMatchObject({ reason: 'readonly' }); })).rejects.toMatchObject({ reason: 'readonly' });
});
it('rejects more than8192 captured names before any protected get', async () => {
  const h = await harness(), work = vi.fn(async () => {});
  const names = ['device', 'signer', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, ...Array.from({ length: 8190 }, (_, index) => 'roots:' + index.toString(16).padStart(32, '0'))].sort();
  await expect(h.run(work, { names })).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(h.get).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
});
it('bounds cached negative queries at8192 without making another native get', async () => {
  const h = await harness(); h.map.delete('meta'); let admitted = 0;
  await expect(h.run(async material => {
    // Device parsing already used one cached query.
    for (let index = 0; index < 8191; index++) { expect(await material.keys.get('meta')).toBeNull(); admitted++; }
    await material.keys.get('meta');
  })).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(admitted).toBe(8191); expect(h.get).toHaveBeenCalledTimes(3);
});
it('bounds actual returned cached plaintext copies within8MiB without reopening their source', async () => {
  const h = await harness(); let bytes = 0;
  await expect(h.run(async material => {
    for (let index = 0; index < 8192; index++) { const raw = await material.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); bytes += raw!.byteLength; }
  })).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(bytes).toBeGreaterThan(0); expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024); expect(h.get).toHaveBeenCalledTimes(4);
});
it('adopts and wipes an oversized actual returned source value before refusing its allocation', async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.map.set('signer', utf8('bunker://' + 'a'.repeat(8 * 1024 * 1024)));
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(work).not.toHaveBeenCalled();
  for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
});
it('drains the complete authentication callback before expiring its borrowed bytes', async () => {
  const h = await harness(), entered = deferred(), release = deferred(); let settled = false, retained!: Uint8Array;
  const running = h.run(async material => { retained = (await material.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!; entered.resolve(); await release.promise; expect(retained.some(byte => byte !== 0)).toBe(true); });
  void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; expect(settled).toBe(false); expect(retained.some(byte => byte !== 0)).toBe(true); } finally { release.resolve(); }
  await expect(running).resolves.toBeUndefined(); expect(retained.every(byte => byte === 0)).toBe(true);
});
it('captures the expected context and names before provider getters can replace caller objects', async () => {
  const h = await harness(), actual = h.get.getMockImplementation()!, names = [...h.map.keys()].sort(), expected = { ...h.expected };
  h.get.mockImplementation(async name => { names.splice(0); expected.person = '42'.repeat(32); return await actual(name); });
  await expect(h.run(async material => { expect(material.bootstrap.journal.person).toBe(h.expected.person); expect(material.names).toEqual([...h.map.keys()].sort()); }, { names, expected })).resolves.toBeUndefined();
  expect(h.get.mock.calls.map(([name]) => name)).toEqual([...h.map.keys()].sort());
});
it('never invokes expected-context or supplied-name accessors before rejecting them', async () => {
  const h = await harness(), getter = vi.fn(() => h.expected.person), expected = { ...h.expected }, work = vi.fn(async () => {});
  Object.defineProperty(expected, 'person', { enumerable: true, get: getter });
  await expect(h.run(work, { expected })).rejects.toBeDefined(); expect(getter).not.toHaveBeenCalled(); expect(h.get).not.toHaveBeenCalled();
  const names = [...h.map.keys()].sort(); Object.defineProperty(names, '0', { enumerable: true, get: getter });
  await expect(h.run(work, { names })).rejects.toBeDefined(); expect(getter).not.toHaveBeenCalled(); expect(h.get).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
});
for (const failure of [false, 0, '', undefined]) it('checks first falsy cancellation after the actual source getter before dispatch ' + String(failure), async () => {
  const h = await harness(), work = vi.fn(async () => {}); let lost = false;
  await expect(h.run(work, { source: { get get() { lost = true; return h.get; } }, check() { if (lost) throw failure; } })).rejects.toBe(failure);
  expect(h.get).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
});
for (const failure of [false, 0, '', undefined]) it('wipes all material after first falsy authentication callback failure ' + String(failure), async () => {
  const h = await harness(); let retained!: Uint8Array;
  await expect(h.run(async material => { retained = material.device.secretKey; throw failure; })).rejects.toBe(failure);
  for (const raw of [...h.handed, retained]) expect(raw.every(byte => byte === 0)).toBe(true);
});
it('never lets mutation of a returned copy replace the private captured bootstrap', async () => {
  const h = await harness(), before = new Uint8Array(h.map.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)!);
  await expect(h.run(async material => { (await material.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!.fill(9); expect(await material.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)).toEqual(before); })).resolves.toBeUndefined();
  expect(h.get).toHaveBeenCalledTimes(4);
});
it('rejects an index-only malformed protected root list even when no raw root has arrived', async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.map.set('roots:' + '11'.repeat(16), utf8('[17]'));
  await expect(h.run(work)).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled();
});
it('admits8192 structurally supported captured names without inheriting generic JSON limits or opening any value twice', async () => {
  const h = await harness(), groups = new Map<string, string[]>();
  for (let index = 0; index < 8156; index++) {
    const vault = Math.floor(index / 256).toString(16).padStart(32, '0'), raw = new Uint8Array(32); new DataView(raw.buffer).setUint32(0, index + 1, false);
    const fp = rootFingerprint(toHex(raw)), list = groups.get(vault) ?? []; list.push(fp); groups.set(vault, list); h.map.set('root:' + vault + ':' + fp, raw);
  }
  for (const [vault, list] of groups) h.map.set('roots:' + vault, utf8(JSON.stringify(list)));
  expect(h.map.size).toBe(8192);
  await expect(h.run(async material => { expect(material.names).toHaveLength(8192); })).resolves.toBeUndefined();
  expect(h.get).toHaveBeenCalledTimes(8192); expect(new Set(h.get.mock.calls.map(([name]) => name)).size).toBe(8192);
});
for (const shape of ['duplicate', 'reverse', 'extra-property'] as const) it('rejects a noncanonical ' + shape + ' captured name list before a protected get', async () => {
  const h = await harness(), work = vi.fn(async () => {}), names = [...h.map.keys()].sort();
  if (shape === 'duplicate') names.splice(1, 0, names[0]!); if (shape === 'reverse') names.reverse(); if (shape === 'extra-property') Object.defineProperty(names, 'future', { value: 'ignore-me' });
  const error = await h.run(work, { names }).then(() => null, error => error); expect(h.get).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled(); expect(error).toBeDefined(); expect(error).not.toBeNull();
});
for (const failure of [false, 0, '', undefined]) it('retains first falsy callback failure through a later actual detached-buffer cleanup failure ' + String(failure), async () => {
  const h = await harness(), owned: { moved: Uint8Array | null } = { moved: null };
  try {
    await expect(h.run(async material => { owned.moved = structuredClone(material.device.secretKey, { transfer: [material.device.secretKey.buffer as ArrayBuffer] }); throw failure; })).rejects.toBe(failure);
  } finally { owned.moved?.fill(0); }
  for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
});
it('rechecks the public handoff after logical cancellation queued by actual cleanup', async () => {
  const h = await harness(), actual = OpeningScope.prototype.cancel; let lost = false;
  vi.spyOn(OpeningScope.prototype, 'cancel').mockImplementation(function (this: OpeningScope) { actual.call(this); queueMicrotask(() => { lost = true; }); });
  await expect(h.run(async () => 42, { check() { if (lost) throw false; } })).rejects.toBe(false);
  for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
});
it('holds a BOM-prefixed signer URI without normalizing its protected bytes', async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.map.set('signer', new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('bunker://fixture')]));
  await expect(h.run(work)).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled();
});
for (const position of [0, 1]) it('refuses a source view with hidden backing at offset ' + position, async () => {
  const h = await harness(), work = vi.fn(async () => {}), backing = new Uint8Array(65); backing.set(h.map.get('device')!, position); const raw = backing.subarray(position, position + 64);
  h.get.mockImplementationOnce(async () => { h.handed.push(raw); return raw; });
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'invalid-value' }); expect(work).not.toHaveBeenCalled(); expect(raw.every(byte => byte === 0)).toBe(true);
});
it('captures intrinsic dimensions without invoking overridden input length, slice or iteration', async () => {
  const h = await harness(), actual = h.get.getMockImplementation()!, getter = vi.fn(() => { throw false; });
  h.get.mockImplementationOnce(async name => { const raw = (await actual(name))!; Object.defineProperties(raw, { length: { get: getter }, slice: { value: getter }, [Symbol.iterator]: { value: getter } }); return raw; });
  await expect(h.run(async material => { expect(material.device.pubkey).toBe(h.expected.device); })).resolves.toBeUndefined(); expect(getter).not.toHaveBeenCalled();
});
it('publishes immutable exact root-index metadata after one parse, preserving order and duplicates without frontier authority', async () => {
  const h = await harness(), vault = '11'.repeat(16), a = 'aa'.repeat(32), b = 'bb'.repeat(32), index = JSON.stringify([b, a, b]);
  h.map.set('roots:' + vault, utf8(index)); const parse = vi.spyOn(JSON, 'parse');
  await h.run(async material => {
    expect(material.rootIndexes).toEqual([{ vault, fingerprints: [b, a, b] }]);
    expect(Object.isFrozen(material.rootIndexes)).toBe(true); expect(Object.isFrozen(material.rootIndexes[0])).toBe(true);
    expect(Object.isFrozen(material.rootIndexes[0]!.fingerprints)).toBe(true);
    expect(() => (material.rootIndexes[0]!.fingerprints as string[]).push(a)).toThrow(TypeError);
    expect(parse.mock.calls.filter(([wire]) => wire === index)).toHaveLength(1);
  });
  expect(h.get.mock.calls.map(([name]) => name)).toEqual([...h.map.keys()].sort());
});
it('owns root-index metadata before later parsing can mutate the original parsed array', async () => {
  const h = await harness(), vault = '22'.repeat(16), fp = 'cc'.repeat(32), index = JSON.stringify([fp]), original = JSON.parse;
  h.map.set('roots:' + vault, utf8(index)); let handed: string[] | null = null, attempted = false, blocked: unknown;
  vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    if (text === index) { handed = [fp]; return handed; }
    if (handed && !attempted) { attempted = true; try { handed.fill('dd'.repeat(32)); } catch (error) { blocked = error; } }
    return original(text, reviver);
  });
  await expect(h.run(async material => { expect(material.rootIndexes).toEqual([{ vault, fingerprints: [fp] }]); })).resolves.toBeUndefined();
  expect(blocked).toBeUndefined(); expect(handed).toEqual(['dd'.repeat(32)]);
});
it('retains an empty or index-first root list independently of missing raw root bytes', async () => {
  const h = await harness(), a = '33'.repeat(16), b = '44'.repeat(16), fp = 'ee'.repeat(32);
  h.map.set('roots:' + b, utf8(JSON.stringify([fp]))); h.map.set('roots:' + a, utf8('[]'));
  await h.run(async material => { expect(material.rootIndexes).toEqual([{ vault: a, fingerprints: [] }, { vault: b, fingerprints: [fp] }]); });
});
