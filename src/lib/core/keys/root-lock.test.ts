import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { verifySignedEvent } from '../events/event';
import { newDeviceKey } from '../events/fact-event';
import { fixedClock, insecureSeededRng } from '../ports';
import { acceptRoot, buildRootHello, buildRootLock, openRootHello, openRootLock } from './root-lock';
import { newId, newRoot, rootFingerprint } from './vault';
import { openIdentityWrap } from '../sync/identity-wrap';

const f = makeFixtureFamily();
const clock = fixedClock(1_700_000_000);
const mumSigner = () => fakeSigner({ key: f.people.mum.key });
const device = f.devices.dadPhone;
const vaultId = f.record.vaults.find((v) => v.pubkey === f.people.sam.pubkey)!.vaultId;
const root = f.vaults.sam.root;
const lock = (recipient = f.people.mum.pubkey) => buildRootLock({ device, recipient, vaultId, root, rng: insecureSeededRng('lock'), clock });

describe('root locks', () => {
  it('lock -> open round trip, using only nip44 decrypt on the signer', async () => {
    const signer = mumSigner();
    const wrap = lock();
    expect(await openRootLock({ wrap, signer })).toEqual({ ok: true, vaultId, root, from: device.pubkey });
    expect(signer.requests.every((r) => r.method === 'nip44_decrypt')).toBe(true);
    expect(signer.requests.length).toBe(3);
  });

  it('builds NIP-59 layers: wrap by an ephemeral key, seal and signed 4462 by the device', () => {
    const wrap = lock();
    expect(wrap.kind).toBe(1059);
    expect(wrap.tags).toEqual([['p', f.people.mum.pubkey]]);
    expect(wrap.pubkey).not.toBe(device.pubkey);
    expect(verifySignedEvent(wrap)).not.toBeNull();
    const seal = JSON.parse(nip44.decrypt(wrap.content, nip44.getConversationKey(f.people.mum.key.secretKey, wrap.pubkey)));
    expect(seal.kind).toBe(13);
    expect(seal.pubkey).toBe(device.pubkey);
    expect(seal.tags).toEqual([]);
    const inner = JSON.parse(nip44.decrypt(seal.content, nip44.getConversationKey(f.people.mum.key.secretKey, device.pubkey)));
    expect(inner.kind).toBe(4462);
    expect(inner.pubkey).toBe(device.pubkey);
    expect(inner.tags).toEqual([['p', f.people.mum.pubkey]]);
    expect(verifySignedEvent(inner)).not.toBeNull();
    expect(JSON.parse(nip44.decrypt(inner.content, nip44.getConversationKey(f.people.mum.key.secretKey, device.pubkey)))).toEqual({ v: 1, vault: vaultId, type: 'root', root });
  });

  it('two locks of the same root differ (fresh ephemeral key)', () => {
    expect(lock().id).not.toBe(buildRootLock({ device, recipient: f.people.mum.pubkey, vaultId, root, rng: insecureSeededRng('other'), clock }).id);
  });

  it('a lock to someone else is bad, without asking the signer', async () => {
    const signer = mumSigner();
    expect(await openRootLock({ wrap: lock(f.people.dad.pubkey), signer })).toEqual({ ok: false, bad: true });
    expect(signer.requests).toEqual([]);
    // Same wrap really is unopenable for mum even if she tried: addressed to dad.
    expect(await openRootLock({ wrap: lock(f.people.dad.pubkey), signer: fakeSigner({ key: f.people.dad.key }) })).toMatchObject({ ok: true });
  });

  it('a signer that refuses, times out or is unreachable is a signer error, not a bad lock, and never throws (spec 05 §9, M1c final review H2)', async () => {
    expect(await openRootLock({ wrap: lock(), signer: fakeSigner({ key: f.people.mum.key, dependant: true }) })).toEqual({ ok: false, signerError: true });
    expect(await openRootLock({ wrap: lock(), signer: fakeSigner({ key: f.people.mum.key, available: () => false }) })).toEqual({ ok: false, signerError: true });
    const timingOut = { ...mumSigner(), nip44: { encrypt: async () => '', decrypt: async () => Promise.reject(Object.assign(new Error('deadline'), { name: 'TimeoutError' })) } };
    expect(await openRootLock({ wrap: lock(), signer: timingOut })).toEqual({ ok: false, signerError: true });
  });

  it('a layer the signer cannot decrypt (a junk wrap\'s MAC) is bad, so junk is settled (spec 05 §6)', async () => {
    const junk = verifySignedEvent(finalizeEvent({ kind: 1059, created_at: 1, tags: [['p', f.people.mum.pubkey]], content: nip44.encrypt('{}', nip44.getConversationKey(device.secretKey, f.people.dad.pubkey)) }, device.secretKey))!;
    expect(await openRootLock({ wrap: junk, signer: mumSigner() })).toEqual({ ok: false, bad: true });
  });

  // Hand-build a wrap with arbitrary layers to probe what opens and what does not.
  function craft(o: { innerKind?: number; payload?: unknown; sealKind?: number; sealBy?: typeof device; innerBy?: typeof device; innerTo?: string; sealJson?: string; innerTags?: string[][]; wrapTags?: string[][] }) {
    const me = f.people.mum;
    const innerBy = o.innerBy ?? device;
    const sealBy = o.sealBy ?? device;
    const ck = (k: Uint8Array, p: string) => nip44.getConversationKey(k, p);
    const inner = finalizeEvent(
      { kind: o.innerKind ?? 4462, created_at: 1, tags: o.innerTags ?? [['p', o.innerTo ?? me.pubkey]], content: nip44.encrypt(JSON.stringify('payload' in o ? o.payload : { v: 1, vault: vaultId, type: 'root', root }), ck(innerBy.secretKey, me.pubkey)) },
      innerBy.secretKey,
    );
    const seal = finalizeEvent({ kind: o.sealKind ?? 13, created_at: 1, tags: [], content: nip44.encrypt(JSON.stringify(inner), ck(sealBy.secretKey, me.pubkey)) }, sealBy.secretKey);
    const eph = newDeviceKey(insecureSeededRng('eph'));
    const wrap = finalizeEvent({ kind: 1059, created_at: 1, tags: o.wrapTags ?? [['p', me.pubkey]], content: nip44.encrypt(o.sealJson ?? JSON.stringify(seal), ck(eph.secretKey, me.pubkey)) }, eph.secretKey);
    return verifySignedEvent(wrap)!;
  }

  it('crafted valid lock opens (harness sanity)', async () => {
    expect(await openRootLock({ wrap: craft({}), signer: mumSigner() })).toEqual({ ok: true, vaultId, root, from: device.pubkey });
  });

  it('a wrap that opens but is not a 4462 root is bad', async () => {
    const signer = mumSigner();
    expect(await openRootLock({ wrap: craft({ innerKind: 4464 }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ payload: { v: 1, vault: vaultId, type: 'epochs', tiers: {} } }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ payload: { v: 2, vault: vaultId, type: 'root', root } }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ payload: { v: 1, vault: 'short', type: 'root', root } }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ payload: { v: 1, vault: vaultId, type: 'root', root: 'zz' } }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ payload: 'text' }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ payload: null }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ sealKind: 14 }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ sealJson: 'not json' }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ sealJson: '{"a":1}' }), signer })).toEqual({ ok: false, bad: true });
  });

  it('rejects a seal whose author is not the inner event author, and an inner addressed elsewhere', async () => {
    const signer = mumSigner();
    expect(await openRootLock({ wrap: craft({ sealBy: f.devices.mumPhone }), signer })).toEqual({ ok: false, bad: true });
    expect(await openRootLock({ wrap: craft({ innerTo: f.people.dad.pubkey }), signer })).toEqual({ ok: false, bad: true });
  });

  it('a wrap or inner 4462 with more than the one `p` tag to us is bad, for the restore opener and the identity inbox alike (06 §5)', async () => {
    const signer = mumSigner(), me = f.people.mum.pubkey, other = f.people.dad.pubkey;
    for (const wrap of [craft({ innerTags: [['p', me], ['p', other]] }), craft({ innerTags: [['p', other], ['p', me]] }), craft({ wrapTags: [['p', me], ['p', other]] })]) {
      expect(await openRootLock({ wrap, signer })).toEqual({ ok: false, bad: true });
      expect(await openIdentityWrap({ wrap, signer })).toEqual({ ok: false, bad: true });
    }
    expect(await openIdentityWrap({ wrap: craft({}), signer })).toMatchObject({ ok: true, kind: 'root-lock', vaultId, root });
  });

  it('a non-wrap kind is bad', async () => {
    const e = finalizeEvent({ kind: 1, created_at: 1, tags: [['p', f.people.mum.pubkey]], content: 'x' }, device.secretKey);
    expect(await openRootLock({ wrap: verifySignedEvent(e)!, signer: mumSigner() })).toEqual({ ok: false, bad: true });
  });

  it('refuses oversize wrap or seal content before asking the signer, and never throws', async () => {
    const signer = mumSigner();
    const good = lock();
    const big = 'A'.repeat(8193);
    // Oversize wrap content (an unsigned-content clone is enough: the size check precedes any decrypt).
    expect(await openRootLock({ wrap: { ...good, content: big }, signer })).toEqual({ ok: false, bad: true });
    expect(signer.requests).toEqual([]);
    // Oversize seal content: a real wrap around a seal whose content is too long. (The wrap, which wraps the seal, is then over the cap too, so no decrypt happens at all; the seal check is the second line.)
    const me = f.people.mum;
    const ck = (k: Uint8Array, p: string) => nip44.getConversationKey(k, p);
    const seal = finalizeEvent({ kind: 13, created_at: 1, tags: [], content: 'A'.repeat(8193) }, device.secretKey);
    const eph = newDeviceKey(insecureSeededRng('eph-big'));
    const wrap = verifySignedEvent(finalizeEvent({ kind: 1059, created_at: 1, tags: [['p', me.pubkey]], content: nip44.encrypt(JSON.stringify(seal), ck(eph.secretKey, me.pubkey)) }, eph.secretKey))!;
    expect(await openRootLock({ wrap, signer })).toEqual({ ok: false, bad: true });
    expect(signer.requests).toEqual([]);
    expect(await openRootLock({ wrap: good, signer: mumSigner() })).toMatchObject({ ok: true }); // a genuine lock is far below the cap
  });

  it('buildRootLock rejects malformed arguments', () => {
    const base = { device, recipient: f.people.mum.pubkey, vaultId, root, rng: insecureSeededRng('x'), clock };
    expect(() => buildRootLock({ ...base, recipient: 'nope' })).toThrow();
    expect(() => buildRootLock({ ...base, vaultId: 'nope' })).toThrow();
    expect(() => buildRootLock({ ...base, root: 'nope' })).toThrow();
  });
});

