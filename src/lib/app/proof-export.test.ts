import { describe, expect, it } from 'vitest';
import {
  type Clock,
  createVault,
  deriveFactKey,
  encryptMedia,
  epochId,
  type Fathom,
  fromUtf8,
  inProcessLocks,
  type KeyStore,
  memoryKeyStore,
  memoryStore,
  newDeviceKey,
  newId,
  openFathom,
  readFactHeader,
  type SaveRequest,
  type Snapshot,
  tierKey,
  toBase64,
  toHex,
  type VerifiedEvent,
} from '../core';
import { insecureSeededRng } from '../core/ports';
import { collectProof } from '../core/proof/collect';
import { verifyProof } from '../core/proof/verify';
import { fakeSigner } from '../../../test/fake-signer';
import { signDeterministic } from '../../../test/deterministic-sign';
import { makeProof, unconfirmedChosen } from './proof-export';

// spec 10 §4 through the real core session: an adult saves entries (one with a photo, one edited), the identity batches them, and the device builds an evidence bundle
// that the verify core accepts. The bundle carries no key the device holds other than the chosen items' and the bindings' per-fact keys and the chosen media's file keys.

const START = 1_800_000_000;
const id32 = (n: number): string => n.toString(16).padStart(32, '0');

function movingClock(): Clock & { advance(s: number): void } {
  let t = START;
  return { nowSeconds: () => t, advance: (s) => void (t += s) };
}

/** A key store that remembers every value ever put in it, for the leak scan. */
function spyKeyStore(): KeyStore & { values: Uint8Array[] } {
  const inner = memoryKeyStore();
  const values: Uint8Array[] = [];
  return {
    values,
    get: (n) => inner.get(n),
    put: async (n, v) => {
      values.push(v.slice());
      await inner.put(n, v);
    },
    delete: (n) => inner.delete(n),
  };
}

async function adultWithEntries() {
  const rng = insecureSeededRng('proof-export');
  const clock = movingClock();
  const identity = newDeviceKey(rng);
  const adult = identity.pubkey;
  const signer = fakeSigner({ key: identity });
  const device = newDeviceKey(rng);
  const keyStore = spyKeyStore();
  const store = memoryStore();
  const { entry: vault, root } = await createVault({ rng, keyStore, owner: adult, tierNames: ['private', 'family'] });
  const familyId = id32(0xfa);
  const record = (version: number, devices?: Record<string, string[]>): VerifiedEvent =>
    signDeterministic({
      kind: 4464,
      created_at: START - 10 + version,
      tags: [],
      content: JSON.stringify({
        v: 1, family_id: familyId, version, storage: { mode: 1 }, managing: adult,
        guardians: [{ pubkey: adult, name: 'Alex', colour: 'blue' }], children: [],
        vaults: [{ pubkey: adult, vault_id: vault.vaultId, root_fp: vault.rootFp, root_n: 1, tiers: vault.tiers }],
        ...(devices ? { devices } : {}),
      }),
    }, identity.secretKey);
  const records = [record(1), record(2, { [adult]: [device.pubkey] })];
  const fathom: Fathom = await openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng, device, person: adult, signer });
  await fathom.setFamily({ anchor: adult, familyId, records: [records[0]!] });
  expect(await fathom.selfBind({ label: 'Phone', platform: 'web' })).toEqual({ ok: true });
  await fathom.setFamily({ anchor: adult, familyId, records });

  const save = async (req: SaveRequest): Promise<VerifiedEvent> => {
    clock.advance(5);
    const r = await fathom.save(req);
    if (!r.ok) throw new Error(`save refused: ${r.reason}`);
    return r.event;
  };
  const entry = (item: string, set: Record<string, unknown>, op: 'create' | 'edit' = 'create'): SaveRequest => ({
    vaultOwner: adult,
    tierName: 'private',
    content: { type: 'entry', item, op, set: op === 'create' ? { date: '2026-11-01', mode: 'write', ...set } : set },
  });
  const [a, b, c, d] = [id32(1), id32(2), id32(3), id32(4)];
  const plain = rng.bytes(500);
  const pic = encryptMedia(plain, rng);
  await save({ ...entry(a, { title: 'Pond', text: 'Frogspawn today.', media: [{ media_id: newId(rng), type: 'photo', mime: 'image/png', size: pic.ciphertext.length, sha256: pic.sha256Hex, key: pic.keyHex }] }), blobs: [{ sha256: pic.sha256Hex, bytes: pic.ciphertext }] });
  await save(entry(b, { title: 'Private', text: 'Not for showing.' }));
  await save(entry(c, { title: 'Kite', text: 'First go.' }));
  await save(entry(c, { text: 'It flew.' }, 'edit'));
  clock.advance(60);
  expect((await fathom.requestBatch())?.state).toBe('signed');
  clock.advance(60);
  await save(entry(d, { title: 'Later', text: 'Not batched yet.' }));
  return { fathom, store, adult, identity, device, keyStore, root, vault, pic, plain, a, b, c, d };
}

