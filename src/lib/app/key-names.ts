import { getPublicKey } from 'nostr-tools/pure';
import { checkBunkerLink } from './bunker-link';
import { SIGNER_RELAYS } from './signer-relays';
import { type ClientKey, clientKeyFromSecret, dbName, type DeviceKey, equalBytes, fromUtf8, type KeyStore, newClientKey, type Rng, toHex, utf8 } from '../core';

// The KeyStore names the app layer owns (M2 plan decision 3, spec 14 §3). Core owns `root:*`, `epoch:*` and `epochs:*`.
// This file is the one definition of how each value is written and read, so first run (Task 8) and the runtime (Task 7) cannot drift.

/** The device secret key, as 64 lowercase hex characters in UTF-8 (plan decision 3: "the device secret key, hex"). */
export const DEVICE_KEY_NAME = 'device';
/** The signer connection, UTF-8 (spec 01 §2: Fathom stores it so it reconnects without a new QR): a NIP-46 `bunker://` reconnect URI, or `nip55:<the person's hex key>` for a connection to the Android signer on this phone, which has no relay, no session key and no secret. */
export const SIGNER_KEY_NAME = 'signer';
/**
 * The signing session key: this person's NIP-46 client key on this device, so a signer relay never sees the device key (spec 01 §2, 05 §10). 64 lowercase hex characters in UTF-8, like `device`.
 * Made when a NIP-46 pairing starts and never exported. `signer` present means `session` holds the key it was paired with: see `readSignerConnection` and `startSessionPairing`.
 */
export const SESSION_KEY_NAME = 'session';
/** The 32-byte key that seals this profile's drafts (spec 07 §7; plan decision 3). Made by the writer tab the first time a draft is opened or written. */
export const DRAFTS_KEY_NAME = 'drafts';
/** In a guardian's KeyStore: the 32-byte profile key of a child's profile on this device (spec 15 §3 escrow). */
export const childProfileKeyName = (childProfileId: string): string => `profile:${childProfileId}`;

/**
 * The stable client key for child-persona sessions (spec 01 §5 step 2: "Fathom reuses one stable client key per guardian device for these sessions
 * (My Signet allows only a few paired apps per dependant)"; plan decision 3). 64 lowercase hex characters in UTF-8, like `device`. Made once.
 */
export const CLIENT_LINKS_NAME = 'client:links';
/** Add-a-child progress in the managing guardian's KeyStore (family data, so sealed: spec 05 §4; plan Task 9). One add-a-child runs at a time per guardian. */
export const ADD_CHILD_NAME = 'addchild';
/** A member name/colour edit and its record template, sealed in the managing guardian's KeyStore. */
export const EDIT_MEMBER_NAME = 'editmember';
/** A storage mode change (mode 1 or 2, relays, media servers) and its record template, sealed in the managing guardian's KeyStore (spec 05 §1). */
export const STORAGE_MODE_NAME = 'storagemode';
/** The relays a storage change left, and when: sealed in the managing guardian's KeyStore so the old relays can be repaired for 30 days (spec 05 §1). */
export const STORAGE_TRANSITION_NAME = 'storagetransition';
/** The version that turned sync on again for which what was written while it was off has been queued (spec 05 §1). Sealed. */
export const SYNC_AGAIN_NAME = 'syncagain';
/** Removing one of this person's own devices (spec 02 §4, 04 §6): the device, the cut, each re-rooted vault's new fingerprint and step, and the record template. Sealed. */
export const DEVICE_REMOVAL_NAME = 'deviceremoval';
/** Sealed progress for registering a fixed calendar audience and provisioning local readers. */
export const CALENDAR_AUDIENCE_NAME = 'calendaraudience';
/** A child profile's creation progress, in the guardian's KeyStore (plan Task 9). */
export const childProfileProgressName = (childProfileId: string): string => `childprofile:${childProfileId}`;
/** Removing a child profile: its progress, in the guardian's KeyStore (plan Task 9). */
export const removeChildName = (childProfileId: string): string => `removechild:${childProfileId}`;
/** Removing a child's own device (spec 02 §4): the person's yes, in the guardian's KeyStore, until the family has the removal. Sealed. */
export const removeChildDeviceName = (device: string): string => `removechilddevice:${device}`;
/** A re-key's record version that lists the new device (managing guardian, spec 02 §2), in the NEW profile's KeyStore: the signed template and signature, sealed (family data). */
export const REKEY_LIST_NAME = 'rekeylist';
/** The record version that lists one member device, in the managing guardian's KeyStore (spec 02 §2 list-device): the signed template and signature, sealed. */
export const listDeviceName = (device: string): string => `listdevice:${device}`;
/** The `devices` hellos the person said no to, by the id of their inner event (spec 02 §2; list-device.ts). */
export const DECLINED_HELLOS_NAME = 'devicesdeclined';
/** The identity inbox's saved progress (spec 05 §6): per relay, where the next read of identity-addressed wraps starts, and the wraps already settled. */
export const IDENTITY_INBOX_NAME = 'identityinbox';
/** The paged catch-up's saved cursors (spec 05 §6, M4 task 12a): per relay, where the next paged read of family facts and of this device's gift wraps starts. */
export const CATCH_UP_PROGRESS_NAME = 'catchupprogress';
/** The managing guardian's record version for a received root hello (spec 06 §5 (c)), per vault: the hello and the record slot. */
export const rootHelloName = (vaultId: string): string => `roothello:${vaultId}`;
/**
 * LEGACY. Root locks for a child's vault that an earlier build kept in the sealed KeyStore, a JSON list of gift-wrap texts, because core could not store them.
 * Core now stores them in the database (`Fathom.storeChildRootLocks`, spec 04 §3, 05 §9); a value left under this name is moved there and deleted
 * (`migrateChildLocks`, child-locks.ts). Nothing writes it any more.
 */
