import { describe, expect, it, vi } from 'vitest';
import * as nip44 from 'nostr-tools/nip44';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { memoryKeyStore } from '../core/ports';
import type { FamilyRecord } from '../core';
import { guardianJoinPlaintext, type GuardianHello } from '../core/family/guardian-join';
import { routeIdentityWrap } from './wrap-router';
import { addGuardianBlocked, guardianKeyOf, guardianOfferStands, judgeGuardianHello, readIssuedInvites, runListGuardianVaults, writeIssuedInvites, type GuardianOffers, type IssuedInvite } from './add-guardian';
import { decodeGuardianInvite, encodeGuardianInvite, guardianInviteLink } from './guardian-invite-link';
import { writeSealedJson } from './key-names';
import type { SessionHost } from './runtime-ports';
import type { RewrapGuardianChainResult } from '../core/sync/guardian-chain';

// The managing guardian's side of the two-step join (spec 01 §6, 06 §5 (b); M4 task 11c): which invite replies become an offer, and which are settled unread.
const managingKey = generateSecretKey(), managing = getPublicKey(managingKey);
const inviteeKey = generateSecretKey(), invitee = getPublicKey(inviteeKey);
const otherKey = generateSecretKey();
const device = getPublicKey(generateSecretKey());
const familyId = 'a1'.repeat(16), code = 'c0'.repeat(16), NOW = 1_800_000_000;
const vault = { vaultId: 'b2'.repeat(16), tiers: { private: 'd3'.repeat(16), family: 'e4'.repeat(16) }, rootFp: 'f5'.repeat(32) };
const member = (pubkey: string, name: string) => ({ pubkey, name, colour: 'blue' });

function recordOf(over: Partial<FamilyRecord> = {}): FamilyRecord {
  return { eventId: 'ee'.repeat(32), author: managing, version: 3, familyId, storage: { mode: 2, relays: ['wss://relay.example'], media: [] }, managing, handoverTo: null,
    legacyKeys: [], guardians: [member(managing, 'Rowan'), member(invitee, 'Sam')], children: [],
    vaults: [{ pubkey: managing, vaultId: '11'.repeat(16), rootFp: '22'.repeat(32), rootN: 1, tiers: { private: '33'.repeat(16), family: '44'.repeat(16) } }], devices: {}, ...over } as unknown as FamilyRecord;
}
const proofOf = (plain: string, key = inviteeKey) => nip44.encrypt(plain, nip44.getConversationKey(key, managing));
const helloOf = (over: Partial<GuardianHello> = {}): GuardianHello => ({ id: '99'.repeat(32), sender: device, code, vault, proof: proofOf(guardianJoinPlaintext(familyId, code, vault, device)), ...over });

async function setup(record = recordOf(), invites: IssuedInvite[] = [{ guardian: invitee, code, issuedAt: NOW - 3_600, spent: false }],
  decrypt: (peer: string, text: string) => Promise<string> = async (peer, text) => nip44.decrypt(text, nip44.getConversationKey(managingKey, peer))) {
  const keyStore = memoryKeyStore();
  await writeSealedJson(keyStore, 'guardianinvites', { v: 1, invites });
  const signerDecrypt = vi.fn(decrypt);
  const rewrap = vi.fn(async (_options: { expectedRecord: string; guardian: string }): Promise<RewrapGuardianChainResult> => ({ kind: 'cleared', count: 2 }));
  const host = { profile: { id: 'p', person: managing, device: 'aa'.repeat(32), role: 'guardian' }, keyStore,
    fathom: () => ({ writable: true, snapshot: () => ({ records: [record], ledger: { record } }), rewrapGuardianChain: rewrap }),
    signer: { pubkey: managing, signEvent: vi.fn(), nip44: { encrypt: vi.fn(), decrypt: signerDecrypt } } } as unknown as SessionHost;
  const offers: GuardianOffers = new Map(), offered = vi.fn();
  const clock = { nowSeconds: () => NOW };
  const timers = { schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } };
  return { host, offers, offered, signerDecrypt, rewrap, judge: (hello = helloOf(), over: { offers?: GuardianOffers; timers?: typeof timers } = {}) => judgeGuardianHello(host, clock, over.timers ?? timers, new AbortController().signal, hello, over.offers ?? offers, offered) };
}

