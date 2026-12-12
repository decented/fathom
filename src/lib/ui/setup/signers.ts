import type { ClientKey } from '../../core/events/fact-event';
import type { IdentitySigner } from '../../core/ports';
import type { SessionSigner } from '../../app/runtime-ports';
import type { Nip55Status } from '../../platform/android/nip55';
import type { SignerScope } from '../../platform/browser/signer';

// The one place the app chooses its signer implementation (plan decision 14). A normal build uses the browser adapter over signet-login. A build
// made with VITE_FATHOM_TEST_SIGNER=1 swaps in the in-page fake from test/fake-signer, for the end-to-end and keyboard checks. The fake is reached
// only through a dynamic import behind the build-time flag `import.meta.env.VITE_FATHOM_TEST_SIGNER` (vite.config.ts pins it to a constant: '1' only when the build sets exactly 1, else empty), so the bundler drops the branch and the fake's code from
// every other build; `npm run check:bundle` fails if any of it is found in a production build.

export interface PairedSigner {
  signer: SessionSigner;
  bunkerUri: string;
}

/** The four things the app does with a signer that are not just using one (spec 01 §2). */
/** The Android signer (spec 01 §2, NIP-55; platform/android/nip55.ts). Only the Android build has it, and a child persona's session and pairing again stay on NIP-46. */
export interface Nip55Factory {
  /** `ok`: the trusted My Signet is installed. `untrusted`: a package of that name with another certificate. `absent`: none, so NIP-46 is the way in. */
  status(): Promise<Nip55Status>;
  /** The first approval, on the signer's screen. Takes no key: a NIP-55 profile has no session key. */
  pair(args: { signal?: AbortSignal }): Promise<{ signer: SessionSigner }>;
  /** A stored link, asking the signer nothing. */
  connect(args: { person: string; signal?: AbortSignal }): Promise<SessionSigner>;
}

export interface SignerFactory {
  /** App-initiated pairing: `scope` is `identity` (the person's own signer, the default) or `child` (a child persona's short guardian-link session, `sign_event:4465` only, spec 01 §2, §5). `onUri` gets the `nostrconnect://` URI to show; resolves when the person approves it in Signet. */
  pair(args: { client: ClientKey; relays: readonly string[]; origin: string; onUri: (uri: string) => void; signal?: AbortSignal; scope?: SignerScope }): Promise<PairedSigner>;
  /** The advanced path: a pasted `bunker://` link. */
  pairBunker(args: { client: ClientKey; bunkerUri: string; signal?: AbortSignal }): Promise<PairedSigner>;
  /** Reconnects with the stored `bunker://` URI. */
  reconnect(args: { client: ClientKey; bunkerUri: string; timeoutMs: number; signal?: AbortSignal }): Promise<SessionSigner>;
  /** One NIP-44 round trip to the person's own key (spec 01 §2 "Allow always"). */
  checkAllowAlways(signer: IdentitySigner): Promise<void>;
  nip55?: Nip55Factory;
}

async function browserSigners(): Promise<SignerFactory> {
  const adapter = await import('../../platform/browser/signer').catch((cause: unknown) => {
    throw Object.assign(new Error('the signer adapter could not be loaded', { cause }), { name: 'SignerUnavailable' });
  });
  // Compared inline against the pinned target, so the other builds fold this away and the plugin's module is in no web or desktop build. A module that will not load is no signer: NIP-46 is still there.
  const nip55: Nip55Factory | null = import.meta.env.VITE_FATHOM_TARGET === 'android'
    ? await import('../../platform/android/nip55-plugin').then((m) => m.androidNip55Signers(), () => null).catch(() => null)
    : null;
  return {
    pair: (a) => adapter.pairSigner(a),
    pairBunker: (a) => adapter.pairBunker(a),
    reconnect: (a) => adapter.reconnectSigner(a),
    // A connection with its own check uses it (over NIP-55 a plain round trip can succeed by showing a screen each time, spec 01 §2).
    checkAllowAlways: (s) => {
      const own = (s as SessionSigner).checkAllowAlways;
      return own ? own.call(s) : adapter.checkAllowAlways(s);
    },
    ...(nip55 ? { nip55 } : {}),
  };
}

let chosen: Promise<SignerFactory> | null = null;

/** The signer implementation of this build. */
export function signers(): Promise<SignerFactory> {
  if (!chosen) {
    const attempt = import.meta.env.VITE_FATHOM_TEST_SIGNER === '1' ? import('../../../../test/fake-signer/browser').then((m) => m.browserFakeSigners()) : browserSigners();
    chosen = attempt;
    // A failed fetch must not poison Retry for this page's entire lifetime.
    void attempt.catch(() => { if (chosen === attempt) chosen = null; });
  }
  return chosen;
}

function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('the pairing was aborted'), { name: 'AbortError' });
}

/** A session may wipe its borrowed key while this adapter chunk is loading. Own it
 * before the first await; the browser adapter takes its own longer-lived copy. */
async function withClient<A extends { client: ClientKey; signal?: AbortSignal }, T>(args: A, run: (factory: SignerFactory, owned: A) => Promise<T>, load: () => Promise<SignerFactory> = signers): Promise<T> {
  checkSignal(args.signal);
  const owned = { ...args, client: { ...args.client, secretKey: args.client.secretKey.slice() } };
  try {
    const factory = await load();
    checkSignal(owned.signal);
    return await run(factory, owned);
  } finally {
    owned.client.secretKey.fill(0);
  }
}

/** Short child and re-key pairings use borrowed session keys. */
export function pairSigner(args: Parameters<SignerFactory['pair']>[0], load: () => Promise<SignerFactory> = signers): Promise<PairedSigner> {
  return withClient(args, (factory, owned) => factory.pair(owned), load);
}

/** The runtime's `reconnectSigner` port (RuntimePorts), through the build's signer implementation. */
export function reconnectSigner(args: { client: ClientKey; bunkerUri: string; timeoutMs: number; signal?: AbortSignal }, load: () => Promise<SignerFactory> = signers): Promise<SessionSigner> {
  return withClient(args, (factory, owned) => factory.reconnect(owned), load);
}

const noAndroidSigner = (): Error => Object.assign(new Error('this build has no Android signer'), { name: 'SignerUnavailable' });

/** The runtime's `connectNip55` port (RuntimePorts). Holds no key. */
export async function connectNip55Signer(args: { person: string; signal?: AbortSignal }, load: () => Promise<SignerFactory> = signers): Promise<SessionSigner> {
  checkSignal(args.signal);
  const factory = await load();
  checkSignal(args.signal);
  if (!factory.nip55) throw noAndroidSigner();
  return factory.nip55.connect(args);
}