export const childLocksName = (vaultId: string): string => `childlocks:${vaultId}`;

/** A stored value that is present but unreadable (spec 14 §3 `Corrupt`). */
export class CorruptValue extends Error {
  constructor(name: string) {
    super(`the stored ${name} value is unreadable`);
    this.name = 'Corrupt';
  }
}

export async function writeDeviceKey(keyStore: KeyStore, key: DeviceKey): Promise<void> {
  await keyStore.put(DEVICE_KEY_NAME, utf8(toHex(key.secretKey)));
}

const nibble = (c: number): number => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : -1);

/** The 32 bytes behind 64 lowercase hex characters in UTF-8, read byte by byte so no string copy of the secret is ever made (M2 Task 7 review L5). */
function secretFromHexBytes(raw: Uint8Array): Uint8Array | null {
  if (raw.length !== 64) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const hi = nibble(raw[2 * i]!);
    const lo = nibble(raw[2 * i + 1]!);
    if (hi < 0 || lo < 0) {
      out.fill(0);
      return null;
    }
    out[i] = (hi << 4) | lo;
  }
  return out;
}

/** The device key, or null when none is stored. Throws `Corrupt` for a value that is not 64 hex characters. */
export async function readDeviceKey(keyStore: Pick<KeyStore, 'get'>): Promise<DeviceKey | null> {
  const raw = await keyStore.get(DEVICE_KEY_NAME);
  if (raw === null) return null;
  try {
    const secretKey = secretFromHexBytes(raw);
    if (secretKey === null) throw new CorruptValue(DEVICE_KEY_NAME);
    try {
      return { secretKey, pubkey: getPublicKey(secretKey) };
    } catch {
      secretKey.fill(0);
      throw new CorruptValue(DEVICE_KEY_NAME);
    }
  } finally {
    raw.fill(0);
  }
}

/** A client key stored as 64 hex characters, or null when none is stored. Throws `Corrupt` for anything else. The caller zeroes the returned secret. */
async function readClientKey(keyStore: Pick<KeyStore, 'get'>, name: string): Promise<ClientKey | null> {
  const raw = await keyStore.get(name);
  if (raw === null) return null;
  try {
    const secretKey = secretFromHexBytes(raw);
    if (secretKey === null) throw new CorruptValue(name);
    try {
      return clientKeyFromSecret(secretKey);
    } catch {
      secretKey.fill(0);
      throw new CorruptValue(name);
    }
  } finally {
    raw.fill(0);
  }
}

/** The stable client key for guardian-link sessions, or null when none is stored. Throws `Corrupt` for a value that is not 64 hex characters. */
export async function readClientLinksKey(keyStore: KeyStore): Promise<ClientKey | null> {
  return readClientKey(keyStore, CLIENT_LINKS_NAME);
}