describe('judging an invite reply on the managing guardian\'s device', () => {
  it('offers the vault of a reply whose proof the invitee made for this family, code, vault and device, asking the signer with the invitee as the peer', async () => {
    const h = await setup();
    expect(await h.judge()).toBe('waiting');
    expect(h.signerDecrypt).toHaveBeenCalledWith(invitee, expect.any(String));
    expect(h.offers.get(invitee)).toMatchObject({ guardian: invitee, name: 'Sam', code, vault, declined: false });
    expect(h.offered).toHaveBeenCalledTimes(1);
    // The same reply again waits on the person without asking the signer again.
    expect(await h.judge()).toBe('waiting');
    expect(h.signerDecrypt).toHaveBeenCalledTimes(1);
  });
  it('settles a proof for another family, code, vault or device without an offer; a proof the signer cannot open is tried again later (this reply only), never offered', async () => {
    // The signer throws for a ciphertext it cannot open; nothing tells that apart from a refusal or a transport failure (14 §3), so the inbox backs off.
    const forged = await setup();
    expect(await forged.judge(helloOf({ proof: proofOf(guardianJoinPlaintext(familyId, code, vault, device), otherKey) }))).toBe('waiting');
    for (const plain of [guardianJoinPlaintext('ff'.repeat(16), code, vault, device), guardianJoinPlaintext(familyId, 'c1'.repeat(16), vault, device),
      guardianJoinPlaintext(familyId, code, { ...vault, vaultId: '98'.repeat(16) }, device), guardianJoinPlaintext(familyId, code, vault, getPublicKey(otherKey))]) {
      const h = await setup();
      expect(await h.judge(helloOf({ proof: proofOf(plain) }))).toBe('done');
      expect(h.offers.size).toBe(0);
    }
    expect(forged.offers.size).toBe(0);
  });
  it('settles a reply with an unknown, spent or expired code, and one replayed after the vault was added, without asking the signer', async () => {
    for (const h of [
      await setup(recordOf(), []),
      await setup(recordOf(), [{ guardian: invitee, code, issuedAt: NOW - 3_600, spent: true }]),
      await setup(recordOf(), [{ guardian: invitee, code, issuedAt: NOW - 8 * 86_400, spent: false }]),
      await setup(recordOf({ vaults: [...recordOf().vaults, { pubkey: invitee, ...vault, rootN: 1 }] })),
    ]) {
      expect(await h.judge()).toBe('done');
      expect(h.signerDecrypt).not.toHaveBeenCalled();
    }
    const wrongCode = await setup();
    expect(await wrongCode.judge(helloOf({ code: 'c1'.repeat(16) }))).toBe('done');
  });
  it('waits for the record that names the guardian, settles on a device that does not manage, and refuses ids another vault uses', async () => {
    expect(await (await setup(recordOf({ guardians: [member(managing, 'Rowan')] }))).judge()).toBe('waiting');
    expect(await (await setup(recordOf({ managing: invitee }))).judge()).toBe('done');
    expect(await (await setup()).judge(helloOf({ vault: { ...vault, vaultId: '11'.repeat(16) } }))).toBe('done');
  });
  it('retries the reply, never settling it unread, when the signer refuses it or fails in any way, and offers nothing', async () => {
    for (const error of [Object.assign(new Error('no'), { name: 'SignerRejected' }), Object.assign(new Error('gone'), { name: 'SignerUnavailable' }), new Error('socket closed'), 'odd']) {
      const h = await setup(recordOf(), undefined, async () => { throw error; });
      expect(await h.judge()).toBe('waiting');
      expect(h.offers.size).toBe(0);
    }
    // An answer that is not a string is not the tuple: settled.
    expect(await (await setup(recordOf(), undefined, async () => 42 as unknown as string)).judge()).toBe('done');
  });
  it('ends the pass only when the signer does not answer within the wait', async () => {
    const h = await setup(recordOf(), undefined, () => new Promise<string>(() => {}));
    expect(await h.judge(helloOf(), { timers: { schedule: (_ms, fn) => { queueMicrotask(fn); return () => {}; } } })).toBe('signer');
    expect(h.offers.size).toBe(0);
  });
  it('a reply with the right code and a proof that does not open backs off alone: the pass goes on to the next wrap in it', async () => {
    const garbage = await setup(recordOf(), undefined, async (peer, text) => { if (text === 'garbage') throw new Error('invalid MAC'); return nip44.decrypt(text, nip44.getConversationKey(managingKey, peer)); });
    // The inbox's setup hook (runtime.ts) maps the outcome as here; the router turns `waiting` into a counted retry and `signer` into the end of the pass.
    const hello = (value: GuardianHello) => async () => {
      const outcome = await garbage.judge(value);
      return outcome === 'done' ? 'done' as const : outcome === 'signer' ? 'signer' as const : { on: { on: 'record' as const } };
    };
    const token = Object.freeze({});
    const core = { snapshot: () => ({ ledger: { record: { eventId: 'ee'.repeat(32) } } }), acceptIdentityWrap: vi.fn(async () => ({ kind: 'setup', inner: '{}', from: device })) } as never;
    const route = (value: GuardianHello) => routeIdentityWrap(core, token as never, new AbortController().signal, { setup: hello(value) });
    expect(await route(helloOf({ id: '98'.repeat(32), proof: 'garbage' }))).toEqual({ kind: 'retry', as: 'setup', on: { on: 'record' } });
    expect(garbage.offers.size).toBe(0);
    // The real reply, in the same pass, is acted on.
    expect(await route(helloOf())).toEqual({ kind: 'retry', as: 'setup', on: { on: 'record' } });
    expect(garbage.offers.get(invitee)).toMatchObject({ id: '99'.repeat(32), code, vault });
    expect(garbage.offered).toHaveBeenCalledTimes(1);
  });
  it('wraps the chain to the invitee again when the reply that added their vault arrives again in a fresh wrap (their retry), without asking the signer', async () => {
    const listed = recordOf({ vaults: [...recordOf().vaults, { pubkey: invitee, ...vault, rootN: 1 }] });
    const spent: IssuedInvite = { guardian: invitee, code, issuedAt: NOW - 3_600, spent: true, hello: helloOf().id };
    const retry = await setup(listed, [spent]);
    expect(await retry.judge()).toBe('done');
    expect(retry.rewrap).toHaveBeenCalledWith({ expectedRecord: listed.eventId, guardian: invitee });
    expect(retry.signerDecrypt).not.toHaveBeenCalled();
    // Another reply for the spent code, a reply naming another vault, or a guardian whose device the record already lists: settled, nothing wrapped again.
    for (const h of [
      await setup(listed, [{ ...spent, hello: '98'.repeat(32) }]),
      await setup(recordOf({ vaults: [...recordOf().vaults, { pubkey: invitee, ...vault, vaultId: '97'.repeat(16), rootN: 1 }] }), [spent]),
      await setup(recordOf({ vaults: listed.vaults, devices: { [invitee]: [device] } }), [spent]),
    ]) {
      expect(await h.judge()).toBe('done');
      expect(h.rewrap).not.toHaveBeenCalled();
      expect(h.signerDecrypt).not.toHaveBeenCalled();
    }
    // A record that moved on under it: tried again.
    const stale = await setup(listed, [spent]);
    stale.rewrap.mockResolvedValueOnce({ kind: 'refused', reason: 'stale-record' });
    expect(await stale.judge()).toBe('waiting');
  });
  it('a stop after the version adding the vault was saved but before the invite was marked spent: the reply that added it spends the invite then, and the retry works (R4-04)', async () => {
    const listed = recordOf({ vaults: [...recordOf().vaults, { pubkey: invitee, ...vault, rootN: 1 }] });
    const slot = { v: 1, id: helloOf().id, record: { createdAt: NOW, content: '{}', version: 4, wire: '{}' } };
    // Another reply for the code naming the same vault (anyone with the link can copy it from the record) spends nothing: only the reply the person confirmed does.
    const forged = await setup(listed);
    await writeSealedJson(forged.host.keyStore, `guardianvault:${invitee}`, slot);
    expect(await forged.judge(helloOf({ id: '98'.repeat(32) }))).toBe('done');
    expect((await readIssuedInvites(forged.host))[0]).toMatchObject({ spent: false });
    expect(forged.rewrap).not.toHaveBeenCalled();
    const h = await setup(listed);
    await writeSealedJson(h.host.keyStore, `guardianvault:${invitee}`, slot);
    expect(await h.judge()).toBe('done');
    expect(await readIssuedInvites(h.host)).toEqual([{ guardian: invitee, code, issuedAt: NOW - 3_600, spent: true, hello: helloOf().id }]);
    expect(await h.host.keyStore.get(`guardianvault:${invitee}`)).toBeNull();
    expect(h.rewrap).toHaveBeenCalledWith({ expectedRecord: listed.eventId, guardian: invitee });
    expect(h.signerDecrypt).not.toHaveBeenCalled();
  });
  it('keeps a spent invite past 7 days (for the retry); drops an open one', async () => {
    const h = await setup(recordOf(), []);
    await writeIssuedInvites(h.host, { nowSeconds: () => NOW }, [{ guardian: invitee, code, issuedAt: NOW - 9 * 86_400, spent: true, hello: '99'.repeat(32) },
      { guardian: managing, code: 'c1'.repeat(16), issuedAt: NOW - 9 * 86_400, spent: false }]);
    expect(await readIssuedInvites(h.host)).toEqual([{ guardian: invitee, code, issuedAt: NOW - 9 * 86_400, spent: true, hello: '99'.repeat(32) }]);
  });
});