describe('root lock key hygiene (M2 final review L4; spec 15 §3-§4)', () => {
  it('zeroes the gift wrap\'s one-time secret key once it has signed', () => {
    const fx = makeFixtureFamily();
    const base = insecureSeededRng('wrap-key');
    const handed: { arr: Uint8Array; copy: Uint8Array }[] = [];
    const rng = { bytes: (n: number) => { const arr = base.bytes(n); handed.push({ arr, copy: arr.slice() }); return arr; } };
    const wrap = buildRootLock({ device: fx.devices.mumPhone, recipient: fx.people.mum.pubkey, vaultId: fx.vaults.mum.vaultId, root: fx.vaults.mum.root, rng, clock: fixedClock(1_800_000_000) });
    const eph = handed.filter((h) => h.copy.length === 32 && (() => { try { return getPublicKey(h.copy) === wrap.pubkey; } catch { return false; } })());
    expect(eph).toHaveLength(1);
    expect(eph[0]!.arr.every((b) => b === 0)).toBe(true);
  });
});

describe('acceptRoot', () => {
  it('is current when the fingerprint matches the record (spec 06 §6)', () => {
    expect(acceptRoot(f.record, vaultId, root)).toBe('current');
  });
  it('is read-only for a real fingerprint mismatch or a malformed root', () => {
    const other = newRoot(insecureSeededRng('other-root'));
    expect(rootFingerprint(other)).not.toBe(rootFingerprint(root));
    expect(acceptRoot(f.record, vaultId, other)).toBe('read-only');
    expect(acceptRoot(f.record, vaultId, 'nope')).toBe('read-only');
  });
  it('needs the binding check when the record has no entry or no root_fp for the vault (spec 06 §6)', () => {
    expect(acceptRoot(f.record, newId(insecureSeededRng('v')), root)).toBe('needs-binding');
    const noFp = { ...f.record, vaults: f.record.vaults.map((e) => (e.vaultId === vaultId ? { ...e, rootFp: '' } : e)) };
    expect(acceptRoot(noFp, vaultId, root)).toBe('needs-binding');
    expect(acceptRoot({ ...f.record, vaults: [] }, vaultId, root)).toBe('needs-binding');
  });
});

