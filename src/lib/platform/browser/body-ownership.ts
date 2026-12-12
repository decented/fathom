import { MAX_UPLOAD_CIPHERTEXT_BYTES, MIN_UPLOAD_CIPHERTEXT_BYTES } from './blossom-policy';

export function validUploadBuffer(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer && Reflect.get(value, 'resizable') !== true
    && value.byteLength >= MIN_UPLOAD_CIPHERTEXT_BYTES && value.byteLength <= MAX_UPLOAD_CIPHERTEXT_BYTES;
}

/** Consumes exactly this range synchronously, before startup can await or callers can mutate it. */
export function takeUploadBody(bytes: Uint8Array): ArrayBuffer {
  if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer) || Reflect.get(bytes.buffer, 'resizable') === true
    || bytes.byteLength < MIN_UPLOAD_CIPHERTEXT_BYTES || bytes.byteLength > MAX_UPLOAD_CIPHERTEXT_BYTES) throw Error('Invalid upload body');
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer : bytes.slice().buffer;
  return structuredClone(buffer, { transfer: [buffer] });
}
