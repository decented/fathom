import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { concat, utf8 } from './bytes';

/** Source of randomness. Inject `insecureSeededRng` in tests for reproducible output. */
export interface Rng {
  bytes(n: number): Uint8Array;
}

export const cryptoRng: Rng = { bytes: (n) => randomBytes(n) };

/** Deterministic stream: SHA-256(seed ‖ uint32 counter) blocks. Deterministic; tests only; never for keys. */
export function insecureSeededRng(seed: string): Rng {
  let counter = 0;
  let buf = new Uint8Array(0);
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      let o = 0;
      while (o < n) {
        if (buf.length === 0) {
          const c = new Uint8Array(4);
          new DataView(c.buffer).setUint32(0, counter++);
          buf = sha256(concat(utf8(seed), c));
        }
        const take = Math.min(buf.length, n - o);
        out.set(buf.subarray(0, take), o);
        buf = buf.subarray(take);
        o += take;
      }
      return out;
    },
  };
}

/** Wall-clock source, used only for display hints and `created_at` (never for order). */
export interface Clock {
  nowSeconds(): number;
}

export const systemClock: Clock = { nowSeconds: () => Math.floor(Date.now() / 1000) };

export function fixedClock(seconds: number): Clock {
  return { nowSeconds: () => seconds };
}

export interface EventTemplate {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

export interface SignedEvent extends EventTemplate {
  id: string;
  pubkey: string;
  sig: string;
}

/** The person's Signet signer (remote). Shape matches signet-login's signer so M2 can pass it straight in. */
export interface IdentitySigner {
  pubkey: string;
  signEvent(t: EventTemplate): Promise<SignedEvent>;
  nip44: {
    encrypt(peerPubkey: string, plaintext: string): Promise<string>;
    decrypt(peerPubkey: string, ciphertext: string): Promise<string>;
  };
  /** Over NIP-55 (01 §2): a person has just asked, so the next request may show the signer's screen. A signer that has no such thing, NIP-46's, leaves this off and is asked as it always was. */
  screenAllowed?(): boolean;
  /**
   * Whether a request already out for exactly this template may be sent again now, inside its window, silently (batch 25; 01 §2, 03 §3): the signer's screen has just signed an answer for someone
   * (its "freshly answering" mark) and this template has not been sent under that mark, or a late answer for exactly this template is kept. The sign queue asks it for a `requested` item only.
   * A signer without it is asked as it always was.
   */
  mayAskAgain?(t: EventTemplate): boolean;
}

/** Protected storage for key material (keystore-kit in the browser, Android Keystore in the shell). */
export interface KeyStore {
  /** The stored value as a fresh array the caller owns: the session zeroes the keys it loaded when it closes (spec 15 §4). */
  get(name: string): Promise<Uint8Array | null>;
  put(name: string, value: Uint8Array): Promise<void>;
  delete(name: string): Promise<void>;
}

export function memoryKeyStore(): KeyStore {
  const map = new Map<string, Uint8Array>();
  return {
    async get(name) {
      const v = map.get(name);
      return v ? v.slice() : null;
    },
    async put(name, value) {
      map.set(name, value.slice());
    },
    async delete(name) {
      map.delete(name);
    },
  };
}

/** A lock held until `release` is called. Releasing twice is harmless. */
export interface Held {
  /** Idempotent release. Native owners may return the actual retirement promise;
   * callers owning physical work await it, while ordinary close may stay prompt. */
  release(): void | Promise<void>;
}

/** Mutual exclusion by name (Web Locks in the browser; this in Node and tests). */
export interface Locks {
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** Hold `name` until released; null at once if someone else holds it (spec 05 §4 one writer). */
  tryHold(name: string): Promise<Held | null>;
  /** Queue for `name` and hold it once granted, until released; rejects with AbortError when `signal` aborts before the grant. */
  hold?(name: string, signal: AbortSignal): Promise<Held>;
}

export function inProcessLocks(): Locks {
  // Per name, the end of the queue of holders and waiters. A name is in the map exactly while someone holds or waits for it.
  const tails = new Map<string, Promise<unknown>>();
  function enqueue(name: string): { ready: Promise<unknown>; release: () => void } {
    const prev = tails.get(name) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => held);
    tails.set(name, tail);
    return {
      ready: prev,
      release: () => {
        release();
        if (tails.get(name) === tail) tails.delete(name);
      },
    };
  }
  return {
    async withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
      const { ready, release } = enqueue(name);
      await ready;
      try {
        return await fn();
      } finally {
        release();
      }
    },
    async tryHold(name: string): Promise<Held | null> {
      // Spec 05 §4 one writer: refuse at once while the name is held or has waiters.
      if (tails.has(name)) return null;
      const { release } = enqueue(name);
      return { release };
    },
    async hold(name: string, signal: AbortSignal): Promise<Held> {
      const abortError = (): Error => Object.assign(new Error('lock wait aborted'), { name: 'AbortError' });
      if (signal.aborted) throw abortError();
      const { ready, release } = enqueue(name);
      let abort!: () => void;
      const aborted = new Promise<'aborted'>((resolve) => { abort = () => resolve('aborted'); signal.addEventListener('abort', abort, { once: true }); });
      const outcome = await Promise.race([ready.then(() => 'granted' as const), aborted]);
      signal.removeEventListener('abort', abort);
      // An aborted wait leaves the queue as soon as its turn comes, never holding the name for anyone.
      if (outcome === 'aborted') { void ready.then(release); throw abortError(); }
      return { release };
    },
  };
}

/** A small string store (memory in tests; IndexedDB in M1c). */
export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(prefix: string): Promise<string[]>;
}

export function memoryKV(): KV {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
    async keys(prefix) {
      return [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };
}