describe('"root" hellos (spec 06 §5 (c))', () => {
  const fp = rootFingerprint(newRoot(insecureSeededRng('hello-root')));
  const hello = (recipient = f.people.mum.pubkey, args: { vault?: string; n?: number; from?: typeof device } = {}) =>
    buildRootHello({ device: args.from ?? device, recipient, vaultId: args.vault ?? vaultId, rootFp: fp, n: args.n ?? 2, rng: insecureSeededRng('hello'), clock });
  // A wrap around a seal around a signed inner, built by hand so one layer can be wrong (NIP-59 with a signed inner, 06 §5).
  const wrapAround = (inner: object, sealer: typeof device, recipient: string) => {
    const seal = finalizeEvent({ kind: 13, created_at: 1_700_000_000, tags: [], content: nip44.encrypt(JSON.stringify(inner), nip44.getConversationKey(sealer.secretKey, recipient)) }, sealer.secretKey);
    const eph = newDeviceKey(insecureSeededRng('hand-wrap'));
    return verifySignedEvent(finalizeEvent({ kind: 1059, created_at: 1_700_000_000, tags: [['p', recipient]], content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(eph.secretKey, recipient)) }, eph.secretKey))!;
  };

  it('opens with the managing guardian\'s signer: the vault, the new fingerprint and count, and the re-rooting device; never a root', async () => {
    const signer = mumSigner();
    expect(await openRootHello({ wrap: hello(), signer })).toEqual({ ok: true, vaultId, rootFp: fp, n: 2, from: device.pubkey });
    expect(signer.requests.map((r) => r.method)).toEqual(['nip44_decrypt', 'nip44_decrypt']);
  });

  it('is bad when addressed to someone else, without asking the signer', async () => {
    const signer = mumSigner();
    expect(await openRootHello({ wrap: hello(f.people.dad.pubkey), signer })).toEqual({ ok: false, bad: true });
    expect(signer.requests).toEqual([]);
  });

  it('is bad when tampered with: a changed wrap, a seal by another device than the inner\'s, a payload that is not a root hello', async () => {
    const wrap = hello();
    const flipped = { ...wrap, content: (wrap.content[0] === 'A' ? 'B' : 'A') + wrap.content.slice(1) };
    expect(await openRootHello({ wrap: flipped, signer: mumSigner() })).toEqual({ ok: false, bad: true });
    const inner = (content: unknown, by = device) => finalizeEvent({ kind: 4467, created_at: 1_700_000_000, tags: [['p', f.people.mum.pubkey]], content: JSON.stringify(content) }, by.secretKey);
    const good = { kind: 'root', vault_id: vaultId, root_fp: fp, n: 2 };
    expect(await openRootHello({ wrap: wrapAround(inner(good), device, f.people.mum.pubkey), signer: mumSigner() })).toMatchObject({ ok: true });
    expect(await openRootHello({ wrap: wrapAround(inner(good), f.devices.mumPhone, f.people.mum.pubkey), signer: mumSigner() })).toEqual({ ok: false, bad: true });
    for (const content of [{ ...good, n: 1 }, { ...good, kind: 'devices' }, { ...good, extra: true }, { ...good, root_fp: 'xyz' }]) {
      expect(await openRootHello({ wrap: wrapAround(inner(content), device, f.people.mum.pubkey), signer: mumSigner() }), JSON.stringify(content)).toEqual({ ok: false, bad: true });
    }
    // A root lock is not a hello.
    expect(await openRootHello({ wrap: lock(), signer: mumSigner() })).toEqual({ ok: false, bad: true });
  });

  it('from another family opens, but names a sender and vault the managing guardian\'s checks refuse: opening decides nothing', async () => {
    const stranger = newDeviceKey(insecureSeededRng('other-family-device'));
    const foreignVault = newId(insecureSeededRng('other-family-vault'));
    const o = await openRootHello({ wrap: hello(f.people.mum.pubkey, { vault: foreignVault, from: stranger }), signer: mumSigner() });
    expect(o).toEqual({ ok: true, vaultId: foreignVault, rootFp: fp, n: 2, from: stranger.pubkey });
    // Neither the vault nor the device is this family's, so the binding and record checks (06 §5) have nothing to accept.
    expect(f.record.vaults.some((v) => v.vaultId === foreignVault)).toBe(false);
    expect(Object.values(f.devices).some((d) => d.pubkey === stranger.pubkey)).toBe(false);
  });

  it('is total: a signer that does not answer is a signer error', async () => {
    expect(await openRootHello({ wrap: hello(), signer: fakeSigner({ key: f.people.mum.key, dependant: true }) })).toEqual({ ok: false, signerError: true });
  });
});
