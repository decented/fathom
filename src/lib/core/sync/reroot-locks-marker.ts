import { sha256 } from '@noble/hashes/sha2.js';
import { HEX64, toHex, utf8 } from '../bytes';

/**
 * Local, unsealed and never exported: `storeRerootLocks` has stored the locks and deliveries of one vault's new root (spec 04 §6). The name is a hash of the vault
 * id and fingerprint, so the database names no root; it is committed with the wraps, so a crash leaves both or neither, and it is never rewritten.
 * Its value lists the wraps that must reach quorum before anything naming the root is published (05 §5 "Gift-wrap publication"): every queued identity root lock
 * and device root delivery (the lock to a child's own identity has no queue row and is not listed; hellos are not listed). The list is fixed at that first commit:
 * a repeat after a crash finds the marker and stores nothing.
 */
export const REROOT_LOCKS_META_PREFIX = 'reroot-locks:';
const MAX_WRAPS = 1024;

export const rerootLocksMarkerName = (vaultId: string, rootFp: string): string => `${REROOT_LOCKS_META_PREFIX}${toHex(sha256(utf8(`${vaultId}:${rootFp}`)))}`;

/**
 * Local, unsealed and never exported: `storeGuardianRootLocks` has locked one child vault's root to a guardian added later (spec 01 §6 step 3; M4 task 11c part 3).
 * The name is a hash of the guardian, vault id and fingerprint; the value is the lock's wrap id. Committed with the lock, so a repeat stores none twice. It holds
 * nothing back: the root is already named.
 */
export const GUARDIAN_LOCKS_META_PREFIX = 'guardian-locks:';
export const guardianLocksMarkerName = (guardian: string, vaultId: string, rootFp: string): string =>
  `${GUARDIAN_LOCKS_META_PREFIX}${toHex(sha256(utf8(`${guardian}:${vaultId}:${rootFp}`)))}`;

export function encodeRerootLocksMarker(wrapIds: readonly string[]): string {
  return JSON.stringify({ v: 1, wraps: [...wrapIds] });
}

/** The wraps a stored marker lists. A value this version does not write lists none: it holds nothing back. */
export function decodeRerootLocksMarker(value: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const { v, wraps } = parsed as { v?: unknown; wraps?: unknown };
    if (v !== 1 || !Array.isArray(wraps) || wraps.length > MAX_WRAPS || !wraps.every((id): id is string => typeof id === 'string' && id.length === 64 && HEX64.test(id))) return [];
    return Object.freeze([...wraps]);
  } catch { return []; }
}

/**
 * Local, unsealed and never exported: the devices of this person a pending or in-effect removal named when `storeRerootLocks` stored a root's device deliveries,
 * so none was addressed to them (04 §6: this only withholds, and a pending removal may turn out void). Written in the same commit as the main marker, when
 * there is any such device; `restageWithheldRerootLocks` stores their deliveries once nothing names them, and drops the ones that were removed or marked
 * signer-only for good. Its name is a hash of the vault id, the fingerprint and a fixed word, so the database names no root.
 */
export const REROOT_WITHHELD_META_PREFIX = 'reroot-withheld:';
const MAX_WITHHELD = 256;

export const rerootWithheldMarkerName = (vaultId: string, rootFp: string): string => `${REROOT_WITHHELD_META_PREFIX}${toHex(sha256(utf8(`${vaultId}:${rootFp}:withheld`)))}`;

export function encodeRerootWithheld(devices: readonly string[]): string {
  return JSON.stringify({ v: 1, devices: [...devices] });
}

/** The devices a stored withheld marker lists; a value this version does not write lists none. */
export function decodeRerootWithheld(value: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const { v, devices } = parsed as { v?: unknown; devices?: unknown };
    if (v !== 1 || !Array.isArray(devices) || devices.length > MAX_WITHHELD || !devices.every((id): id is string => typeof id === 'string' && id.length === 64 && HEX64.test(id))) return [];
    return Object.freeze([...devices]);
  } catch { return []; }
}