describe('adding a guardian', () => {
  it('needs the managing guardian and sync', () => {
    expect(addGuardianBlocked(recordOf(), managing)).toBeNull();
    expect(addGuardianBlocked(recordOf(), invitee)).toBe('not-managing-guardian');
    expect(addGuardianBlocked(recordOf({ storage: { mode: 1 } } as Partial<FamilyRecord>), managing)).toBe('needs-sync');
    // A family with children: refused no more (M4 task 11c part 3; each child's root must be held, checked when the add begins).
    expect(addGuardianBlocked(recordOf({ children: [{ pubkey: 'cc'.repeat(32), name: 'Kit', colour: 'red', birth: '2018-01', links: [] }] } as Partial<FamilyRecord>), managing)).toBeNull();
    // The invite pins version 1, and a joining device keeps at most 1,024 versions.
    const chainOf = (n: number, from = 1) => Array.from({ length: n }, (_, i) => recordOf({ version: from + i }));
    expect(addGuardianBlocked(recordOf(), managing, chainOf(3))).toBeNull();
    expect(addGuardianBlocked(recordOf(), managing, chainOf(3, 2))).toBe('no-first-version');
    expect(addGuardianBlocked(recordOf(), managing, chainOf(1025))).toBe('chain-too-long');
  });
  it('reads a Signet ID as an npub or hex', () => {
    expect(guardianKeyOf(invitee)).toBe(invitee);
    expect(guardianKeyOf('nope')).toBeNull();
  });
  it('keeps an offer only while the guardian has no vault and the ids are free', () => {
    expect(guardianOfferStands(recordOf(), { guardian: invitee, vault })).toBe(true);
    expect(guardianOfferStands(recordOf({ guardians: [member(managing, 'Rowan')] }), { guardian: invitee, vault })).toBe(false);
    expect(guardianOfferStands(recordOf(), { guardian: invitee, vault: { ...vault, tiers: { ...vault.tiers, family: '44'.repeat(16) } } })).toBe(false);
  });
  it('reads only well-formed issued invites', async () => {
    const keyStore = memoryKeyStore();
    await writeSealedJson(keyStore, 'guardianinvites', { v: 1, invites: [{ guardian: invitee, code, issuedAt: NOW, spent: false }, { guardian: 'x', code, issuedAt: NOW, spent: false }] });
    expect(await readIssuedInvites({ keyStore } as unknown as Pick<SessionHost, 'keyStore'>)).toEqual([{ guardian: invitee, code, issuedAt: NOW, spent: false }]);
  });
});

