import { finalizeEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { fromHex, HEX32, HEX64 } from '../bytes';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import { type DeviceKey, newDeviceKey } from '../events/fact-event';
import { isPlainObject } from '../facts/content';
import type { FamilyRecord } from '../family/record';
import type { Clock, IdentitySigner, Rng } from '../ports';
import { rootFingerprint } from './vault';

// spec 06 §5-6: gift wrap (1059) around a seal (13) around a signed key delivery (4462).
export const KIND_KEY_DELIVERY = 4462;
export const KIND_SEAL = 13;
export const KIND_GIFT_WRAP = 1059;

// A genuine root lock is about 2 KB per layer; refuse oversize layers before handing them to the signer (decrypting is a prompt or a remote call).
export const MAX_LAYER_CHARS = 8192;

// NIP-59: seal and wrap timestamps are randomised up to two days into the past, so they say nothing about when the lock was made.
const JITTER_SECONDS = 2 * 24 * 60 * 60;

function jittered(clock: Clock, rng: Rng): number {
  const b = rng.bytes(4);
  const n = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
  return Math.max(0, clock.nowSeconds() - (n % JITTER_SECONDS));
}

/**
 * Build a root lock: a kind-1059 gift wrap holding the vault root for `recipient`'s identity (spec 04 §4, 06 §5-6).
 * Layers, as NIP-59 but with a signed inner event (spec 06 §5 "inner events are signed, not bare rumors"):
 *  - inner: kind 4462 signed by `device`, tags `[["p", recipient]]`, content = NIP-44(device -> recipient) of the payload;
 *  - seal: kind 13 signed by `device`, content = NIP-44(device -> recipient) of the inner event's JSON;
 *  - wrap: kind 1059 signed by a fresh ephemeral key, tags `[["p", recipient]]`, content = NIP-44(ephemeral -> recipient) of the seal's JSON.
 */
export function buildRootLock(args: { device: DeviceKey; recipient: string; vaultId: string; root: string; rng: Rng; clock: Clock }): VerifiedEvent {
  const { device, recipient, vaultId, root, rng, clock } = args;
  if (!HEX64.test(recipient)) throw new Error('root lock: recipient must be 64 lowercase hex');
  if (!HEX32.test(vaultId)) throw new Error('root lock: vault id must be 32 lowercase hex');
  rootFingerprint(root); // throws unless root is 64 lowercase hex
  const toRecipient = nip44.getConversationKey(device.secretKey, recipient);
  try {
    // spec 06 §6: payload { v: 1, vault, type: "root", root }.
    const payload = JSON.stringify({ v: 1, vault: vaultId, type: 'root', root });
    const inner = finalizeEvent(
      { kind: KIND_KEY_DELIVERY, created_at: clock.nowSeconds(), tags: [['p', recipient]], content: nip44.encrypt(payload, toRecipient, rng.bytes(32)) },
      device.secretKey,
    );
    return wrapSigned(device, recipient, inner, toRecipient, rng, clock, 'root lock');
  } finally {
    // spec 15 §3-§4: the device-identity conversation key is zeroed once used (review G1-04).
    toRecipient.fill(0);
  }
}
/** `wrapSigned` with the device-identity conversation key it derives, zeroed once used (spec 15 §3-§4; review G1-04). */
function wrapToIdentity(device: DeviceKey, recipient: string, inner: object, rng: Rng, clock: Clock, what: string): VerifiedEvent {
  const toRecipient = nip44.getConversationKey(device.secretKey, recipient);
  try { return wrapSigned(device, recipient, inner, toRecipient, rng, clock, what); } finally { toRecipient.fill(0); }
}

/** A child device signs the note inside two encrypted layers addressed to one guardian. */
export function buildConcernNote(args: { device: DeviceKey; recipient: string; entry: string; note: string; rng: Rng; clock: Clock; localAddress?: string[][] }): VerifiedEvent {
  const { device, recipient, entry, note, rng, clock } = args;
  const inner = finalizeEvent({ kind: 4466, created_at: clock.nowSeconds(), tags: args.localAddress ?? [['p', recipient]], content: JSON.stringify({ entry, note }) }, device.secretKey);
  return wrapToIdentity(device, recipient, inner, rng, clock, 'concern note');
}

/** The seal and the gift wrap around a signed inner event (spec 06 §5, NIP-59 with a signed inner). */
export { wrapSigned as wrapSignedEvent };
function wrapSigned(device: DeviceKey, recipient: string, inner: object, toRecipient: Uint8Array, rng: Rng, clock: Clock, what: string): VerifiedEvent {
  const seal = finalizeEvent(
    { kind: KIND_SEAL, created_at: jittered(clock, rng), tags: [], content: nip44.encrypt(JSON.stringify(inner), toRecipient, rng.bytes(32)) },
    device.secretKey,
  );
  const ephemeral = newDeviceKey(rng);
  let wrap, toWrap: Uint8Array | null = null;
  try {
    toWrap = nip44.getConversationKey(ephemeral.secretKey, recipient);
    wrap = finalizeEvent(
      {
        kind: KIND_GIFT_WRAP,
        created_at: jittered(clock, rng),
        tags: [['p', recipient]],
        content: nip44.encrypt(JSON.stringify(seal), toWrap, rng.bytes(32)),
      },
      ephemeral.secretKey,
    );
  } finally {
    // spec 15 §3-§4: the wrap's one-time secret key, and its conversation key, are zeroed once it has signed.
    ephemeral.secretKey.fill(0);
    toWrap?.fill(0);
  }
  const verified = verifySignedEvent(wrap);
  if (!verified) throw new Error(`${what}: wrap did not verify`);
  return verified;
}

/** spec 06 §5 hello (c): a device that re-rooted a vault tells the managing guardian's identity the new fingerprint and root count. */
export const KIND_HELLO = 4467;

/**
 * Build a "root" hello (spec 06 §5 (c), 04 §6 re-rooting): a kind-1059 gift wrap to the managing guardian's identity around a seal around a kind-4467 inner
 * event signed by the re-rooting device, tags `[["p", recipient]]`, content `{ kind: "root", vault_id, root_fp, n }`. It carries a fingerprint, never a root.
 */
export function buildRootHello(args: { device: DeviceKey; recipient: string; vaultId: string; rootFp: string; n: number; rng: Rng; clock: Clock }): VerifiedEvent {
  const { device, recipient, vaultId, rootFp, n, rng, clock } = args;
  if (!HEX64.test(recipient)) throw new Error('root hello: recipient must be 64 lowercase hex');
  if (!HEX32.test(vaultId) || !HEX64.test(rootFp)) throw new Error('root hello: vault id or root fingerprint is malformed');
  if (!Number.isSafeInteger(n) || n < 2) throw new Error('root hello: n must be an integer of at least 2');
  const inner = finalizeEvent(
    { kind: KIND_HELLO, created_at: clock.nowSeconds(), tags: [['p', recipient]], content: JSON.stringify({ kind: 'root', vault_id: vaultId, root_fp: rootFp, n }) },
    device.secretKey,
  );
  return wrapToIdentity(device, recipient, inner, rng, clock, 'root hello');
}

/**
 * Build a `devices` hello (spec 06 §5 (d)): a kind-1059 gift wrap to the managing guardian's identity around a seal around a kind-4467 inner event signed by
 * `device` (the device that bound the new one after a camera flow, or the self-binding device itself), tags `[["p", recipient]]`, content
 * `{ kind: "devices", member, add: [add] }`, plus, for a self-binding device, `device_fact` (its own `device` fact, as signed) and `batch` (the identity batch
 * covering it), so the managing guardian can check the identity's signature without reading the fact.
 */
export function buildDevicesHello(args: { device: DeviceKey; recipient: string; member: string; add: string; selfBinding?: { deviceFact: VerifiedEvent; batch: VerifiedEvent };
  rng: Rng; clock: Clock }): VerifiedEvent {
  const { device, recipient, member, add, rng, clock } = args;
  if (![recipient, member, add].every(key => HEX64.test(key))) throw new Error('devices hello: keys must be 64 lowercase hex');
  const content: Record<string, unknown> = { kind: 'devices', member, add: [add] };
  if (args.selfBinding) { content['device_fact'] = args.selfBinding.deviceFact; content['batch'] = args.selfBinding.batch; }
  const inner = finalizeEvent({ kind: KIND_HELLO, created_at: clock.nowSeconds(), tags: [['p', recipient]], content: JSON.stringify(content) }, device.secretKey);
  return wrapToIdentity(device, recipient, inner, rng, clock, 'devices hello');
}

/** An opened "root" hello: the vault, its new root's fingerprint and count, and the device that re-rooted it (whose binding the managing guardian checks, 06 §5). */
export type RootHelloResult = { ok: true; vaultId: string; rootFp: string; n: number; from: string } | { ok: false; bad: true } | { ok: false; signerError: true };

/**
 * Open a "root" hello with the managing guardian's signer (two `nip44.decrypt` calls: wrap and seal). Total, like `openRootLock`. It does not decide whether the
 * new fingerprint goes into the record: the managing guardian's Fathom checks that `from` is a current root holder of the vault and that `n` is higher (06 §5).
 */
export async function openRootHello(args: { wrap: VerifiedEvent; signer: IdentitySigner }): Promise<RootHelloResult> {
  try {
    const { wrap, signer } = args;
    const me = signer.pubkey;
    const addressedToMe = (tags: readonly (readonly string[])[]) => tags.length === 1 && tags[0]![0] === 'p' && tags[0]![1] === me;
    if (wrap.kind !== KIND_GIFT_WRAP || !addressedToMe(wrap.tags) || wrap.content.length > MAX_LAYER_CHARS) return BAD_HELLO;
    const seal = verifySignedEvent(await decryptJson(signer, wrap.pubkey, wrap.content));
    if (!seal || seal.kind !== KIND_SEAL || seal.content.length > MAX_LAYER_CHARS) return BAD_HELLO;
    const inner = verifySignedEvent(await decryptJson(signer, seal.pubkey, seal.content));
    if (!inner || inner.kind !== KIND_HELLO || inner.pubkey !== seal.pubkey || !addressedToMe(inner.tags) || inner.content.length > MAX_LAYER_CHARS) return BAD_HELLO;
    const payload: unknown = JSON.parse(inner.content);
    if (!isPlainObject(payload) || Object.keys(payload).length !== 4 || payload.kind !== 'root') return BAD_HELLO;
    const { vault_id: vaultId, root_fp: rootFp, n } = payload;
    if (typeof vaultId !== 'string' || !HEX32.test(vaultId) || typeof rootFp !== 'string' || !HEX64.test(rootFp) || !Number.isSafeInteger(n) || (n as number) < 2) return BAD_HELLO;
    return { ok: true, vaultId, rootFp, n: n as number, from: inner.pubkey };
  } catch (err) {
    return err instanceof SignerDidNotAnswer ? { ok: false, signerError: true } : BAD_HELLO;
  }
}

/**
 * The outcome of opening one root lock (spec 04 §3, 05 §9, 06 §6):
 *  - `ok`: a root delivery, with the sending device `from`;
 *  - `bad`: settled for good: malformed, not addressed to the signer, not a root, or a layer the signer could not decrypt;
 *  - `signerError`: NOT settled: the signer refused, timed out or could not be reached, so the lock was never really tried
 *    (05 §9: "a lock the signer couldn't answer is never counted as tried"; 03 §3: a timeout is not a failure).
 */
export type RootLockResult = { ok: true; vaultId: string; root: string; from: string } | { ok: false; bad: true } | { ok: false; signerError: true };

/**
 * Error names that mean the signer did not answer, as opposed to "this ciphertext does not decrypt". A signer adapter
 * throws `SignerRejected` for a refusal (as the sign queue reads it, spec 03 §3) and `SignerUnavailable` (or a
 * `TimeoutError` / `AbortError`) when asleep, timed out or unreachable. Anything else it throws for a lock is that lock's
 * own fault (a junk wrap's MAC or JSON), so junk wraps are settled and can slow a restore but never stop it (05 §6).
 */
export const SIGNER_ERRORS: ReadonlySet<string> = new Set(['SignerRejected', 'SignerUnavailable', 'TimeoutError', 'AbortError']);

/** Thrown by `decryptJson` when the signer refused or did not answer (`SIGNER_ERRORS`): nothing was tried. */
export class SignerDidNotAnswer extends Error {}

/** One signer NIP-44 decrypt, parsed as JSON. Throws `SignerDidNotAnswer` when the signer did not answer, anything else for a ciphertext that is not ours. */
export async function decryptJson(signer: IdentitySigner, peer: string, ciphertext: string): Promise<unknown> {
  let plain: unknown;
  try {
    plain = await signer.nip44.decrypt(peer, ciphertext);
  } catch (err) {
    if (err instanceof Error && SIGNER_ERRORS.has(err.name)) throw new SignerDidNotAnswer();
    throw err;
  }
  if (typeof plain !== 'string') throw new Error('not a string');
  return JSON.parse(plain);
}

const BAD: RootLockResult = Object.freeze({ ok: false, bad: true });
const BAD_HELLO: RootHelloResult = Object.freeze({ ok: false, bad: true });

/**
 * Open a root lock with the identity's signer: three `signer.nip44.decrypt` calls (wrap, seal, inner content) and nothing else.
 * Total, never throws: `bad` for anything odd (wrong recipient, wrong kinds, bad signature, not a root, a layer that does
 * not decrypt), `signerError` when the signer refused or did not answer (see `SIGNER_ERRORS`; the caller must not count
 * the lock as tried). `from` is the sending device key. This function does not decide whether the root may be used: that
 * is `acceptRoot`'s job, and when `acceptRoot` answers `'needs-binding'` the CALLER must run the spec 06 §6 binding check
 * on `from` (a bound, not-removed root holder of the vault) before using the root.
 * Size cap: wrap, seal and inner content over 8,192 characters are refused before the signer is asked to decrypt them.
 */
export async function openRootLock(args: { wrap: VerifiedEvent; signer: IdentitySigner }): Promise<RootLockResult> {
  try {
    const { wrap, signer } = args;
    const me = signer.pubkey;
    const addressedToMe = (tags: readonly (readonly string[])[]) => tags.length === 1 && tags[0]![0] === 'p' && tags[0]![1] === me;
    // spec 06 §5: a wrap is addressed (exactly one `p`) to the recipient; a lock to someone else, or to more than us, is not ours to open.
    if (wrap.kind !== KIND_GIFT_WRAP || !addressedToMe(wrap.tags) || wrap.content.length > MAX_LAYER_CHARS) return BAD;
    // NIP-59 layer 1: the wrap, encrypted from its ephemeral key to us.
    const seal = verifySignedEvent(await decryptJson(signer, wrap.pubkey, wrap.content));
    // NIP-59 layer 2: the seal is signed by the sending device and encrypted from it to us.
    if (!seal || seal.kind !== KIND_SEAL || seal.content.length > MAX_LAYER_CHARS) return BAD;
    const inner = verifySignedEvent(await decryptJson(signer, seal.pubkey, seal.content));
    // spec 06 §6: the inner 4462 is signed by the sending device (NIP-59: the seal's author must match) and addressed to us.
    if (!inner || inner.kind !== KIND_KEY_DELIVERY || inner.pubkey !== seal.pubkey || !addressedToMe(inner.tags) || inner.content.length > MAX_LAYER_CHARS) return BAD;
    // spec 06 §6: the inner content is NIP-44 from the sending device to us.
    const payload = await decryptJson(signer, inner.pubkey, inner.content);
    // spec 06 §6 payload; spec 06 §6 last paragraph: anything but a root delivery is ignored.
    if (!isPlainObject(payload) || payload.v !== 1 || payload.type !== 'root') return BAD;
    if (typeof payload.vault !== 'string' || !HEX32.test(payload.vault) || typeof payload.root !== 'string' || !HEX64.test(payload.root)) return BAD;
    fromHex(payload.root, 32).fill(0); // a length check; the decoded copy is zeroed (review G1-04)
    return { ok: true, vaultId: payload.vault, root: payload.root, from: inner.pubkey };
  } catch (err) {
    return err instanceof SignerDidNotAnswer ? { ok: false, signerError: true } : BAD;
  }
}

/**
 * Fingerprint rule (spec 06 §6 "Roots, by fingerprint"):
 *  - `'current'`: the root's SHA-256 equals the `root_fp` the trusted family record lists for that vault;
 *  - `'read-only'`: the record lists a `root_fp` and it differs (or the root is malformed): keep for reading old facts only;
 *  - `'needs-binding'`: the record has no entry, or no `root_fp`, for the vault. The caller must run the spec 06 §6 binding check
 *    (the sending device `from` is bound, and not removed, to a root holder of that vault) before using the root.
 * The `vault.config` successor-note clause is also not decided here.
 */
export function acceptRoot(record: FamilyRecord, vaultId: string, root: string): 'current' | 'read-only' | 'needs-binding' {
  if (!HEX64.test(root)) return 'read-only';
  const entry = record.vaults.find((v) => v.vaultId === vaultId);
  if (!entry || !HEX64.test(entry.rootFp)) return 'needs-binding';
  return rootFingerprint(root) === entry.rootFp ? 'current' : 'read-only';
}