describe('evidence bundle export (spec 10 §4)', () => {
  it('builds a bundle from saved items that the verify core accepts, and reports what went in', async () => {
    const h = await adultWithEntries();
    const items = [
      { item: h.a, type: 'entry' as const, showText: true, includeMedia: true },
      { item: h.b, type: 'entry' as const, showText: false, includeMedia: false },
      { item: h.c, type: 'entry' as const, showText: true, includeMedia: false },
      { item: h.d, type: 'entry' as const, showText: true, includeMedia: false },
    ];
    expect(unconfirmedChosen(h.fathom.snapshot()!, h.adult, items)).toEqual({ unconfirmed: 1, leftOut: 0 });
    const made = await makeProof(h.fathom, { person: h.adult, name: '  Alex  ', items });
    if (!made.ok) throw new Error(made.reason);
    expect(made.summary).toEqual({ items: 4, disclosed: 3, withheld: 1, media: 1, mediaMissing: 0, unconfirmed: 1, leftOut: 0, skipped: 0, devices: 1, guardians: 0 });

    const text = fromUtf8(made.bytes);
    const report = verifyProof(made.bytes);
    expect(report.problems).toEqual([]);
    expect(report.headline).toEqual({ kind: 'bitcoin', n: 0, m: 4 });
    expect(report.name).toBe('Alex');
    expect(report.devices).toEqual([expect.objectContaining({ device: h.device.pubkey, attributed: true, labelConfirmed: true, label: 'Phone', platform: 'web', gaps: [], forks: [] })]);
    const byId = new Map(report.items.map((i) => [i.item, i]));
    expect(byId.get(h.a)).toMatchObject({ withheld: 'none', confirmed: true });
    expect(byId.get(h.a)!.media).toEqual([{ sha256: h.pic.sha256Hex, opens: true, tie: 'named', type: 'photo', mime: 'image/png', photo: h.plain }]);
    expect(byId.get(h.b)).toMatchObject({ withheld: 'all', confirmed: true, current: null });
    expect(byId.get(h.b)!.versions[0]!.shown).toBeNull();
    expect(byId.get(h.c)!.versions.map((v) => v.shown?.text)).toEqual(['First go.', 'It flew.']);
    expect(byId.get(h.c)!.current).toMatchObject({ title: 'Kite', text: 'It flew.' });
    expect(byId.get(h.d)).toMatchObject({ withheld: 'none', confirmed: false });
    expect(byId.get(h.d)!.versions[0]!.state).toBe('pending');
    expect(text).not.toContain('Not for showing.');
    // A withheld item carries no per-fact key at all (the text above is ciphertext either way, so its absence alone proves little): none of its facts has a `key`.
    const filed = (JSON.parse(text) as { items: { item: string; facts: { key?: string }[] }[] }).items;
    const withheldItem = filed.find((i) => i.item === h.b)!;
    expect(withheldItem.facts.length).toBeGreaterThan(0);
    for (const f of withheldItem.facts) expect(Object.keys(f)).not.toContain('key');
    expect(filed.filter((i) => i.item !== h.b).every((i) => i.facts.every((f) => typeof f.key === 'string'))).toBe(true);

    // spec 10 §4: no tier key, root or device key. Every key the device stored, every tier key it can derive, the device key and the identity key: none is in the file,
    // in hex or base64.
    const secrets: Uint8Array[] = [...h.keyStore.values, h.device.secretKey, h.identity.secretKey];
    for (const [, tierId] of Object.entries(h.vault.tiers)) secrets.push(tierKey(h.root, epochId(1, h.root), tierId));
    expect(secrets.length).toBeGreaterThan(4);
    for (const s of secrets) {
      if (s.length < 16) continue;
      expect(text.includes(toHex(s)), 'a held key in hex').toBe(false);
      expect(text.includes(toBase64(s).replace(/=+$/, '')), 'a held key in base64').toBe(false);
    }
    expect(text.includes(h.root)).toBe(false);
    // The scan's keys are the real ones: the disclosed per-fact key in the file derives from the private tier key above.
    const shown = (JSON.parse(text) as { items: { facts: { event: { content: string }; key?: string }[] }[] }).items[0]!.facts[0]!;
    const privateKey = tierKey(h.root, epochId(1, h.root), h.vault.tiers['private']!);
    expect(toHex(deriveFactKey(privateKey, readFactHeader(shown.event.content).salt))).toBe(shown.key);
    await h.fathom.close();
  });

  it('refuses an export with nothing chosen, nothing held, or no batches', async () => {
    const h = await adultWithEntries();
    expect(await makeProof(h.fathom, { person: h.adult, name: 'Alex', items: [] })).toEqual({ ok: false, reason: 'no-items' });
    expect(await makeProof(h.fathom, { person: h.adult, name: 'Alex', items: [{ item: id32(99), type: 'entry', showText: true, includeMedia: false }] })).toEqual({ ok: false, reason: 'no-items' });
    // spec 10 §4: export refuses a bundle with no batches. The same snapshot with its batch facts left out.
    const snap = h.fathom.snapshot()!;
    const facts = new Map([...snap.ledger.facts].filter(([, f]) => f.content.type !== 'batch'));
    const noBatches = { ...snap, ledger: Object.assign(Object.create(snap.ledger) as Snapshot['ledger'], { facts }) };
    const rows = (await h.store.readAll()).events;
    const r = await collectProof({ snapshot: noBatches, rows, keyFor: () => null, blob: async () => null, recordRaw: null, nowSec: START }, { person: h.adult, name: 'Alex', items: [{ item: h.b, type: 'entry', showText: false, includeMedia: false }] });
    expect(r).toEqual({ ok: false, reason: 'no-batches' });
    await h.fathom.close();
  });

  it('leaves out, and counts, versions from a device with no batch the person signed; with nothing else chosen it refuses', async () => {
    const h = await adultWithEntries();
    const snap = h.fathom.snapshot()!;
    // A device of no one's, with no batch, that holds an edit of item c and the only version of another item (as if received from a device the person never confirmed).
    const stray = newDeviceKey(insecureSeededRng('proof-export-stray')).pubkey;
    const base = [...snap.ledger.facts.values()].find((f) => f.content.item === h.c && f.content.op === 'edit')!;
    const lone = id32(5);
    const edit = { ...base, id: 'e1'.repeat(32), author: stray, batchN: null, l: '999', content: { ...base.content, l: '999', set: { text: 'From a device no one confirmed.' } } };
    const only = { ...base, id: 'e2'.repeat(32), author: stray, batchN: null, content: { ...base.content, item: lone, op: 'create' as const, set: { date: '2026-11-01', mode: 'write', text: 'Alone.' } } };
    const facts = new Map([...snap.ledger.facts, [edit.id, edit], [only.id, only]]);
    const doctored = { ...snap, ledger: Object.assign(Object.create(snap.ledger) as Snapshot['ledger'], { facts }) };
    const chosen = [{ item: h.c, type: 'entry' as const, showText: true, includeMedia: false }, { item: lone, type: 'entry' as const, showText: true, includeMedia: false }];
    expect(unconfirmedChosen(doctored, h.adult, chosen)).toEqual({ unconfirmed: 0, leftOut: 2 });
    const rows = (await h.store.readAll()).events;
    // The device's own tier keys, as the session would look them up, so the bindings' keys go in.
    const keyFor = (tierId: string, epoch: string): Uint8Array | null => (Object.values(h.vault.tiers).includes(tierId) ? tierKey(h.root, epoch, tierId) : null);
    const src = { snapshot: doctored, rows, keyFor, blob: async () => null, recordRaw: null, nowSec: START };
    const r = await collectProof(src, { person: h.adult, name: 'Alex', items: chosen.map((c) => ({ ...c, showText: false })) });
    if (!r.ok) throw new Error(r.reason);
    expect(r.summary).toMatchObject({ items: 1, leftOut: 2, skipped: 1, devices: 1 });
    expect(r.text).not.toContain(edit.id);
    expect(r.text).not.toContain(only.id);
    expect(r.text).not.toContain(stray);
    expect(verifyProof(r.text).problems).toEqual([]);
    // Every chosen version left out this way: refused as having no batches.
    expect(await collectProof(src, { person: h.adult, name: 'Alex', items: [{ item: lone, type: 'entry', showText: false, includeMedia: false }] })).toEqual({ ok: false, reason: 'no-batches' });
    await h.fathom.close();
  });
});
