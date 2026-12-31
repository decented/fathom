export { MIN_UPLOAD_CIPHERTEXT_BYTES, MAX_UPLOAD_CIPHERTEXT_BYTES } from '../../core/sync/upload-limits';

export const BLOSSOM_HASH_TIMEOUT_MS = 120_000;
export const BLOSSOM_AUTH_TIMEOUT_MS = 30_000;
export const BLOSSOM_NETWORK_TIMEOUT_MS = 840_000;
/** How long a retrieval waits for the response, and then for each next piece of its body, before the server counts as stalled. */
export const BLOSSOM_STALL_TIMEOUT_MS = 30_000;
export const BLOSSOM_SETTLE_GRACE_MS = 2_000;
export const BLOSSOM_HOST_TIMEOUT_MS = 1_000_000;
export const BLOSSOM_AUTH_MARGIN_MS = 60_000;
export const BLOSSOM_DESCRIPTOR_MAX_BYTES = 65_536;
export const BLOSSOM_HASH_CHUNK_BYTES = 1_048_576;
export const BLOSSOM_READ_YIELD_EVERY = 16;
