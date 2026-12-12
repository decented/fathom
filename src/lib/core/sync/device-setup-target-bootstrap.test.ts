import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from '../../app/device-setup-target';
import { fromUtf8, utf8 } from '../bytes';
import { createMetaVault } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { captureDeviceSetupTargetBootstrap } from './device-setup-target-bootstrap';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const raw = (await target.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!, scope = new OpeningScope(), vault = createMetaVault(null, null);
  cleanup.push(() => { raw.fill(0); scope.cancel(); vault.wipe(); });
  const codec = createDeviceSetupMetadata({ device: target.device, person: target.row.person, vault, scope, check() {} });
  const args = { raw, expected: { profile: target.row.id, reservation: target.row.deviceSetup!, person: target.row.person, device: target.row.device }, codec, check() {} };
  return { ...h, target, raw, args, run: () => captureDeviceSetupTargetBootstrap(args) };
}
it('audits an actual protected pending bootstrap against its current exact registry context without creating Store state', async () => {
  const h = await harness(), before = await h.target.store.readAll(), bytes = new Uint8Array(h.raw), result = h.run();
  expect(result.hello.wire).toBe(h.target.original.wire); expect(result.hello.innerWire).toBe(h.target.original.inner); expect(result.state).toMatchObject({ profile: h.target.row.id, reservation: h.target.row.deviceSetup, phase: 'pending' });
  expect(h.raw).toEqual(bytes); bytes.fill(0); expect(await h.target.store.readAll()).toEqual(before); expect((await h.db.profile(h.target.row.id))?.deviceSetup).toBe(h.target.row.deviceSetup);
});
for (const field of ['profile', 'reservation', 'person', 'device'] as const) it(`holds an otherwise genuine bootstrap against replaced ${field} context`, async () => {
  const h = await harness(); h.args.expected[field] = '42'.repeat(field === 'profile' || field === 'reservation' ? 16 : 32); expect(h.run).toThrowError(expect.objectContaining({ reason: 'invalid-local-state' }));
});
for (const mutation of ['signature', 'purpose', 'extra', 'order'] as const) it(`refuses a ${mutation} bootstrap without treating protected storage as signed hello authority`, async () => {
  const h = await harness(), body = JSON.parse(fromUtf8(h.raw));
  if (mutation === 'signature') { const event = JSON.parse(body.wire); event.sig = '42'.repeat(64); body.wire = JSON.stringify(event); }
  if (mutation === 'purpose') body.purpose = 'other-purpose'; if (mutation === 'extra') body.extra = 'unrecognized';
  const text = mutation === 'order' ? JSON.stringify(Object.fromEntries(Object.entries(body).reverse())) : JSON.stringify(body);
  const raw = utf8(text); cleanup.push(() => { raw.fill(0); }); h.args.raw = raw; expect(h.run).toThrowError(expect.objectContaining({ reason: 'invalid-local-state' }));
});
it('uses intrinsic protected input dimensions and never invokes overridden length, slice or iterator', async () => {
  const h = await harness(), callback = vi.fn(() => { throw Error('input override'); }); Object.defineProperties(h.raw, { length: { get: callback }, slice: { value: callback }, [Symbol.iterator]: { value: callback } });
  expect(h.run().hello.wire).toBe(h.target.original.wire); expect(callback).not.toHaveBeenCalled();
});
for (const raw of [new Uint8Array([0xc3, 0x28]), new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('{}')])]) it('holds lossy or BOM-prefixed protected bytes', async () => {
  const h = await harness(); h.args.raw = raw; expect(h.run).toThrowError(expect.objectContaining({ reason: 'invalid-local-state' }));
});