describe('confirming a guardian\'s vault', () => {
  async function listing(issuedAt: number, now: () => number, confirm = vi.fn(async () => true)) {
    const h = await setup(recordOf(), [{ guardian: invitee, code, issuedAt, spent: false }]);
    h.offers.set(invitee, { id: '99'.repeat(32), guardian: invitee, name: 'Sam', code, vault, declined: false });
    const run = () => runListGuardianVaults(h.host, { clock: { nowSeconds: now }, confirm, onError: vi.fn() } as never, new AbortController().signal, h.offers);
    return { ...h, confirm, run };
  }
  it('does not ask about, or sign for, an invite past its 7 days, even when it expired while the person was being asked', async () => {
    const expired = await listing(NOW - 7 * 86_400 - 1, () => NOW);
    expect(await expired.run()).toEqual({ status: 'done' });
    expect(expired.confirm).not.toHaveBeenCalled();
    expect(expired.offers.size).toBe(0);
    let now = NOW;
    const during = await listing(NOW - 7 * 86_400 + 10, () => now, vi.fn(async () => { now = NOW + 60; return true; }));
    expect(await during.run()).toEqual({ status: 'done' });
    expect(during.confirm).toHaveBeenCalledTimes(1);
    expect(during.offers.size).toBe(0);
  });
  it('does not sign a template kept unsigned (the signer refused or the app stopped) once the invite has run out its 7 days, and drops it', async () => {
    const old = await listing(NOW - 7 * 86_400 + 10, () => NOW + 60);
    await writeSealedJson(old.host.keyStore, `guardianvault:${invitee}`, { v: 1, id: '99'.repeat(32), record: { createdAt: NOW, content: '{}', version: 4, wire: null } });
    expect(await old.run()).toEqual({ status: 'done' });
    expect(old.confirm).not.toHaveBeenCalled();
    expect(old.host.signer.signEvent).not.toHaveBeenCalled();
    expect(old.offers.size).toBe(0);
    expect(await old.host.keyStore.get(`guardianvault:${invitee}`)).toBeNull();
  });
});

