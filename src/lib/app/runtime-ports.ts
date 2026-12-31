import type { EndpointCodec } from '../core/sync/outbox';
import type { OutboxTransportAttachment } from './outbox-driver';
import type { RuntimeNetworkTransport, RuntimeOutboxLease } from './runtime-outbox';
import type { ClientKey, Clock, DeviceKey, Fathom, IdentitySigner, KeyStore, Locks, Rng, Store } from '../core';
import type { DeviceDb } from './device-db';
import type { ProfileRow } from './profiles';

// The ports the session runtime and the scheduler run on (spec 14 §2: src/lib/app is pure and reaches the browser only through
// ports; M2 plan Task 7). The browser adapters are in src/lib/platform/browser/runtime-ports.ts; tests pass fakes.

/** One-shot timers on an injectable clock (spec 16 §1: no real timers in tests). `FakeClock.schedule` has this shape. */
export interface Timers {
  schedule(ms: number, fn: () => void): () => void;
}

/** What the page tells the scheduler (spec 03 §3 triggers): shown or hidden, online or offline, focused. */
export type EnvEvent = 'visible' | 'hidden' | 'online' | 'offline' | 'focus';

export interface Environment {
  visible(): boolean;
  online(): boolean;
  subscribe(fn: (event: EnvEvent) => void): () => void;
}

/** The name of the cross-tab channel on which a writer announces that it has closed or committed (spec 05 §4, 15 §3 Sessions, plan Task 7). */
export const WRITER_CHANNEL = 'fathom-writer';

export interface WriterMessage {
  /** `writer-closed`: the sender stopped writing (a read-only tab may take over). `commit`: the sender committed, so a read-only tab's view is stale (15 §3 read-only tabs). */
  type: 'writer-closed' | 'commit';
  /** The profile whose database the sender wrote or stopped writing. */
  profile: string;
}

/** `BroadcastChannel('fathom-writer')` in the browser. A message reaches the other tabs, never the sender. */
export interface WriterChannel {
  post(message: WriterMessage): void;
  subscribe(fn: (message: WriterMessage) => void): () => void;
}

/** The part of `ProfileKeyStore` (platform/browser/keystore.ts) the runtime uses; that class satisfies it structurally. */
export interface SessionKeyStore extends KeyStore {
  isLocked(): boolean;
  /** lock() invalidates unlocks/reads already in flight: their late completion must not retain key bytes or unlock again. */
  unlockGrace(): Promise<boolean>;
  /** Rejects with an error named `Busy` when it raced another tab's lock change; the runtime retries. */
  unlockPin(pin: string): Promise<boolean>;
  unlockBiometric?(): Promise<boolean>;
  lock(): void;
  /** Burns the profile's keys and deletes every value (spec 14 §3 `KeyStore`; `ProfileKeyStore.destroy`). Works while locked. First run's Remove uses it (spec 01 §4). */
  destroy(): Promise<void>;
  /**
   * Wraps the profile key under a PIN or passphrase, or falls back to grace mode (`ProfileKeyStore.setPin` / `clearPin`; need the profile
   * unlocked). A guardian resets a child's lock with these on the child's KeyStore, opened with the escrowed key (spec 15 §3; child-profile.ts).
   */
  setPin?(secret: string, kind: 'pin' | 'passphrase'): Promise<void>;
  clearPin?(): Promise<void>;
  /** A copy of the unlocked profile key for the caller to zero (`ProfileKeyStore.profileKeyCopy`); the re-key's escrow step re-keeps a child's key with it (spec 15 §4). Throws `Locked` while locked. */
  profileKeyCopy?(): Uint8Array;
  /** What keystore-kit still holds, read without unlocking (`ProfileKeyStore.keyState`): the re-key looks at an old profile only when it is `grace`. */
  keyState?(): Promise<'new' | 'grace' | 'protected' | 'lost'>;
}

export interface OpenProfileOptions {
  pin?: string;
  biometric?: boolean;
  /** Cancels only the provisional opening; a successfully returned session owns its normal close lifecycle. */
  signal?: AbortSignal;
}

