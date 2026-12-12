/** Opaque ciphertext transport bounds; decryption owns envelope validity. */
export const MIN_UPLOAD_CIPHERTEXT_BYTES = 1;
/** Supported 200 MiB original plus 12-byte IV and 16-byte GCM tag. */
export const MAX_UPLOAD_CIPHERTEXT_BYTES = 209_715_228;
