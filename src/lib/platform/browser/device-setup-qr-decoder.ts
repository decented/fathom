// Keep the pixel decoder behind a lazy boundary even when the encoder is
// already loaded by a displayed setup code. No camera frames leave the app.
export { decode } from '@forgesworn/qr';