/**
 * The parts of an open profile session that long-running work (add a child, remove a child profile) needs: the session's Fathom, its store,
 * its unlocked KeyStore and device key, and its signer through the session's lane (spec 15 §3 Sessions). Handed to `addHostPending` bodies only;
 * the device key is the session's own and is zeroed when it closes, so a body must not keep it.
 */
/** What a removal may ask of the relays (spec 02 §4, 04 §6), in mode 2. Absent where the Runtime has no sync transport, so nothing to read with. */
export interface FamilySync {
  /** Whether the family has been read since this session opened, or last lost its relays: the one rule this device's own keys wait behind (04 §5). `behind`: the devices whose own facts have no end. */
  familyRead(): { readonly read: boolean; readonly behind: readonly string[]; readonly part: readonly string[] };
  /** One page of family facts from one relay. */
  receive: RuntimeOutboxLease['receive'];
  clock: Clock;
  schedule: Timers['schedule'];
  /** The flows that wait look again now. */
  recheck(): void;
}

export interface SessionHost {
  /** Set by the Runtime for the flows it runs. */
  sync?: FamilySync;
  profile: ProfileRow;
  /** The current session; throws once the session is closed. */
  fathom(): Fathom;
  store: Store;
  keyStore: SessionKeyStore;
  device: DeviceKey;
  signer: IdentitySigner & Pick<SessionSigner, 'checkAllowAlways'>;
}

/**
 * What more a NIP-55 connection knows when it won't serve this person (01 §2). None of it changes the stored link; only the person does that. No value: nothing more is known, so "can't reach My Signet".
 * `refused`: My Signet refuses Fathom outright, which is what "Always deny" does. Over NIP-46 it is the one value used: a reconnect the signer answered with an error is `refused`, a silent one is not (a Heartwood that holds the connection, a signer that is off: the person is not sent to My Signet's Bunker alone). `other-key`: it answers, positively, as another key, or the stored link names one. `fault`: the plugin or the code around it failed, which tells nothing about My Signet.
 */
export type SignerTrouble = 'refused' | 'other-key' | 'fault';

/** A connected signer; `BrowserSigner` (platform/browser/signer.ts) satisfies it. */
export interface SessionSigner extends IdentitySigner {
  close?(): Promise<void> | void;
  /** Ends this connection on the signer's side (NIP-46 `logout`): best effort, on a deliberate Remove or give-up (spec 01 §2). */
  logout?(): Promise<void>;
  /** Over NIP-55 (01 §2): a person has just asked, by a tap or their own confirmation, so one request may show My Signet's screen. It lapses in moments, and a request the provider answers doesn't use it. NIP-46 has no such thing. */
  allowOneScreen?(): void;
  /** Over NIP-55 (01 §2, batch 25): the id of the screen answer that signed in the last 30 seconds, or null. A new answer has a new id. It opens no screen and takes no tap. NIP-46 has no such thing. */
  answeringMark?(): number | null;
  /** This connection's own "Allow always" check, when a plain NIP-44 round trip would not show it (spec 01 §2): over NIP-55 a round trip can succeed by putting a screen up each time. */
  checkAllowAlways?(): Promise<void>;
}

/** Where the active person's style goes (spec 13 §3); `activeStyle` from src/lib/ui/style.ts satisfies it. */
export interface StyleSink {
  set(value: unknown): void;
}

