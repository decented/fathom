import { sha256 } from '@noble/hashes/sha2.js';
import { getPublicKey } from 'nostr-tools/pure';
import { SIGNER_RELAYS } from '../../src/lib/app/signer-relays';
import type { ClientKey, DeviceKey } from '../../src/lib/core/events/fact-event';
import type { IdentitySigner } from '../../src/lib/core/ports';
import { CHILD_SIGNER_PERMS, SIGNER_PERMS } from '../../src/lib/platform/browser/signer';
import type { PairedSigner, SignerFactory } from '../../src/lib/ui/setup/signers';
import { type FakeSigner, fakeSigner } from './signer';

// The fake signer as a browser build's signer implementation (M2 plan decision 14, Task 14). It exists only in a build made with
// VITE_FATHOM_TEST_SIGNER=1: src/lib/ui/setup/signers.ts imports this file dynamically behind a build-time constant, and
// scripts/check-bundle.mjs fails a normal build that contains FAKE_SIGNER_MARKER.

/** A string that appears in a build only if this file does. The bundle check searches for it. It is part of the bunker link the fake hands out, so it is never optimised away. */
export const FAKE_SIGNER_MARKER = 'fathom-test-signer-marker-7c1e5a90';

/** The page-global the end-to-end and keyboard runs use to put the signer to sleep, turn "Allow always" off, or see its requests. */
export interface TestSignerHandle {
  fake: FakeSigner;
  /** The child personas paired so far (spec 01 §5: a short session to the child's persona), in order; each pairing is a new person. */
  children: FakeSigner[];
  /** How long a pairing waits, in real milliseconds, before the fake "person" approves it (the QR is on screen meanwhile). */
  approveAfterMs: number;
  /** The child persona the next child pairing reaches, by the order personas were first paired on this page or another (`childKey(n)`); a new one when unset. A
   * run that pairs a child already in the family again (adding a guardian to a family with children, 01 §6 step 2) sets it. Used once. */
  nextChild?: number;
}

const PERSON_SECRET = sha256(new TextEncoder().encode('fathom test signer: the one person'));
const PERSON: DeviceKey = { secretKey: PERSON_SECRET, pubkey: getPublicKey(PERSON_SECRET) };
/** A run with two adults (the two-adult end-to-end, M4 task 11c) gives a browser context another person by setting `__fathomTestPersonSeed` in an init script. */
const personOf = (seed: unknown): DeviceKey => {
  if (typeof seed !== 'string' || seed === '') return PERSON;
  const secretKey = sha256(new TextEncoder().encode(`fathom test signer: ${seed}`));
  return { secretKey, pubkey: getPublicKey(secretKey) };
};

const childKey = (n: number): DeviceKey => {
  const secretKey = sha256(new TextEncoder().encode(`fathom test signer: child persona ${n}`));
  return { secretKey, pubkey: getPublicKey(secretKey) };
};

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const abort = (): void => reject(Object.assign(new Error('the pairing was aborted'), { name: 'AbortError' }));
    if (signal?.aborted) return abort();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        abort();
      },
      { once: true },
    );
  });

/** The fake as the app's signer implementation. One person for the whole page, with a fixed key, so a reconnect after a reload is the same person. */
export function browserFakeSigners(): SignerFactory {
  const person = personOf((globalThis as { __fathomTestPersonSeed?: unknown }).__fathomTestPersonSeed);
  const fake = fakeSigner({ key: person });
  const handle: TestSignerHandle = { fake, children: [], approveAfterMs: 600 };
  (globalThis as { __fathomTestSigner?: TestSignerHandle }).__fathomTestSigner = handle;
  const bunkerUri = `bunker://${person.pubkey}?relay=${encodeURIComponent(SIGNER_RELAYS[0]!)}&secret=${FAKE_SIGNER_MARKER}`;

  const connect = async (client: ClientKey, signal?: AbortSignal): Promise<PairedSigner> => {
    const paired = await fake.pair({ clientPubkey: client.pubkey, perms: [...SIGNER_PERMS], ...(signal ? { signal } : {}) });
    return { signer: { ...paired, close: async () => undefined }, bunkerUri };
  };

  // A child pairing (scope `child`, 01 §5) reaches a child persona that is not the signed-in person: a new dependant account for each one, asked for 4465 only.
  const connectChild = async (client: ClientKey, signal?: AbortSignal): Promise<PairedSigner> => {
    const n = handle.nextChild ?? handle.children.length;
    delete handle.nextChild;
    const persona = fakeSigner({ key: childKey(n), dependant: true });
    handle.children.push(persona);
    const paired = await persona.pair({ clientPubkey: client.pubkey, perms: [...CHILD_SIGNER_PERMS], ...(signal ? { signal } : {}) });
    return { signer: { ...paired, close: async () => undefined }, bunkerUri };
  };

  return {
    async pair({ client, relays, origin, onUri, signal, scope }) {
      const perms = scope === 'child' ? CHILD_SIGNER_PERMS : SIGNER_PERMS;
      const query = new URLSearchParams({ secret: FAKE_SIGNER_MARKER, perms: perms.join(','), name: 'Fathom', url: origin });
      for (const r of relays) query.append('relay', r);
      onUri(`nostrconnect://${client.pubkey}?${query.toString()}`);
      await wait(handle.approveAfterMs, signal);
      return scope === 'child' ? connectChild(client, signal) : connect(client, signal);
    },
    async pairBunker({ client, bunkerUri: pasted, signal }) {
      if (!pasted.startsWith('bunker://')) throw Object.assign(new Error('not a bunker link'), { name: 'SignerRejected' });
      return connect(client, signal);
    },
    async reconnect({ client }) {
      return (await connect(client)).signer;
    },
    // The real round trip, against the fake: refused with `SignerRejected` while "Allow always" is off.
    async checkAllowAlways(signer: IdentitySigner) {
      const probe = 'fathom: allow-always check';
      const sealed = await signer.nip44.encrypt(signer.pubkey, probe);
      if ((await signer.nip44.decrypt(signer.pubkey, sealed)) !== probe) throw Object.assign(new Error('different text'), { name: 'SignerRejected' });
    },
  };
}
