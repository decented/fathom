import { afterEach, describe, expect, it, vi } from 'vitest';
import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent } from 'nostr-tools/pure';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex, toHex } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import { insecureSeededRng } from '../ports';
import { buildRecordWrap, wireBytes } from './record-wrap';
import { buildDeviceSetupHello, buildDeviceSetupRoot } from './device-setup-message';
import { DeviceSetupRemovalEnvelopeHeld, withDeviceSetupRemovalEnvelope, type DeviceSetupRemovalEnvelope } from './device-setup-removal-envelope';

vi.mock('nostr-tools/nip44', { spy: true });
const actualNip44 = await vi.importActual<typeof nip44>('nostr-tools/nip44');
afterEach(() => {
  vi.restoreAllMocks();
  // An automatically spied ESM export retains mockImplementation across restoreAllMocks.
  vi.mocked(nip44.getConversationKey).mockImplementation(actualNip44.getConversationKey);
  vi.mocked(nip44.decrypt).mockImplementation(actualNip44.decrypt);
});
const NOW = 1800000000;
function fixture() {
  const s = scenario(); s.standardFamily();
  const device = s.fx.devices.samPhone, source = s.fx.devices.mumPhone, record = s.fx.recordEvents.at(-1)!;
  const familyId = s.fx.familyId, rng = insecureSeededRng('removal-envelope'), scope = new OpeningScope(), clock = { nowSeconds: () => NOW };
  const root = fromHex('35'.repeat(32), 32), vault = '67'.repeat(16), recipientBinding = '89'.repeat(32);
  const rootBuilt = buildDeviceSetupRoot({ device: source, recipient: device.pubkey, root, vault, recipientBinding, rng, scope, clock, check() {} }), rootWire = rootBuilt.wire;
  const recordWire = buildRecordWrap({ device: source, recipient: device.pubkey, record, rng, scope, clock }).wire;
  const check = vi.fn(), charge = vi.fn();
  function open<T>(wire: string, work: (value: DeviceSetupRemovalEnvelope) => Promise<T>, options: Partial<{ familyId: string; source: string; check(): void; charge(bytes: number): void }> = {}) {
    return withDeviceSetupRemovalEnvelope({ wire, device, familyId, source: source.pubkey, check, charge, work, ...options });
  }
  function envelope(inner: ReturnType<typeof verifySignedEvent>, options: { sealKind?: number; sealTags?: string[][]; outerKind?: number; outerTags?: string[][]; innerWire?: string; sealWire?: (wire: string) => string; sealDevice?: typeof source } = {}) {
    const sealDevice = options.sealDevice ?? source, key = nip44.getConversationKey(sealDevice.secretKey, device.pubkey);
    const seal = finalizeEvent({ kind: options.sealKind ?? 13, created_at: NOW, tags: options.sealTags ?? [], content: nip44.encrypt(options.innerWire ?? wireJson(inner!), key, rng.bytes(32)) }, sealDevice.secretKey);
    key.fill(0); const ephemeral = newDeviceKey(rng), outerKey = nip44.getConversationKey(ephemeral.secretKey, device.pubkey);
    try {
      const sealWire = wireJson(verifySignedEvent(seal)!);
      return wireJson(verifySignedEvent(finalizeEvent({ kind: options.outerKind ?? 1059, created_at: NOW, tags: options.outerTags ?? [['p', device.pubkey]], content: nip44.encrypt(options.sealWire?.(sealWire) ?? sealWire, outerKey, rng.bytes(32)) }, ephemeral.secretKey))!);
    } finally { ephemeral.secretKey.fill(0); outerKey.fill(0); }
  }
  return { s, device, source, record, familyId, root, vault, recipientBinding, rootBuilt, rootWire, recordWire, scope, rng, clock, open, check, charge, envelope };
}
async function refuses(promise: Promise<unknown>, reason?: DeviceSetupRemovalEnvelopeHeld['reason']) {
  try { await promise; throw Error('unexpected success'); }
  catch (error) { expect(error).toBeInstanceOf(DeviceSetupRemovalEnvelopeHeld); if (reason) expect((error as DeviceSetupRemovalEnvelopeHeld).reason).toBe(reason); }
}

