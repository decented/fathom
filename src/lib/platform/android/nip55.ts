import { decode as nip19Decode } from 'nostr-tools/nip19';
import { getEventHash } from 'nostr-tools/pure';
import type { SessionSigner, SignerTrouble } from '../../app/runtime-ports';
import { pickEvent, verifySignedEvent } from '../../core/events/event';
import type { EventTemplate, SignedEvent } from '../../core/ports';
import { SIGNER_PERMS, SIGNER_TIMEOUT_MS, type SignerErrorName } from '../browser/signer';

// The `IdentitySigner` port over Android's signer interface, NIP-55 (spec 01 §2, 14 §3 and §4; docs/m5-nip55.md). This is the page's half: what is asked, what an answer must be, and the app's four error names.
// The native half (android/app/src/main/java/org/fathom/trial/Nip55Engine.kt) decides which signer is trusted, tries the content provider first and starts an intent only when it may. Nothing here stores anything: the connection's only value is the sealed `signer` slot (app/key-names.ts).

/** `fault`: the plugin failed, or said something it doesn't say. That tells nothing about My Signet, so it is not `absent`. */
export type Nip55Status = 'ok' | 'absent' | 'untrusted' | 'fault';
export type Nip55Method = 'get_public_key' | 'sign_event' | 'nip44_encrypt' | 'nip44_decrypt';

/** One call. Only the fields NIP-55 and My Signet have (`pop` is not one of them: 17 S20). `asked`: a person asked for this, so it may show My Signet's screen. Without it, the provider or nothing (the owner's ruling, 01 §2). */
export interface Nip55Request {
  id: string;
  method: Nip55Method;
  payload?: string;
  peer?: string;
  currentUser?: string;
  permissions?: string;
  asked?: boolean;
}

export interface Nip55Answer {
  result?: string;
  event?: string;
  /** How it was answered, for the phone trial's count of interruptions (docs/m5-nip55.md). */
  via: 'provider' | 'intent';
}

/** The FathomSigner plugin (android/app/src/main/java/org/fathom/trial/FathomSignerPlugin.kt). A refusal carries its reason as `code`. */
export interface Nip55Bridge {
  status(): Promise<{ state: Nip55Status }>;
  request(args: Nip55Request): Promise<Nip55Answer>;
  cancel(args: { id: string }): Promise<void>;
  /** Drops whatever an earlier page left waiting in the plugin. */
  reset(): Promise<void>;
}

export interface Nip55Pairing {
  signer: SessionSigner;
  person: string;
}

export interface Nip55Signers {
  /** Never throws. Sign-in offers this route only on `ok`, so a fault leaves the person with NIP-46. */
  status(): Promise<Nip55Status>;
  /** The first approval: asks the signer who the person is, which shows My Signet's screen. */
  pair(args: { signal?: AbortSignal }): Promise<Nip55Pairing>;
  /**
   * A stored link. Checks the signer is trusted, then asks silently who is there, so opening the app never switches to My Signet. No answer changes nothing: it gives a signer for this person.
   * Otherwise it rejects `SignerUnavailable`, with `trouble` when it knows more (`SignerTrouble`). It never gives a signer for any key but this person's, and what it learns never touches the link: only the person changes that (docs/m5-nip55.md).
   */
  connect(args: { person: string; signal?: AbortSignal }): Promise<SessionSigner>;
}

const named = (name: SignerErrorName, message: string): Error => Object.assign(new Error(message), { name });
const FOUR: ReadonlySet<string> = new Set<SignerErrorName>(['TimeoutError', 'SignerUnavailable', 'AbortError', 'SignerRejected']);
/** No answer, and nothing refused: the provider gave none and no screen could be shown, or the person backed out of the screen. The work waits, and the app offers the button. */
const DEFERRED = 'SignerDeferred';

/** A plugin's reason as one of the four names (14 §3). Anything not known is the transport, which is retried; only the signer, or a request the plugin will never carry, is a refusal. */
function fromBridge(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code, message = error instanceof Error ? error.message : 'the signer plugin failed';
  if (typeof code === 'string' && FOUR.has(code)) return named(code as SignerErrorName, message);
  if (code === 'InvalidInput') return named('SignerRejected', message);
  const failure = named('SignerUnavailable', message);
  if (code === DEFERRED) (failure as Error & { deferred?: true }).deferred = true;
  return failure;
}