describe('a declined reply', () => {
  it('is not asked about again after a restart (the offers are gone), and not offered again: a new invite is a new offer', async () => {
    const h = await setup();
    expect(await h.judge()).toBe('waiting');
    const confirm = vi.fn(async () => false);
    const run = (offers: GuardianOffers) => runListGuardianVaults(h.host, { clock: { nowSeconds: () => NOW }, confirm, onError: vi.fn() } as never, new AbortController().signal, offers);
    expect(await run(h.offers)).toEqual({ status: 'done' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(h.signerDecrypt).toHaveBeenCalledTimes(1);
    // A restart: new offers, the same reply sent again in a fresh wrap. Settled unread; the signer is not asked.
    const restarted: GuardianOffers = new Map();
    expect(await h.judge(helloOf(), { offers: restarted })).toBe('done');
    expect(restarted.size).toBe(0);
    expect(h.signerDecrypt).toHaveBeenCalledTimes(1);
    // The guardian is invited again (a new code, a new reply): a new offer.
    const code2 = 'c2'.repeat(16), again = helloOf({ id: '97'.repeat(32), code: code2, proof: proofOf(guardianJoinPlaintext(familyId, code2, vault, device)) });
    await writeIssuedInvites(h.host, { nowSeconds: () => NOW }, [{ guardian: invitee, code: code2, issuedAt: NOW - 60, spent: false }]);
    expect(await h.judge(again, { offers: restarted })).toBe('waiting');
    expect(restarted.get(invitee)?.id).toBe(again.id);
  });
});

describe('the invitation link', () => {
  it('round-trips through the link and refuses anything else', () => {
    const invite = { relays: ['wss://relay.example', 'wss://other.example'], familyId, managing, code, anchor: managing, first: 'ab'.repeat(32) };
    const link = guardianInviteLink('https://fathom.example/', invite);
    expect(link.startsWith('https://fathom.example/setup/invited#fathom-guardian-invite:')).toBe(true);
    expect(decodeGuardianInvite(link)).toEqual(invite);
    expect(decodeGuardianInvite(encodeGuardianInvite(invite))).toEqual(invite);
    expect(decodeGuardianInvite('fathom-device-setup:abc')).toBeNull();
    expect(decodeGuardianInvite(encodeGuardianInvite({ ...invite, code: 'short' }))).toBeNull();
    expect(decodeGuardianInvite(encodeGuardianInvite({ ...invite, relays: ['https://not-a-relay'] }))).toBeNull();
    expect(decodeGuardianInvite(encodeGuardianInvite({ ...invite, first: 'short' }))).toBeNull();
    expect(decodeGuardianInvite(encodeGuardianInvite({ ...invite, anchor: 'short' }))).toBeNull();
  });
});