export interface RuntimePorts {
  /** Private root observation of actual provisional work/late cleanup. A finished
   * opening transfers resources; their session/native lifetimes remain separate. */
  observeOpeningRetirement?(actual: Promise<void>): void;
  /** Private root observation of actual network lifetime, beyond bounded public close.
   * Registered before the first explicit producer; rejects on uncertain retirement. */
  observeNetworkRetirement?(actual: Promise<void>): void;
  /** Lightweight local endpoint normalization; does not construct a transport. */
  outboxEndpoints?: EndpointCodec;
  /** Spec 05 §1 (M4 task 8): an accepted mode-2 record that names media servers is the family's confirmed media warning, so uploads need no per-session
   * approval. Default on; `false` only in tests that exercise the explicit per-session review. */
  recordMediaConsent?: boolean;
  /** Lazy transport factory, loaded by a sync lane only once it starts. */
  loadOutboxTransport?(attachment: OutboxTransportAttachment): Promise<RuntimeNetworkTransport>;
  /** The invited guardian's join before the family is set (spec 01 §6, M4 task 11c; first-run.ts `JoinTransport`): a setup-scoped read of the identity's
   * wraps and the reply's send, on the invite's relays. Absent: a join waits with "no-transport". */
  joinTransport?: import('./first-run').JoinTransport;
  /** A monotonic clock, for the join's junk rule (first-run.ts `Monotonic`; Ruling 1, V-join-junk F4): the page's `performance.now()` and a random id of this
   * page load. Absent: a join never settles a wrap as junk. */
  monotonic?(): import('./first-run').Monotonic;
  /** Spec 05 §6 live lane (standing subscription and catch-up); on whenever there is a sync transport. `false` only in tests that drive one operation at a time. */
  liveSync?: boolean;
  db: DeviceDb;
  locks: Locks;
  clock: Clock;
  timers: Timers;
  rng: Rng;
  /** Private session-only12-byte draft-sealing nonce. Allows final captured
   * editor data to seal during actual retirement; never allocates draft keys. */
  draftNonce?(): Uint8Array;
  env: Environment;
  writerChannel: WriterChannel;
  style: StyleSink;
  /** Opens a separately owned connection to the profile database. A cancelled open closes its late handle, never another open's handle. */
  openStore(devicePubkey: string): Promise<Store>;
  /** The profile's KeyStore (possibly cached). The runtime owns its unlock/lock lease until close or cancelled opening. */
  keyStoreFor(profileId: string): SessionKeyStore;
  /** Reconnects with a stored `bunker://` URI and its session key, never the device key (spec 01 §2); `timeoutMs` bounds the handshake. Must not zero `client.secretKey`, or keep it once settled: the runtime zeroes it then. */
  reconnectSigner(args: { client: ClientKey; bunkerUri: string; timeoutMs: number }): Promise<SessionSigner>;
  /** Connects a stored NIP-55 link: the Android signer on this phone (spec 01 §2). Takes no key, because a NIP-55 profile has no session key. It asks silently who is there and never shows a screen; no answer changes nothing. It gives a signer for this person only, or rejects `SignerUnavailable`, with `trouble` when it knows more. Absent in a build with no NIP-55 signer: the link is kept and shows as out of reach. */
  connectNip55?(args: { person: string }): Promise<SessionSigner>;
  /** Saves the reminder for an old connection this device has stopped using (spec 01 §2): the short npub My Signet lists it under. Called before the stored connection is cleared, so it cannot be lost. */
  rememberDisconnect?(shortNpub: string): Promise<void>;
  /**
   * Unlocks an EXISTING child's KeyStore for a guardian's brief batch session (spec 15 §3): with the child's profile key, which the guardian's
   * KeyStore holds under `profile:<child id>` (plan decision 3). In the browser this is `ProfileKeyStore.unlockWithKey` (Task 9): it checks the key
   * against a sealed row, so a PIN-locked child opens without its PIN. It never makes a profile: a namespace that is not there (a removal that crashed
   * after destroying it) rejects like a wrong key; the pass shows that as waiting for the re-key. The port is the only caller.
   * Resolves with an unlocked store; rejects (named `WrongKey`) when the key opens nothing.
   */
  openChildKeyStore(args: { child: Pick<ProfileRow, 'id'>; profileKey: Uint8Array }): Promise<SessionKeyStore>;
  /** The browser's persistent-storage request (spec 05 §4: Fathom asks at first run; the adapter calls the storage manager's persist). Optional: a port that can't just leaves it out. */
  persistStorage?(): Promise<boolean>;
  onError?(error: unknown): void;
}
