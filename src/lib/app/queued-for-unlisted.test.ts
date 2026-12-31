import { afterEach, describe, expect, it, vi } from 'vitest';
import { addressedTo, type Family, familyOnRelay, openMessage, removeDevice, rootIn, save, shows } from '../../../test/fixtures/family-on-relay';

// Spec 04 §5: a key message that an earlier version made ready for a device the family record doesn't list, whole app.

/** `on`: keys and roots go to every bound device, as before the record's list counted. */
const before = vi.hoisted(() => ({ on: false }));
vi.mock('../core/bindings/signer-only', async (original) => {
  const actual = await original<typeof import('../core/bindings/signer-only')>();
  return { ...actual, listedDevice: (...args: Parameters<typeof actual.listedDevice>) => before.on || actual.listedDevice(...args) };
});
const open: Family[] = [];
afterEach(async () => { before.on = false; for (const f of open.splice(0)) await f.close(); });

describe('key messages made ready for a device that is bound but not listed', { timeout: 600_000 }, () => {
  it('are not sent once the app has this version, neither the keys nor the roots, and the parents read each other', async () => {
    const f = await familyOnRelay('queued before', { unlisted: 'tablet' }); open.push(f);
    const to = f.tablet.pubkey, held = (events: readonly Parameters<typeof rootIn>[0][]) => { const his = events.filter((e) => addressedTo(e, to)); return { keys: his.filter((e) => openMessage(e, f.tablet) !== null).length, roots: his.flatMap((e) => rootIn(e, f.tablet)).length }; };
    before.on = true; f.relay.away.for = (e) => addressedTo(e, to);
    const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(10);
    expect((await removeDevice(f, mum, f.laptop.pubkey)).minutes).not.toBeNull();
    await f.until(() => { const t = held(f.relay.away.tried); return t.keys > 0 && t.roots > 0; });
    const tried = held(f.relay.away.tried); expect(tried.keys).toBeGreaterThan(0); expect(tried.roots).toBeGreaterThan(0);
    await mum.close(); await dad.close(); before.on = false; f.relay.away.for = null;
    await mum.open(); await dad.open(); await f.pass(30);
    expect(held(f.relay.events)).toEqual({ keys: 0, roots: 0 });
    await save(mum, f.mum.pubkey, 1); await save(dad, f.dad.pubkey, 2);
    expect(await f.until(() => shows(dad, 1) && shows(mum, 2))).toBe(true);
    expect(held(f.relay.events)).toEqual({ keys: 0, roots: 0 });
  });
});