/** The stable client key for guardian-link sessions: the stored one, or a new one stored now (spec 01 §5 step 2). The caller zeroes the returned secret. */
export async function ensureClientLinksKey(keyStore: KeyStore, rng: Rng): Promise<ClientKey> {
  const have = await readClientLinksKey(keyStore);
  if (have !== null) return have;
  const made = newClientKey(rng);
  await keyStore.put(CLIENT_LINKS_NAME, utf8(toHex(made.secretKey)));
  return made;
}

/**
 * The first half of every NIP-46 pairing: `signer` goes, then a new session key is stored, and only then may the caller pair, and put `signer` when that succeeds (spec 01 §2).
 * The two values are not written atomically, and My Signet acknowledges `connect` from anyone and then refuses the work, so a mismatch would read as "Allow always is off" and not as an error.
 * In this order a crash at any point leaves `signer` absent, which is simply not paired. The caller zeroes the returned secret. `rng` draws the key, so a pairing never reuses one.
 */
export async function startSessionPairing(keyStore: Pick<KeyStore, 'delete' | 'put'>, rng: Rng): Promise<ClientKey> {
  await keyStore.delete(SIGNER_KEY_NAME);
  const made = newClientKey(rng);
  await keyStore.put(SESSION_KEY_NAME, utf8(toHex(made.secretKey)));
  return made;
}

/** The last step of a pairing, and the only write of `signer` while a session is open. A caller writes only the link of the key now in `session`: `signer` present means `session` is the key it was paired with. An attempt of `pairAgain` checks that the stored key is still its own first (pair-again.ts). */
export async function writeSignerUri(keyStore: Pick<KeyStore, 'put'>, bunkerUri: string): Promise<void> {
  await keyStore.put(SIGNER_KEY_NAME, utf8(bunkerUri));
}

/** The session key this device stored, or null. Throws `Corrupt` for a value that is not 64 hex characters. The caller zeroes the returned secret. Only to check a write: to connect, `readSignerConnection`. */
export async function readSessionKey(keyStore: Pick<KeyStore, 'get'>): Promise<ClientKey | null> {
  return readClientKey(keyStore, SESSION_KEY_NAME);
}

const NIP55_LINK = /^nip55:([0-9a-f]{64})$/;

/** The last step of signing in through the Android signer (NIP-55): the person it answered as, in the signer slot. No session key is made or read for it. The caller handles a write that throws the way `writeSignerUri`'s callers do: the native stores can throw `Locked` after the value was stored. */
export async function writeNip55Link(keyStore: Pick<KeyStore, 'put'>, person: string): Promise<void> {
  const link = `nip55:${person}`;
  if (!NIP55_LINK.test(link)) throw new TypeError('a NIP-55 link names one lowercase hex key');
  await keyStore.put(SIGNER_KEY_NAME, utf8(link));
}

/** The stored connection's text, or null when none is stored. Throws `Corrupt` for a value that is not exactly the UTF-8 of a `bunker://` URI or a NIP-55 link. */
async function readSignerUri(keyStore: Pick<KeyStore, 'get'>): Promise<string | null> {
  const raw = await keyStore.get(SIGNER_KEY_NAME);
  if (raw === null) return null;
  try {
    let uri: string;
    try {
      uri = fromUtf8(raw);
    } catch {
      throw new CorruptValue(SIGNER_KEY_NAME);
    }
    // Decoding drops a byte order mark, so what was stored is compared with what was read.
    if ((!uri.startsWith('bunker://') && !NIP55_LINK.test(uri)) || !equalBytes(utf8(uri), raw)) throw new CorruptValue(SIGNER_KEY_NAME);
    return uri;
  } finally {
    raw.fill(0);
  }
}

/** Runs `work` with a client key and zeroes the key when `work` has settled, however it ends and however late: a connection attempt may take its copy only after it has loaded. */
export async function usingClientKey<T>(client: ClientKey, work: (client: ClientKey) => Promise<T>): Promise<T> {
  try {
    return await work(client);
  } finally {
    client.secretKey.fill(0);
  }
}