/** The list a signer sees, as NIP-55's `permissions` extra. Over NIP-55 My Signet shows it and does not hold to it (17 S19), so `CEILING` below holds it here. Kind 30485 joins when mode 3 is built, with the `pop` extra (02 §7, 17 S20). */
const PERMISSIONS = JSON.stringify(SIGNER_PERMS.map((perm) => {
  const [type, kind] = perm.split(':');
  return kind === undefined ? { type } : { type, kind: Number(kind) };
}));
const CEILING: ReadonlySet<number> = new Set(SIGNER_PERMS.filter((perm) => perm.startsWith('sign_event:')).map((perm) => Number(perm.slice('sign_event:'.length))));

const HEX64 = /^[0-9a-f]{64}$/;

/** My Signet answers `get_public_key` with an npub; a hex key is NIP-55's other form. Null for anything else. */
function keyFrom(answer: string | undefined): string | null {
  if (answer === undefined) return null;
  if (HEX64.test(answer)) return answer;
  try {
    const decoded = nip19Decode(answer);
    return decoded.type === 'npub' ? decoded.data : null;
  } catch {
    return null;
  }
}

const sameEvent = (a: EventTemplate, b: EventTemplate): boolean =>
  a.kind === b.kind && a.created_at === b.created_at && a.content === b.content && JSON.stringify(a.tags) === JSON.stringify(b.tags);

/** The signed event, only if it is what was asked for: this person, this template, a good id and signature. A signature My Signet makes under another key or for another event is a refusal, never saved. */
function checkedEvent(template: EventTemplate, person: string, answer: Nip55Answer): SignedEvent {
  let candidate: unknown = null;
  if (answer.event) {
    try { candidate = JSON.parse(answer.event); } catch { /* refused below */ }
  } else if (answer.result) {
    const unsigned = { ...template, pubkey: person };
    candidate = { ...unsigned, id: getEventHash(unsigned), sig: answer.result };
  }
  const picked = pickEvent(candidate);
  if (picked === null || picked.pubkey !== person || !sameEvent(picked, template) || verifySignedEvent(picked) === null) throw named('SignerRejected', 'the signer returned a different event');
  return picked;
}

const PROBE = 'fathom: allow-always check';

/** How long a person's tap stands. It is spent by the first request that goes to the screen, so this only stops a job much later being taken for it. */
const TAP_MS = 30_000;

/**
 * How long a screen's signed answer leaves the connection "freshly answering" (batch 25, 01 §2). My Signet has just been unlocked and brought forward, and for about a minute after it hides (until its page freezes) it answers a silent ask, so work that is waiting may be sent
 * again silently in that time. Timed like a tap, by two clocks, but its own constant: the two marks mean different things, and a tap is a person's. The engine's provider ceiling (20 s) after an ask claimed at the very end of it stays under that minute.
 */
const FRESH_MS = 30_000;

/**
 * The clocks a tap is timed by. A monotonic clock can't be stepped back, so nothing extends a tap. But it may stand still while the phone sleeps (a WebView's `performance.now()` is one such), and a tap must not outlast a sleep, so the wall clock can end a tap too, and never prolong one. A wall clock that moves backwards ends it: what the tap has run for can't then be told.
 */
export interface Nip55Clocks {
  monotonic(): number;
  wall(): number;
}
const REAL_CLOCKS: Nip55Clocks = { monotonic: () => performance.now(), wall: () => Date.now() };

