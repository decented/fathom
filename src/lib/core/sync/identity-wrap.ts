import { HEX32, HEX64, fromHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import type { IdentitySigner } from '../ports';
import { decryptJson, KIND_GIFT_WRAP, KIND_HELLO, KIND_KEY_DELIVERY, KIND_SEAL, MAX_LAYER_CHARS, SignerDidNotAnswer } from '../keys/root-lock';
import { RECORD_OUTER_MAX_BYTES, RECORD_SOURCE_MAX_BYTES, wireBytes } from './record-wrap';

/** Spec 06 §5 kind 4464: the family record. */
const KIND_FAMILY_RECORD = 4464;
import { isConcernNote, type ConcernNote } from './concern';

/**
 * A gift wrap addressed to this person's identity, opened through the person's signer (spec 05 §6, 06 §5):
 *  - `record`: a family record envelope (06 §5 4464: the managing guardian's device to every guardian identity), the signed record inside the device's seal;
 *  - `root-lock`: an identity root lock (04 §3, 06 §6), with the root it carries and the sending device;
 *  - `root-hello`: a "root" hello (06 §5 (c)) asking the managing guardian to list a re-rooted vault's new fingerprint;
 *  - `hello`: any other hello (06 §5 (b), (d): device setup, M4 task 6), not opened further here;
 *  - `other`: an inner kind Fathom does not handle from an identity wrap yet (reserved for future kinds);
 *  - `bad`: settled for good (not addressed to this identity, malformed, a layer the signer could not decrypt);
 *  - `signerError`: the signer refused or did not answer; nothing was tried (05 §9: never counted as tried).
 */
export type OpenedIdentityWrap =
  | { ok: true; kind: 'record'; outer: VerifiedEvent; record: VerifiedEvent; sender: string }
  | { ok: true; kind: 'root-lock'; vaultId: string; root: string; from: string }
  | { ok: true; kind: 'root-hello'; vaultId: string; rootFp: string; n: number; from: string }
  | { ok: true; kind: 'concern'; value: ConcernNote; from: string }
  | { ok: true; kind: 'hello' | 'other'; inner: VerifiedEvent; from: string }
  | { ok: false; bad: true }
  | { ok: false; signerError: true };

const BAD: OpenedIdentityWrap = Object.freeze({ ok: false, bad: true });
const exactlyTo = (tags: readonly (readonly string[])[], me: string): boolean => tags.length === 1 && tags[0]!.length === 2 && tags[0]![0] === 'p' && tags[0]![1] === me;

/**
 * Open one wrap through the identity signer: two `nip44.decrypt` calls (wrap, seal), and a third for a root lock's payload. Each layer is size-checked before the
 * signer is asked (a record envelope up to the 1 MiB publish limit, a root lock or hello's inner layers up to 8,192 characters). Total: never throws.
 * It only opens; whether a root may be used, a record accepted or a hello acted on is the caller's judgement.
 */
export async function openIdentityWrap(args: { wrap: VerifiedEvent; signer: IdentitySigner }): Promise<OpenedIdentityWrap> {
  try {
    const { wrap, signer } = args, me = signer.pubkey;
    if (wrap.kind !== KIND_GIFT_WRAP || !exactlyTo(wrap.tags, me) || wrap.content.length > RECORD_OUTER_MAX_BYTES || wireBytes(wrap.content) > RECORD_OUTER_MAX_BYTES) return BAD;
    const seal = verifySignedEvent(await decryptJson(signer, wrap.pubkey, wrap.content));
    if (!seal || seal.kind !== KIND_SEAL || seal.content.length > RECORD_OUTER_MAX_BYTES) return BAD;
    const inner = verifySignedEvent(await decryptJson(signer, seal.pubkey, seal.content));
    if (!inner) return BAD;
    if (inner.kind === KIND_FAMILY_RECORD) {
      // 06 §5: the identity-signed record inside the sending device's seal (no tags on the seal), the same envelope a device opens with its key.
      if (seal.tags.length !== 0 || wireBytes(wireJson(inner)) > RECORD_SOURCE_MAX_BYTES) return BAD;
      return { ok: true, kind: 'record', outer: wrap, record: inner, sender: seal.pubkey };
    }
    // Every other inner event is signed by the sending device, which also signed the seal (NIP-59), and addressed to this identity.
    if (inner.pubkey !== seal.pubkey || inner.content.length > MAX_LAYER_CHARS) return BAD;
    if (inner.kind === 4466) {
      if (seal.tags.length !== 0 || !exactlyTo(inner.tags, me)) return BAD;
      const value: unknown = JSON.parse(inner.content);
      return isConcernNote(value) ? { ok: true, kind: 'concern', value, from: inner.pubkey } : BAD;
    }
    if (inner.kind === KIND_KEY_DELIVERY) {
      if (!exactlyTo(inner.tags, me)) return BAD;
      const payload = await decryptJson(signer, inner.pubkey, inner.content);
      // 06 §6: only a root delivery is ever addressed to an identity (epoch keys go to device keys).
      if (!isPlainObject(payload) || payload.v !== 1 || payload.type !== 'root' || typeof payload.vault !== 'string' || !HEX32.test(payload.vault)
        || typeof payload.root !== 'string' || !HEX64.test(payload.root)) return BAD;
      fromHex(payload.root, 32);
      return { ok: true, kind: 'root-lock', vaultId: payload.vault, root: payload.root, from: inner.pubkey };
    }
    if (inner.kind === KIND_HELLO) {
      if (!exactlyTo(inner.tags, me)) return BAD;
      const payload: unknown = JSON.parse(inner.content);
      if (!isPlainObject(payload)) return BAD;
      if (payload.kind !== 'root') return { ok: true, kind: 'hello', inner, from: inner.pubkey };
      const { vault_id: vaultId, root_fp: rootFp, n } = payload;
      if (Object.keys(payload).length !== 4 || typeof vaultId !== 'string' || !HEX32.test(vaultId) || typeof rootFp !== 'string' || !HEX64.test(rootFp)
        || !Number.isSafeInteger(n) || (n as number) < 2) return BAD;
      return { ok: true, kind: 'root-hello', vaultId, rootFp, n: n as number, from: inner.pubkey };
    }
    return { ok: true, kind: 'other', inner, from: inner.pubkey };
  } catch (error) {
    return error instanceof SignerDidNotAnswer ? { ok: false, signerError: true } : BAD;
  }
}
