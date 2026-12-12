import { finalizeEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { HEX32, HEX64 } from '../bytes';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { KIND_HELLO, wrapSignedEvent } from '../keys/root-lock';
import type { Clock, Rng } from '../ports';

// The second guardian's join, step 1 (spec 01 §6, 06 §5 (b); M4 task 11c, the two-step join approved by the owner on 31 October 2026).
//
// The invited guardian's first device cannot seal a `device` fact in a vault the family record does not list yet, so the invite reply carries only the new vault
// (`vault_id`, `tiers`, `root_fp`) and a **proof**: NIP-44 from the invitee's identity to the managing guardian's identity over the join tuple. Only the invitee's
// signer (or the managing guardian's own) can make a ciphertext that the managing guardian's signer opens with the invitee as the peer, and the tuple names the
// family, the invite's one-time code, the vault and the replying device, so a proof is good for that one vault from that one device and nothing else.

/** The proof's domain (decided here). */
export const GUARDIAN_JOIN_DOMAIN = 'fathom-guardian-join-v1';
/** The tier names a new adult vault is made with (01 §4: `private` and `family`; audience tiers come later, 09 §3). */
const JOIN_TIERS = ['family', 'private'] as const;

export interface GuardianJoinVault { vaultId: string; tiers: { private: string; family: string }; rootFp: string }
/** A read (b) hello: its inner event's id and signing device, and what it claims. Nothing in it is trusted until the proof checks out (`guardianJoinProofMatches`). */
export interface GuardianHello { id: string; sender: string; code: string; vault: GuardianJoinVault; proof: string }

/** The proof plaintext, canonical: `["fathom-guardian-join-v1", family_id, code, vault_id, tiers, root_fp, device]` with `tiers` as `{ family, private }` in that order. */
export function guardianJoinPlaintext(familyId: string, code: string, vault: GuardianJoinVault, device: string): string {
  return JSON.stringify([GUARDIAN_JOIN_DOMAIN, familyId, code, vault.vaultId, { family: vault.tiers.family, private: vault.tiers.private }, vault.rootFp, device]);
}

/** Whether `plain` (the proof as the managing guardian's signer opened it) is exactly the tuple this hello claims, for this family and this sending device. */
export function guardianJoinProofMatches(plain: string, familyId: string, hello: Pick<GuardianHello, 'code' | 'vault' | 'sender'>): boolean {
  let value: unknown;
  try { value = JSON.parse(plain); } catch { return false; }
  // Compared as values, then as the canonical text, so neither whitespace nor key order can make two different tuples look alike.
  if (!Array.isArray(value) || value.length !== 7) return false;
  return JSON.stringify(value) === guardianJoinPlaintext(familyId, hello.code, hello.vault, hello.sender);
}

const tiersOf = (raw: unknown): { private: string; family: string } | null => {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw).sort();
  if (keys.length !== JOIN_TIERS.length || keys.some((key, index) => key !== JOIN_TIERS[index])) return null;
  const { private: own, family } = raw as Record<string, unknown>;
  if (typeof own !== 'string' || typeof family !== 'string' || !HEX32.test(own) || !HEX32.test(family) || own === family) return null;
  return { private: own, family };
};

/**
 * The (b) hello's signed inner event, as the identity inbox hands it over: kind 4467, exactly one `p` tag, signed by `from`, content exactly
 * `{ kind: "guardian", code, vault: { vault_id, tiers: { private, family }, root_fp }, proof }` with a 32-hex code. Null for anything else.
 */
export function readGuardianHello(inner: string, from: string): GuardianHello | null {
  let event: VerifiedEvent | null;
  try { event = verifySignedEvent(parseWire(inner)); } catch { return null; }
  if (!event || event.kind !== KIND_HELLO || event.pubkey !== from || event.tags.length !== 1 || event.tags[0]!.length !== 2 || event.tags[0]![0] !== 'p') return null;
  let value: unknown;
  try { value = JSON.parse(event.content); } catch { return null; }
  if (!isPlainObject(value) || value['kind'] !== 'guardian' || Object.keys(value).length !== 4) return null;
  const { code, vault, proof } = value as Record<string, unknown>;
  if (typeof code !== 'string' || !HEX32.test(code) || typeof proof !== 'string' || proof.length === 0 || proof.length > 4096 || !isPlainObject(vault)) return null;
  if (Object.keys(vault).length !== 3) return null;
  const { vault_id: vaultId, tiers: rawTiers, root_fp: rootFp } = vault as Record<string, unknown>;
  const tiers = tiersOf(rawTiers);
  if (typeof vaultId !== 'string' || !HEX32.test(vaultId) || typeof rootFp !== 'string' || !HEX64.test(rootFp) || !tiers) return null;
  return { id: event.id, sender: event.pubkey, code, vault: { vaultId, tiers, rootFp }, proof };
}

/**
 * Build the (b) hello: a kind-1059 gift wrap to the managing guardian's identity around a seal around a kind-4467 inner event signed by the invitee's new device,
 * tags `[["p", recipient]]`, content `{ kind: "guardian", code, vault: { vault_id, tiers, root_fp }, proof }`. `proof` is made by the invitee's signer beforehand.
 * `inner` is kept so the same reply can be sent again in a fresh wrap (`rewrapGuardianHello`).
 */
export function buildGuardianHello(args: { device: DeviceKey; recipient: string; code: string; vault: GuardianJoinVault; proof: string; rng: Rng; clock: Clock }): VerifiedEvent {
  return buildGuardianHelloParts(args).wrap;
}
/** `buildGuardianHello`, with the inner event as well. */
export function buildGuardianHelloParts(args: { device: DeviceKey; recipient: string; code: string; vault: GuardianJoinVault; proof: string; rng: Rng; clock: Clock }): { wrap: VerifiedEvent; inner: VerifiedEvent } {
  const { device, recipient, code, vault, proof, rng, clock } = args;
  if (!HEX64.test(recipient) || !HEX32.test(code) || !HEX32.test(vault.vaultId) || !HEX64.test(vault.rootFp) || !tiersOf(vault.tiers) || typeof proof !== 'string' || !proof) {
    throw new Error('guardian hello: malformed fields');
  }
  const content = { kind: 'guardian', code, vault: { vault_id: vault.vaultId, tiers: { private: vault.tiers.private, family: vault.tiers.family }, root_fp: vault.rootFp }, proof };
  const inner = verifySignedEvent(finalizeEvent({ kind: KIND_HELLO, created_at: clock.nowSeconds(), tags: [['p', recipient]], content: JSON.stringify(content) }, device.secretKey));
  if (!inner) throw new Error('guardian hello: unsigned');
  return { wrap: rewrapGuardianHello({ device, recipient, inner, rng, clock }), inner };
}

/**
 * The same (b) reply in a fresh gift wrap (spec 01 §6: the invitee retries; the managing guardian then wraps the record to them again). The inner event, and so its
 * id, is unchanged: only the invitee's device (which signed it) and the managing guardian (who opened it) hold it.
 */
export function rewrapGuardianHello(args: { device: DeviceKey; recipient: string; inner: VerifiedEvent; rng: Rng; clock: Clock }): VerifiedEvent {
  const { device, recipient, inner, rng, clock } = args;
  if (inner.kind !== KIND_HELLO || inner.pubkey !== device.pubkey || !readGuardianHello(wireJson(inner), device.pubkey) || inner.tags[0]![1] !== recipient) {
    throw new Error('guardian hello: not this device\'s reply to that recipient');
  }
  return wrapSignedEvent(device, recipient, inner, nip44.getConversationKey(device.secretKey, recipient), rng, clock, 'guardian hello');
}