const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export function createNip55Signers(bridge: Nip55Bridge, clocks: Nip55Clocks = REAL_CLOCKS): Nip55Signers {
  let cleared: Promise<void> | null = null;
  /** Mark ids rise across every connection this factory makes, not within one: the lane and the runtime keep records by id that outlive a replaced connection, and a new connection's first mark must not repeat an old one. */
  let freshCount = 0;
  const clear = (): Promise<void> => (cleared ??= bridge.reset().catch(() => undefined));

  /** One call under the 5-minute ceiling (14 §3). An end of waiting tells the plugin to drop it, and a late answer goes nowhere. */
  function ask(request: Omit<Nip55Request, 'id'>, signal: AbortSignal | undefined, pending?: Set<(e: Error) => void>): Promise<Nip55Answer> {
    if (signal?.aborted) return Promise.reject(named('AbortError', 'the request was aborted'));
    const id = newId();
    return new Promise<Nip55Answer>((resolve, reject) => {
      let done = false;
      const finish = (f: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        pending?.delete(drop);
        f();
      };
      const drop = (error: Error): void => finish(() => {
        bridge.cancel({ id }).catch(() => undefined);
        reject(error);
      });
      const onAbort = (): void => drop(named('AbortError', 'the request was aborted'));
      const timer = setTimeout(() => drop(named('TimeoutError', 'the signer did not answer within 5 minutes')), SIGNER_TIMEOUT_MS);
      signal?.addEventListener('abort', onAbort, { once: true });
      pending?.add(drop);
      let sent: Promise<Nip55Answer>;
      try {
        sent = bridge.request({ id, ...request });
      } catch (error) {
        sent = Promise.reject(error);
      }
      sent.then((answer) => finish(() => resolve(answer)), (error: unknown) => finish(() => reject(fromBridge(error))));
    });
  }

  function signerFor(person: string): SessionSigner {
    let closed = false;
    const pending = new Set<(e: Error) => void>();
    /** A person's tap, while one may stand. One tap, one screen: a request takes it as it goes, and only an answer from the provider, which used no screen, gives it back. It isn't tied to the work the press was for: the lane is one queue that knows no jobs, so a job already waiting may be the one that uses it (docs/m5-nip55.md). */
    let tap: { startedMono: number; startedWall: number } | null = null;
    const stands = (held: typeof tap, lasts = TAP_MS): boolean => {
      if (held === null) return false;
      const wall = clocks.wall();
      return clocks.monotonic() - held.startedMono < lasts && wall >= held.startedWall && wall - held.startedWall < lasts;
    };
    /** The screen answer that signed, while it is fresh (B1): in memory, per connection, and never a tap (it does not set, restore or consume `tap`). `id` rises with each new one, across connections. */
    let fresh: { id: number; startedMono: number; startedWall: number } | null = null;
    const call = (request: Omit<Nip55Request, 'id' | 'currentUser' | 'asked'>, mayShow = true): Promise<Nip55Answer> => {
      if (closed) return Promise.reject(named('SignerUnavailable', 'this signer is closed'));
      const held = mayShow && stands(tap) ? tap : null;
      if (held !== null) tap = null;
      const sent = ask({ ...request, currentUser: person, ...(held !== null ? { asked: true } : {}) }, undefined, pending);
      return held === null ? sent : sent.then((answer) => {
        if (answer.via === 'provider' && tap === null) tap = held;
        return answer;
      });
    };
    const text = async (request: Omit<Nip55Request, 'id' | 'currentUser' | 'asked'>, mayShow = true): Promise<string> => {
      const { result } = await call(request, mayShow);
      if (!result) throw named('SignerRejected', 'the signer returned nothing');
      return result;
    };
    /** A request of the "Allow always" check: no answer reads as the grant being off, a refusal. Ordinary work keeps `deferred`, which waits (the queue must not mark it refused). */
    const probe = async (request: Omit<Nip55Request, 'id' | 'currentUser' | 'asked'>, mayShow: boolean): Promise<string> => {
      try {
        return await text(request, mayShow);
      } catch (error) {
        if ((error as { deferred?: true }).deferred === true) throw named('SignerRejected', 'the signer does not answer without asking');
        throw error;
      }
    };
    return {
      pubkey: person,
      async signEvent(template) {
        // Fathom's own ceiling: over NIP-55 My Signet's "allow always" covers nearly every kind (17 S19). Fathom's confirmations for sensitive signatures sit above this port and are unchanged (01 §2).
        if (!CEILING.has(template.kind)) throw named('SignerRejected', `kind ${template.kind} is not on Fathom's list`);
        const answer = await call({ method: 'sign_event', payload: JSON.stringify({ kind: template.kind, created_at: template.created_at, tags: template.tags, content: template.content, pubkey: person }) });
        const event = checkedEvent(template, person, answer);
        // C4: set only here, once the signature is accepted and it came through a screen: never for a cancel, a refusal, an error or an empty or wrong answer, a provider answer, or NIP-44.
        if (answer.via === 'intent' && !closed) fresh = { id: ++freshCount, startedMono: clocks.monotonic(), startedWall: clocks.wall() };
        return event;
      },
      nip44: {
        encrypt: (peer, plaintext) => text({ method: 'nip44_encrypt', payload: plaintext, peer }),
        decrypt: (peer, ciphertext) => text({ method: 'nip44_decrypt', payload: ciphertext, peer }),
      },
      // One NIP-44 round trip to the person's own key: no answer without a screen is "Allow always" off (01 §2). A normal round trip would only show My Signet's screen twice and prove nothing.
      // The first half may use a person's tap, because that is the only way for them to reach "Allow always": My Signet offers it on its screen, and a provider call has none. The second half never shows a screen, so it answers only if the grant is there.
      async checkAllowAlways() {
        const sealed = await probe({ method: 'nip44_encrypt', payload: PROBE, peer: person }, true);
        const opened = await probe({ method: 'nip44_decrypt', payload: sealed, peer: person }, false);
        if (opened !== PROBE) throw named('SignerRejected', 'the signer returned a different text on decrypt');
      },
      allowOneScreen() {
        tap = { startedMono: clocks.monotonic(), startedWall: clocks.wall() };
      },
      screenAllowed: () => stands(tap),
      answeringMark: () => (fresh !== null && stands(fresh, FRESH_MS) ? fresh.id : null),
      close() {
        closed = true;
        tap = null;
        fresh = null;
        for (const drop of [...pending]) drop(named('AbortError', 'the signer was closed'));
      },
    };
  }

  const nameOf = (error: unknown): unknown => (error as { name?: unknown } | null)?.name;

  const troubled = (message: string, trouble?: SignerTrouble): Error => Object.assign(named('SignerUnavailable', message), trouble === undefined ? {} : { trouble });

  /**
   * Whether My Signet will serve this person, by a silent `get_public_key` naming them. It names them because My Signet holds one grant for each app (17 S25): unnamed, it would answer with whoever last chose "Allow always".
   * Named, My Signet answers with that key, gives no answer (no grant, another person's grant, locked), or refuses. No answer says nothing against the link. A refusal covers "Always deny", a key it doesn't hold, and a key it has no route for right now (a guardian viewing a dependant, routes part-loaded), so a second question, unnamed, says what more it can: "Always deny" refuses that too, and a grant for another key names it. Anything else tells nothing. Read from its `planNip55` and `App.tsx` at main 49e30cc.
   */
  async function askWhoIsThere(person: string, signal?: AbortSignal): Promise<void> {
    const answering = (key: string | null): void => {
      if (key !== null && key !== person) throw troubled('the signer answers as another key', 'other-key');
    };
    try {
      answering(keyFrom((await ask({ method: 'get_public_key', currentUser: person }, signal)).result));
      return;
    } catch (error) {
      if (nameOf(error) !== 'SignerRejected') {
        if (nameOf(error) === 'AbortError' || (error as { trouble?: unknown }).trouble !== undefined) throw error;
        return;
      }
    }
    let key: string | null;
    try {
      key = keyFrom((await ask({ method: 'get_public_key' }, signal)).result);
    } catch (error) {
      if (nameOf(error) === 'AbortError') throw error;
      throw nameOf(error) === 'SignerRejected' ? troubled('the signer refuses Fathom', 'refused') : troubled('the signer does not answer for this key');
    }
    answering(key);
    if (key === null) throw troubled('the signer does not answer for this key');
  }

  async function status(): Promise<Nip55Status> {
    try {
      await clear();
      const { state } = await bridge.status();
      return state === 'ok' || state === 'absent' || state === 'untrusted' ? state : 'fault';
    } catch {
      return 'fault';
    }
  }

  async function trusted(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw named('AbortError', 'the request was aborted');
    const state = await status();
    if (state === 'fault') throw troubled('the signer plugin failed', 'fault');
    if (state !== 'ok') throw troubled('no trusted signer on this phone');
    if (signal?.aborted) throw named('AbortError', 'the request was aborted');
  }

  return {
    status,
    async pair({ signal }) {
      await trusted(signal);
      const answer = await ask({ method: 'get_public_key', permissions: PERMISSIONS, asked: true }, signal);
      const person = keyFrom(answer.result);
      if (person === null) throw named('SignerRejected', 'the signer did not name a key');
      return { person, signer: signerFor(person) };
    },
    async connect({ person, signal }) {
      await trusted(signal);
      await askWhoIsThere(person, signal);
      return signerFor(person);
    },
  };
}