/**
 * What this profile's signer slots allow. `pair-again`: a connection is stored that may not be used. Nothing may reach a signer relay until a new pairing replaces it.
 * `no-session`: its session key is missing, which is what a trial profile paired on its device key holds. `session-unreadable`: the key is there and will not read. `relay-not-allowed`: it names no relay this build may connect to.
 * `oldClient` is the public half of the key it was paired with, when that can be known here: only for `relay-not-allowed`.
 * `nip55`: a connection to the Android signer on this phone (spec 01 §2). It is complete with no session key, so it is never `pair-again`, and it reaches no relay.
 */
export type SignerConnection =
  | { readonly kind: 'connected'; readonly bunkerUri: string; readonly client: ClientKey }
  | { readonly kind: 'none' }
  | { readonly kind: 'nip55'; readonly person: string }
  | { readonly kind: 'pair-again'; readonly why: 'no-session' | 'session-unreadable' | 'relay-not-allowed'; readonly oldClient: string | null };

/**
 * The one reader of `signer`, for every way of connecting, and the one trigger of the pair-again state (spec 01 §2). A metered reader may be passed: it takes only `get`. The caller zeroes `client.secretKey`.
 * Throws `Corrupt` for an unreadable `signer` (the caller clears it). A session value with no `signer` is a pairing that did not finish: `none`.
 */
export async function readSignerConnection(keyStore: Pick<KeyStore, 'get'>): Promise<SignerConnection> {
  const bunkerUri = await readSignerUri(keyStore);
  if (bunkerUri === null) return { kind: 'none' };
  const nip55 = NIP55_LINK.exec(bunkerUri);
  if (nip55 !== null) return { kind: 'nip55', person: nip55[1]! };
  let client: ClientKey | null;
  try {
    client = await readClientKey(keyStore, SESSION_KEY_NAME);
  } catch (e) {
    if ((e as { name?: unknown } | null)?.name !== 'Corrupt') throw e;
    return { kind: 'pair-again', why: 'session-unreadable', oldClient: null };
  }
  if (client === null) return { kind: 'pair-again', why: 'no-session', oldClient: null };
  if (!checkBunkerLink(bunkerUri, SIGNER_RELAYS).ok) {
    client.secretKey.fill(0);
    return { kind: 'pair-again', why: 'relay-not-allowed', oldClient: client.pubkey };
  }
  return { kind: 'connected', bunkerUri, client };
}

// ---- first-run work in progress (spec 01 §4 "Resuming, in detail", 05 §4, 14 §3) -------------------------------------------------
// Record templates and signed records are family data: they are kept sealed in the profile's KeyStore (every value is AES-256-GCM under the
// profile key, 14 §3), never in the clear in `fathom-device`. The profile row's `setup` holds only the state, the ids and the root lock (ciphertext).

/** First run's unsigned record versions and the sealed answers: `{ v1?: { createdAt, content }, v2?: ..., answers?: ... }`, JSON in UTF-8. Deleted when first run is done. */
export const SETUP_TEMPLATE_NAME = 'setup:template';
/** First run's signed record versions as the signer returned them: `{ v1?: wire, v2?: wire }`, JSON in UTF-8. Deleted when first run is done. */
export const SETUP_SIGNED_NAME = 'setup:signed';

/** The Web Lock a profile's writer tab holds (spec 05 §4: one writer per database). Removing a setup takes it too (first-run.ts `removeSetup`). */
export const writerLockName = (devicePubkey: string): string => `fathom-db-${dbName(devicePubkey)}`;

/** A record version asked for, so a repeated request is the same event (spec 01 §4). */
export type SetupTemplate = { createdAt: number; content: string };
export type SetupVersion = 'v1' | 'v2';

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

async function readJson(keyStore: KeyStore, name: string): Promise<Record<string, unknown>> {
  const raw = await keyStore.get(name);
  if (raw === null) return {};
  try {
    const v: unknown = JSON.parse(fromUtf8(raw));
    if (!isObject(v)) throw new CorruptValue(name);
    return v;
  } catch (e) {
    throw e instanceof CorruptValue ? e : new CorruptValue(name);
  } finally {
    raw.fill(0);
  }
}

/** The saved template of a record version, or null when none. Throws `Corrupt` for a value that is not what was written. */
export async function readSetupTemplate(keyStore: KeyStore, version: SetupVersion): Promise<SetupTemplate | null> {
  const t = (await readJson(keyStore, SETUP_TEMPLATE_NAME))[version];
  if (t === undefined) return null;
  if (!isObject(t) || !Number.isSafeInteger(t['createdAt']) || (t['createdAt'] as number) < 0 || typeof t['content'] !== 'string') throw new CorruptValue(SETUP_TEMPLATE_NAME);
  return { createdAt: t['createdAt'] as number, content: t['content'] };
}

