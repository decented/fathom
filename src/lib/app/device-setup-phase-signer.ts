import { HEX64, utf8 } from '../core/bytes';
import type { ClientKey, DeviceKey } from '../core/events/fact-event';
import type { OpeningScope } from '../core/opening';
import type { IdentitySigner, KeyStore } from '../core/ports';
import { readSignerConnection, type SignerConnection } from './key-names';

type OwnedSigner = IdentitySigner & { close(): void | Promise<void> };
export interface DeviceSetupPhaseSignerConnection {
  (args: { client: ClientKey; bunkerUri: string; signal: AbortSignal }): Promise<OwnedSigner>;
}
function invalid(): never { throw new TypeError('Invalid target phase signer state'); }
const wipe = (bytes: Uint8Array): void => { Uint8Array.prototype.fill.call(bytes, 0); };
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!;

/** Private connection lifetime for the connected phase variants.
 * A phase kernel must own the real profile/native writers, authenticate the
 * original protected bootstrap, and pass its SAME metered protected reader.
 * Connect while that read scope is live, then retire it before any root writes;
 * retain this independent signer/key copy until every actual request/close drains.
 * The closed browser composition must use reconnectDeviceSetupSigner, never the
 * ordinary capped adapter. This helper itself grants no phase/root authority. */
export function createDeviceSetupPhaseSigner(args: {
  person: string; device: string; connect: DeviceSetupPhaseSignerConnection;
  scope: OpeningScope; check(): void;
}) {
  const { person, device: devicePubkey, connect, scope, check } = args;
  let entered = false, active = true, ready = false, failed = false, failure: unknown;
  let signer: OwnedSigner | null = null, copy: Uint8Array | null = null;
  let opening: Promise<IdentitySigner> | null = null, actualClose: Promise<void> | null = null, closing: Promise<void> | null = null;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => {
    if (failed) throw failure;
    scope.check(); check(); scope.check();
    if (!active || typeof person !== 'string' || typeof devicePubkey !== 'string' || !HEX64.test(person) || !HEX64.test(devicePubkey) || person === devicePubkey) invalid();
  };
  const stop = (): Promise<void> => {
    if (!signer) return Promise.resolve();
    if (!actualClose) {
      const owned = signer;
      actualClose = Promise.resolve().then(() => owned.close()).catch(error => { throw latch(error); });
      void actualClose.catch(() => {});
    }
    return actualClose;
  };
  return Object.freeze({
    open(reader: Pick<KeyStore, 'get'>, device: DeviceKey): Promise<IdentitySigner> {
      if (entered) return Promise.reject(new TypeError('Target phase signer already entered'));
      // Reserve before invoking any supplied reader, device or factory getter.
      entered = true;
      opening = (async () => {
        try {
          current();
          if (device.pubkey !== devicePubkey || !(device.secretKey instanceof Uint8Array) || byteLength.call(device.secretKey) !== 32) invalid();
          current();
          // The caller supplies its actual metered protected reader, so these reads
          // and the URI and session bytes consume the SAME 8192 / 8MiB invocation allowance.
          // A target with no session key connects on nothing: it never falls back to the device key.
          let connection: SignerConnection;
          try { connection = await readSignerConnection(reader); }
          catch (error) { if ((error as { name?: unknown } | null)?.name === 'Corrupt') invalid(); throw error; }
          if (connection.kind === 'connected') copy = connection.client.secretKey;
          current(); if (connection.kind !== 'connected') invalid();
          const owned = connection.client, uri = connection.bunkerUri, encoded = utf8(uri), size = byteLength.call(encoded) as number; wipe(encoded);
          if (size > 8192 || !/^bunker:\/\/[0-9a-f]{64}(?:\?[^\u0000-\u0020\u007f]*)?$/.test(uri)) invalid();
          current();
          // Actual return ownership is adopted before any identity/cancellation
          // guard. The strict browser factory owns and drains late acquisitions.
          signer = await connect({ client: owned, bunkerUri: uri, signal: scope.signal });
          current(); if (signer.pubkey !== person) invalid(); current();
          ready = true; return signer;
        } catch (error) {
          const first = latch(error); await stop().then(() => {}, () => {}); if (copy) wipe(copy); throw first;
        }
      })();
      void opening.catch(() => {}); return opening;
    },
    signer(): IdentitySigner {
      current(); if (!ready || !signer || signer.pubkey !== person) invalid(); current(); return signer;
    },
    close(): Promise<void> {
      if (closing) return closing;
      active = false; ready = false;
      closing = (async () => {
        try {
          if (opening) await opening.then(() => {}, () => {});
          await stop().then(() => {}, () => {});
          if (failed) throw failure;
        } finally { if (copy) wipe(copy); }
      })();
      void closing.catch(() => {}); return closing;
    },
  });
}

/** The enclosing kernel already owns BOTH real writers. Retire this signer
 * inside its Store-writer callback after the readonly scopes/root writes drain.
 * A cleanup failure cannot replace an earlier proof/write failure, even falsy. */
export async function withDeviceSetupPhaseSigner<T>(owner: ReturnType<typeof createDeviceSetupPhaseSigner> | null, work: () => Promise<T>): Promise<T> {
  if (!owner) return await work();
  let failed = false, failure: unknown, value!: T;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  try { value = await work(); } catch (error) { latch(error); }
  try { await owner.close(); } catch (error) { latch(error); }
  if (failed) throw failure;
  return value;
}
