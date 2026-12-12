import { describe, expect, it } from 'vitest';
import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { wireJson } from '../events/wire';
import { verifySignedEvent } from '../events/event';
import { decryptJson } from '../keys/root-lock';
import type { IdentitySigner } from '../ports';
import { buildGuardianHello, guardianJoinPlaintext, guardianJoinProofMatches, readGuardianHello, type GuardianJoinVault } from './guardian-join';

const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
const clock = { nowSeconds: () => 1_800_000_000 };
const deviceKey = generateSecretKey(), device = { pubkey: getPublicKey(deviceKey), secretKey: deviceKey };
const otherKey = generateSecretKey(), other = getPublicKey(otherKey);
const managingKey = generateSecretKey(), managing = getPublicKey(managingKey);
const inviteeKey = generateSecretKey(), invitee = getPublicKey(inviteeKey);
const familyId = 'a1'.repeat(16), code = 'c0'.repeat(16);
const vault: GuardianJoinVault = { vaultId: 'b2'.repeat(16), tiers: { private: 'd3'.repeat(16), family: 'e4'.repeat(16) }, rootFp: 'f5'.repeat(32) };

/** The invitee's signer makes the proof: NIP-44 from their identity to the managing guardian's identity. */
const proofOf = (plain: string, key = inviteeKey): string => nip44.encrypt(plain, nip44.getConversationKey(key, managing));
/** The managing guardian's signer opens it, with the invitee the record names as the peer. */
const open = (proof: string, peer = invitee): string | null => { try { return nip44.decrypt(proof, nip44.getConversationKey(managingKey, peer)); } catch { return null; } };
const inner = (content: unknown, key = deviceKey, tags: string[][] = [['p', managing]]): string =>
  wireJson(finalizeEvent({ kind: 4467, created_at: 1_800_000_000, tags, content: JSON.stringify(content) }, key));
const hello = (overrides: Record<string, unknown> = {}) => ({ kind: 'guardian', code, vault: { vault_id: vault.vaultId, tiers: { private: vault.tiers.private, family: vault.tiers.family }, root_fp: vault.rootFp },
  proof: proofOf(guardianJoinPlaintext(familyId, code, vault, device.pubkey)), ...overrides });

describe('the guardian hello (06 §5 (b), M4 task 11c)', () => {
  it('round-trips through the gift wrap to the managing guardian, and its proof checks out for exactly that family, code, vault and device', async () => {
    const proof = proofOf(guardianJoinPlaintext(familyId, code, vault, device.pubkey));
    const wrap = buildGuardianHello({ device, recipient: managing, code, vault, proof, rng, clock });
    expect(wrap.kind).toBe(1059);
    expect(wrap.tags).toEqual([['p', managing]]);
    const signer: IdentitySigner = { pubkey: managing, signEvent: async () => { throw new Error('no'); },
      nip44: { encrypt: async () => { throw new Error('no'); }, decrypt: async (peer, text) => nip44.decrypt(text, nip44.getConversationKey(managingKey, peer)) } };
    const seal = verifySignedEvent(await decryptJson(signer, wrap.pubkey, wrap.content))!;
    const innerEvent = verifySignedEvent(await decryptJson(signer, seal.pubkey, seal.content))!;
    const read = readGuardianHello(wireJson(innerEvent), device.pubkey)!;
    expect(read).toMatchObject({ sender: device.pubkey, code, vault, proof });
    expect(guardianJoinProofMatches(open(read.proof)!, familyId, read)).toBe(true);
  });

  it('reads only the exact shape', () => {
    expect(readGuardianHello(inner(hello()), device.pubkey)).not.toBeNull();
    expect(readGuardianHello(inner(hello()), other), 'another sender').toBeNull();
    expect(readGuardianHello(inner(hello(), deviceKey, []), device.pubkey), 'no p tag').toBeNull();
    expect(readGuardianHello(inner(hello(), deviceKey, [['p', managing], ['p', other]]), device.pubkey), 'two p tags').toBeNull();
    expect(readGuardianHello(inner(hello({ extra: 1 })), device.pubkey), 'an unknown field').toBeNull();
    expect(readGuardianHello(inner(hello({ code: 'c0'.repeat(15) })), device.pubkey), 'a short code').toBeNull();
    expect(readGuardianHello(inner(hello({ vault: { vault_id: vault.vaultId, tiers: { private: vault.tiers.private }, root_fp: vault.rootFp } })), device.pubkey), 'a missing tier').toBeNull();
    expect(readGuardianHello(inner(hello({ vault: { vault_id: vault.vaultId, tiers: { private: vault.tiers.private, family: vault.tiers.private }, root_fp: vault.rootFp } })), device.pubkey), 'one id for two tiers').toBeNull();
    expect(readGuardianHello(inner(hello({ vault: { vault_id: vault.vaultId, tiers: { ...vault.tiers, own: 'aa'.repeat(16) }, root_fp: vault.rootFp } })), device.pubkey), 'an extra tier').toBeNull();
    expect(readGuardianHello(inner({ kind: 'devices', member: invitee, add: [device.pubkey] }), device.pubkey), 'a devices hello').toBeNull();
    expect(readGuardianHello('{"kind":4467}', device.pubkey), 'unsigned').toBeNull();
  });

  it('refuses a forged proof, a proof for another family, code, vault or device, and one the invitee did not make', () => {
    const read = readGuardianHello(inner(hello()), device.pubkey)!;
    // Made by someone other than the invitee: the managing guardian's signer cannot open it with the invitee as the peer.
    const forged = proofOf(guardianJoinPlaintext(familyId, code, vault, device.pubkey), otherKey);
    expect(open(forged)).toBeNull();
    const plain = open(read.proof)!;
    expect(guardianJoinProofMatches(plain, 'ff'.repeat(16), read), 'wrong family').toBe(false);
    expect(guardianJoinProofMatches(plain, familyId, { ...read, code: 'c1'.repeat(16) }), 'wrong code').toBe(false);
    expect(guardianJoinProofMatches(plain, familyId, { ...read, vault: { ...vault, vaultId: '99'.repeat(16) } }), 'another vault').toBe(false);
    expect(guardianJoinProofMatches(plain, familyId, { ...read, vault: { ...vault, rootFp: '98'.repeat(32) } }), 'another root').toBe(false);
    expect(guardianJoinProofMatches(plain, familyId, { ...read, vault: { ...vault, tiers: { private: vault.tiers.family, family: vault.tiers.private } } }), 'tiers swapped').toBe(false);
    expect(guardianJoinProofMatches(plain, familyId, { ...read, sender: other }), 'another device replaying it').toBe(false);
    expect(guardianJoinProofMatches('not json', familyId, read)).toBe(false);
    expect(guardianJoinProofMatches(JSON.stringify(['fathom-guardian-join-v0', familyId, code, vault.vaultId, vault.tiers, vault.rootFp, device.pubkey]), familyId, read), 'another domain').toBe(false);
  });
});