describe('removal-only single-open envelope classification', () => {
  it('opens the actual record producer without confusing transport author and record identity', async () => {
    const h = fixture(), before = h.device.secretKey.slice();
    await h.open(h.recordWire, async value => {
      expect(value.kind).toBe('record'); expect(value.inner).toEqual(h.record);
      expect(value.inner.pubkey).not.toBe(value.seal.pubkey);
      if (value.kind === 'record') expect(value.record.eventId).toBe(h.record.id);
    });
    expect(h.device.secretKey).toEqual(before); expect(h.charge).toHaveBeenCalledTimes(2);
  });
  it('opens the actual root producer, charges every decoded layer once, then expires borrowed bytes', async () => {
    const h = fixture(); let held!: DeviceSetupRemovalEnvelope; vi.mocked(nip44.decrypt).mockClear();
    await h.open(h.rootWire, async value => {
      held = value; expect(value.kind).toBe('root'); if (value.kind !== 'root') throw Error('wrong carrier');
      expect(value.root).toEqual(h.root); expect(value.vault).toBe(h.vault); expect(value.fp).toBe(rootFingerprint(toHex(h.root)));
      expect(value.recipientBinding).toBe(h.recipientBinding); expect(Object.isFrozen(value)).toBe(true);
      expect(h.charge.mock.calls.map(call => call[0])).toEqual([
        wireBytes(wireJson(value.seal)), wireBytes(wireJson(value.inner)),
        wireBytes(JSON.stringify({ v: 1, vault: h.vault, type: 'root', root: toHex(h.root) })), 32,
      ]);
    });
    if (held.kind === 'root') expect(held.root).toEqual(new Uint8Array(32));
    expect(nip44.decrypt).toHaveBeenCalledTimes(3);
    expect(() => held.check()).toThrow(DeviceSetupRemovalEnvelopeHeld);
  });
  it('wipes every actual conversation key and copied device secret after returned work', async () => {
    const h = fixture(), keys: Uint8Array[] = [], secrets: Uint8Array[] = [], before = h.device.secretKey.slice();
    vi.spyOn(nip44, 'getConversationKey').mockImplementation((secret, peer) => {
      secrets.push(secret); const key = actualNip44.getConversationKey(secret, peer); keys.push(key); return key;
    });
    await h.open(h.rootWire, async value => { expect(value.kind).toBe('root'); expect(secrets[0]).toEqual(before); });
    expect(keys).toHaveLength(3); for (const key of keys) expect(key).toEqual(new Uint8Array(32));
    for (const secret of secrets) { expect(secret).not.toBe(h.device.secretKey); expect(secret).toEqual(new Uint8Array(32)); }
    expect(h.device.secretKey).toEqual(before);
  });
  it('stops decoding immediately when the shared byte counter refuses the first layer', async () => {
    const h = fixture(), work = vi.fn(async () => {}); vi.mocked(nip44.decrypt).mockClear();
    await expect(h.open(h.rootWire, work, { charge() { throw 0; } })).rejects.toBe(0);
    expect(nip44.decrypt).toHaveBeenCalledTimes(1); expect(work).not.toHaveBeenCalled();
  });
  it.each([false, 0, '', undefined])('preserves a falsy actual crypto provider failure %s through later logical failure', async failure => {
    const h = fixture(); let late = false;
    vi.spyOn(nip44, 'getConversationKey').mockImplementation(() => { late = true; throw failure; });
    await expect(h.open(h.rootWire, async () => {}, { check() { if (late) throw Error('later cancellation'); } })).rejects.toBe(failure);
  });
  it('holds a cryptographically valid foreign family before returning a record', async () => {
    const h = fixture(), work = vi.fn(async () => {});
    await refuses(h.open(h.recordWire, work, { familyId: '00'.repeat(16) }), 'foreign-family'); expect(work).not.toHaveBeenCalled();
  });
  it('holds a valid root from another source while allowing independently signed record delivery', async () => {
    const h = fixture(), source = h.s.fx.devices.tabletAda.pubkey, work = vi.fn(async () => {});
    await refuses(h.open(h.rootWire, work, { source }), 'foreign-sender'); expect(work).not.toHaveBeenCalled();
    await h.open(h.recordWire, async value => { expect(value.kind).toBe('record'); }, { source });
  });
  it('requires the root inner and seal to have the exact original source author', async () => {
    const h = fixture(), other = h.s.fx.devices.tabletAda;
    await refuses(h.open(h.envelope(h.rootBuilt.inner, { sealDevice: other }), async () => {}), 'foreign-sender');
    const foreign = buildDeviceSetupRoot({ device: other, recipient: h.device.pubkey, root: h.root, vault: h.vault, recipientBinding: h.recipientBinding, rng: h.rng, clock: h.clock, scope: h.scope, check() {} });
    await refuses(h.open(h.envelope(foreign.inner), async () => {}), 'foreign-sender');
  });
  it.each(['recipient', 'binding', 'extra-tag', 'payload-order', 'payload-field', 'root-bytes'] as const)('holds invalid root %s', async which => {
    const h = fixture(), original = h.rootBuilt.inner, key = actualNip44.getConversationKey(h.source.secretKey, h.device.pubkey);
    try {
      let tags = original.tags.map(tag => [...tag]), content = original.content;
      if (which === 'recipient') tags[0] = ['p', h.source.pubkey];
      if (which === 'binding') tags[1] = ['e', '00'];
      if (which === 'extra-tag') tags.push(['x', 'unknown']);
      if (['payload-order', 'payload-field', 'root-bytes'].includes(which)) {
        const payload = which === 'payload-order' ? { type: 'root', v: 1, vault: h.vault, root: toHex(h.root) }
          : which === 'payload-field' ? { v: 1, vault: h.vault, type: 'root', root: toHex(h.root), extra: true }
          : { v: 1, vault: h.vault, type: 'root', root: '00' };
        content = actualNip44.encrypt(JSON.stringify(payload), key, h.rng.bytes(32));
      }
      const inner = verifySignedEvent(finalizeEvent({ kind: 4462, created_at: NOW, tags, content }, h.source.secretKey))!;
      const work = vi.fn(async () => {}); await refuses(h.open(h.envelope(inner), work), 'invalid-envelope'); expect(work).not.toHaveBeenCalled();
    } finally { key.fill(0); }
  });
  it.each(['outer-kind', 'outer-recipient', 'outer-multiple-p', 'seal-kind', 'seal-tags', 'inner-signature', 'noncanonical-inner', 'noncanonical-seal'] as const)('holds %s', async which => {
    const h = fixture(); const options = which === 'outer-kind' ? { outerKind: 1 }
      : which === 'outer-recipient' ? { outerTags: [['p', h.s.fx.people.sam.pubkey]] }
      : which === 'outer-multiple-p' ? { outerTags: [['p', h.device.pubkey], ['p', h.source.pubkey]] }
      : which === 'seal-kind' ? { sealKind: 14 } : which === 'seal-tags' ? { sealTags: [['p', h.device.pubkey]] }
      : which === 'inner-signature' ? { innerWire: wireJson({ ...h.record, sig: '00'.repeat(64) }) }
      : which === 'noncanonical-inner' ? { innerWire: wireJson(h.record) + ' ' }
      : { sealWire: (wire: string) => wire + ' ' };
    const work = vi.fn(async () => {}); await refuses(h.open(h.envelope(h.record, options), work), 'invalid-envelope'); expect(work).not.toHaveBeenCalled();
  });
  it('holds noncanonical outer wire without opening or charging any plaintext', async () => {
    const h = fixture(); await refuses(h.open(h.rootWire + ' ', async () => {}), 'invalid-envelope'); expect(h.charge).not.toHaveBeenCalled();
  });
  it('holds newer unparsed family formats and unsupported signed inner kinds', async () => {
    const h = fixture();
    const newer = verifySignedEvent(finalizeEvent({ kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.record.content), v: 2 }) }, h.source.secretKey))!;
    await refuses(h.open(h.envelope(newer), async () => {}), 'invalid-envelope');
    const hello = buildDeviceSetupHello({ device: h.source, recipient: h.device.pubkey, code: '45'.repeat(16), rng: h.rng, clock: h.clock, scope: h.scope, check() {} });
    await refuses(h.open(hello.wire, async () => {}), 'unsupported-inner');
  });
  it.each([false, 0, '', undefined])('preserves first falsy byte-budget failure %s without callback admission', async failure => {
    const h = fixture(), work = vi.fn(async () => {});
    await expect(h.open(h.rootWire, work, { charge() { throw failure; } })).rejects.toBe(failure); expect(work).not.toHaveBeenCalled();
  });
  it.each([false, 0, '', undefined])('preserves first falsy callback failure %s through detached-root cleanup', async failure => {
    const h = fixture();
    await expect(h.open(h.rootWire, async value => {
      if (value.kind !== 'root') throw Error('wrong carrier');
      structuredClone(value.root.buffer, { transfer: [value.root.buffer] }); throw failure;
    })).rejects.toBe(failure);
  });
  it('keeps borrowed root bytes alive until actual asynchronous callback settlement', async () => {
    const h = fixture(); let entered!: () => void, release!: () => void, borrowed!: Uint8Array, settled = false;
    const entry = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
    const pending = h.open(h.rootWire, async value => {
      if (value.kind !== 'root') throw Error('wrong carrier'); borrowed = value.root; entered(); await barrier;
      expect(value.root).toEqual(h.root); value.check(); return 7;
    }).then(value => { settled = true; return value; });
    await entry; await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); expect(borrowed).toEqual(h.root);
    release(); expect(await pending).toBe(7); expect(borrowed).toEqual(new Uint8Array(32));
  });
  it('checks logical cancellation queued by actual callback completion before public handoff', async () => {
    const h = fixture(); let cancelled = false;
    await expect(h.open(h.rootWire, async () => { queueMicrotask(() => { cancelled = true; }); return 'not handed off'; }, {
      check() { if (cancelled) throw 0; },
    })).rejects.toBe(0);
  });
  it('rechecks public handoff after cancellation queued by actual final root cleanup', async () => {
    const h = fixture(), fill = Uint8Array.prototype.fill; let borrowed: Uint8Array | null = null, cancelled = false;
    vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, value: number, start?: number, end?: number) {
      const result = fill.call(this, value, start, end); if (this === borrowed) queueMicrotask(() => { cancelled = true; }); return result;
    });
    await expect(h.open(h.rootWire, async value => { if (value.kind === 'root') borrowed = value.root; return 3; }, {
      check() { if (cancelled) throw false; },
    })).rejects.toBe(false);
    expect(borrowed).toEqual(new Uint8Array(32));
  });
  it('rejects mismatched held device secret before plaintext acquisition', async () => {
    const h = fixture(), work = vi.fn(async () => {}); vi.mocked(nip44.getConversationKey).mockClear();
    await expect(withDeviceSetupRemovalEnvelope({ wire: h.rootWire, device: { pubkey: h.device.pubkey, secretKey: h.source.secretKey }, familyId: h.familyId, source: h.source.pubkey, check: h.check, charge: h.charge, work })).rejects.toThrow();
    expect(work).not.toHaveBeenCalled(); expect(h.charge).not.toHaveBeenCalled(); expect(nip44.getConversationKey).not.toHaveBeenCalled();
  });
});
