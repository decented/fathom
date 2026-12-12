import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8 } from '../bytes';

/**
 * The device-local key that makes reminder ids opaque (spec 05 line 96: opaque HMAC names, not public tuple hashes). Derived like the record, epoch and re-root naming keys,
 * from this profile's device secret under its own domain, so nothing new is stored and the key is the same in every session of the profile. The caller zeroes it.
 */
export function reminderIdKey(secretKey: Uint8Array): Uint8Array {
  return hkdf(sha256, secretKey, utf8('fathom-reminder-ids-v1'), utf8('device-local-opaque-reminder-ids'), 32);
}