/** Saves (or replaces) the template of one record version; the other version's value is kept. */
export async function writeSetupTemplate(keyStore: KeyStore, version: SetupVersion, template: SetupTemplate): Promise<void> {
  const all = await readJson(keyStore, SETUP_TEMPLATE_NAME);
  all[version] = { createdAt: template.createdAt, content: template.content };
  await keyStore.put(SETUP_TEMPLATE_NAME, utf8(JSON.stringify(all)));
}

/**
 * What the person answered that is not already on the registry row (spec 05 §4: the row keeps only name, colour, role and ids): the device
 * label, the platform and the style. Sealed in the KeyStore beside the templates (the same `setup:template` value), so `fathom-device` holds
 * none of it; the work reads it where the `device` fact and the `settings` fact are made. Unvalidated here: first-run.ts checks it.
 */
export type SetupSealedAnswers = { deviceLabel: string; platform: string; style: string };

export async function readSetupAnswers(keyStore: KeyStore): Promise<SetupSealedAnswers | null> {
  const a = (await readJson(keyStore, SETUP_TEMPLATE_NAME))['answers'];
  if (a === undefined) return null;
  if (!isObject(a) || typeof a['deviceLabel'] !== 'string' || typeof a['platform'] !== 'string' || typeof a['style'] !== 'string') throw new CorruptValue(SETUP_TEMPLATE_NAME);
  return { deviceLabel: a['deviceLabel'], platform: a['platform'], style: a['style'] };
}

/** Saves (or replaces) the sealed answers; the templates in the same value are kept. */
export async function writeSetupAnswers(keyStore: KeyStore, answers: SetupSealedAnswers): Promise<void> {
  const all = await readJson(keyStore, SETUP_TEMPLATE_NAME);
  all['answers'] = { deviceLabel: answers.deviceLabel, platform: answers.platform, style: answers.style };
  await keyStore.put(SETUP_TEMPLATE_NAME, utf8(JSON.stringify(all)));
}

/** The saved signed record (the event's wire text) of a version, or null when none. */
export async function readSetupSigned(keyStore: KeyStore, version: SetupVersion): Promise<string | null> {
  const w = (await readJson(keyStore, SETUP_SIGNED_NAME))[version];
  if (w === undefined) return null;
  if (typeof w !== 'string') throw new CorruptValue(SETUP_SIGNED_NAME);
  return w;
}

export async function writeSetupSigned(keyStore: KeyStore, version: SetupVersion, wire: string): Promise<void> {
  const all = await readJson(keyStore, SETUP_SIGNED_NAME);
  all[version] = wire;
  await keyStore.put(SETUP_SIGNED_NAME, utf8(JSON.stringify(all)));
}

/** Drops both values (first run is done, or being removed). Harmless when absent. */
export async function clearSetupValues(keyStore: KeyStore): Promise<void> {
  await keyStore.delete(SETUP_TEMPLATE_NAME);
  await keyStore.delete(SETUP_SIGNED_NAME);
}

// ---- sealed progress values (family flows: plan Task 9) ----------------------------------------------------------------------------
// Names, birth months, links and signed records are family data: kept sealed in the KeyStore, never in `fathom-device` (spec 05 §4).

/** A sealed JSON object, or null when absent. Throws `Corrupt` for a value that is not a JSON object. */
export async function readSealedJson(keyStore: KeyStore, name: string): Promise<Record<string, unknown> | null> {
  const raw = await keyStore.get(name);
  if (raw === null) return null;
  return readJsonBytes(raw, name);
}

function readJsonBytes(raw: Uint8Array, name: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(fromUtf8(raw));
    if (!isObject(v)) throw new CorruptValue(name);
    return v;
  } catch (e) {
    throw e instanceof CorruptValue ? e : new CorruptValue(name);
  } finally {
    raw.fill(0);
  }
}

export async function writeSealedJson(keyStore: KeyStore, name: string, value: Record<string, unknown>): Promise<void> {
  await keyStore.put(name, utf8(JSON.stringify(value)));
}
