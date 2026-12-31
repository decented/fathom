import { type ClientKey, type Rng } from '../core';
import { npubShort } from '../views/people';
import type { Disconnect, PairingErrorName } from './first-run';
import { logoutAndClose } from './leaving-connection';
import { readSessionKey, SESSION_KEY_NAME, SIGNER_KEY_NAME, startSessionPairing, usingClientKey, writeSignerUri } from './key-names';
import type { SessionKeyStore, SessionSigner } from './runtime-ports';

// Pairing again on an open profile (spec 01 §2): a trial profile on its device key, a lost session key, corrupt data, a different signer, or a link on a relay this build does not allow.
// The state is non-blocking: reading, saving and local use go on while this has not happened. The order is the one every pairing has: a new session key, pair, the person, "Allow always", the link, and only then the session lane.

/** How this pairing is made: a QR or a pasted link. It is given the session key, never the device key, and must not zero or keep it. */
export interface PairAgainPorts {
  pair(client: ClientKey, signal?: AbortSignal): Promise<{ signer: SessionSigner; bunkerUri: string }>;
  checkAllowAlways(signer: SessionSigner): Promise<void>;
}

export type PairAgainResult =
  | { ok: true }
  /** Another tab holds this profile for writing, or the connection is there or only out of reach, so there is nothing to replace. */
  | { ok: false; reason: 'not-writer' | 'not-needed' }
  /** The session closed under the attempt. `disconnect`: the connection it had made, when it got that far. */
  | { ok: false; reason: 'closed'; disconnect?: Disconnect }
  /** Nothing is stored. `disconnect`: the attempt had made a connection and was then ended or its link could not be written, so that is the row it may have left. */
  | { ok: false; reason: 'pairing-failed'; error: PairingErrorName; disconnect?: Disconnect }
  /** Signet answered as someone else. The attempt is closed and gone; `disconnect` is the row it left on that Signet. */
  | { ok: false; reason: 'different-identity'; disconnect: Disconnect }
  /** The connection is made, but the "Allow always" check did not pass. Nothing is stored yet. */
  | { ok: false; reason: 'allow-always-off' | 'signer-unreachable'; disconnect: Disconnect; retry(): Promise<PairAgainResult>; cancel(): Promise<void> };

export interface PairAgainContext {
  ks: Pick<SessionKeyStore, 'delete' | 'get' | 'put'>;
  rng: Rng;
  /** The person this profile is. */
  person: string;
  /** Whether the session is still open and its KeyStore unlocked. */
  stillOpen(): boolean;
  /** Takes the connection into the session lane. Only after the link is stored. */
  attach(signer: SessionSigner, clientPubkey: string): void;
}

/**
 * The two slots for a link that is replaced though it may still be good (a removal waits for a signer that doesn't answer, spec 01 §2): the attempt keeps its session key to itself, so the old link
 * stays as it is when the attempt fails or is given up. The new link is written with its key in the order the invariant below asks: the old `signer` goes, then `session`, then `signer`. A write that
 * fails puts the old two back in the same order; where the store is closed by then, what it holds is a pair or no link at all.
 */
export function stagedSlots(ks: PairAgainContext['ks']): PairAgainContext['ks'] {
  let session: Uint8Array | null = null;
  const drop = (): void => { session?.fill(0); session = null; };
  return {
    get: async (name) => name === SESSION_KEY_NAME ? session?.slice() ?? null : ks.get(name),
    async delete(name) { if (name === SESSION_KEY_NAME) drop(); },
    async put(name, value) {
      if (name === SESSION_KEY_NAME) { drop(); session = value.slice(); return; }
      if (session === null) throw new Error('no session key to store the link with');
      const write = async (key: Uint8Array, link: Uint8Array): Promise<void> => { await ks.delete(SIGNER_KEY_NAME); await ks.put(SESSION_KEY_NAME, key); await ks.put(SIGNER_KEY_NAME, link); };
      const oldKey = await ks.get(SESSION_KEY_NAME), oldLink = await ks.get(SIGNER_KEY_NAME);
      try { await write(session, value); drop(); }
      catch (error) {
        if (oldKey !== null && oldLink !== null) await write(oldKey, oldLink).catch(() => undefined);
        throw error;
      } finally { oldKey?.fill(0); oldLink?.fill(0); }
    },
  };
}

const NAMED: readonly PairingErrorName[] = ['AbortError', 'TimeoutError', 'SignerUnavailable', 'SignerRejected'];
const errorName = (e: unknown): PairingErrorName => {
  const name = (e as { name?: unknown } | null)?.name;
  return NAMED.includes(name as PairingErrorName) ? (name as PairingErrorName) : 'Unknown';
};

/** What `work` settles with, or AbortError as soon as `signal` fires: a check that takes no signal stops counting, and its late answer goes nowhere. */
function untilEnded<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(Object.assign(new Error('the attempt ended'), { name: 'AbortError' }));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * One attempt. Nothing of an attempt that does not finish is kept: the session key goes with it.
 *
 * The invariant of the two slots (spec 01 §2): `signer` present means `session` is the key it was paired with. They are not written together, so the order holds it at every point a crash can fall: delete `signer`, put a
 * new `session`, pair, put `signer`. Two more rules hold it against another attempt, which the runtime already keeps to one at a time (`pairAgain`): an attempt deletes `session` only while the stored key is its own, and
 * writes `signer` only while the stored key is its own. `signal` ending is the attempt ending: it logs out, gives up its key and stores nothing, whatever a late answer says.
 *
 * A give-up and a commit never overlap. A commit is the last read and the write of `signer`. A give-up waits for one under way, and which came first decides: ended before the write starts, the commit stores nothing, and
 * the give-up logs out and discards; once the write has started the commit wins, and the give-up does neither, so the attempt ends connected and its link stands with its key. A write that throws after the session closed may still have stored (the native
 * stores throw `Locked` after storing): its outcome is unknown, so the attempt neither logs out nor discards, closes its connection, and ends `closed` with `disconnect`; the next open reads the slots. So the runtime's next attempt, which waits for
 * this one's give-up, finds the slots settled, and this link can't land on its key.
 */
export async function runPairAgain(ctx: PairAgainContext, ports: PairAgainPorts, signal?: AbortSignal): Promise<PairAgainResult> {
  const ended = (): boolean => signal?.aborted === true;
  if (ended()) return { ok: false, reason: 'pairing-failed', error: 'AbortError' };
  let mine: string | null = null;
  const stillMine = async (): Promise<boolean> => {
    const stored = await readSessionKey(ctx.ks);
    stored?.secretKey.fill(0);
    return mine !== null && stored?.pubkey === mine;
  };
  /** A failure is tolerated: a locked KeyStore keeps a key no `signer` points at, which the next pairing overwrites. */
  const discard = async (): Promise<void> => {
    try {
      if (await stillMine()) await ctx.ks.delete(SESSION_KEY_NAME);
    } catch { /* the attempt is over either way */ }
  };
  let disconnect: Disconnect;
  let paired: { signer: SessionSigner; bunkerUri: string };
  try {
    const client = await startSessionPairing(ctx.ks, ctx.rng);
    mine = client.pubkey;
    disconnect = { clientPubkey: client.pubkey, shortNpub: npubShort(client.pubkey) };
    paired = await usingClientKey(client, (key) => ports.pair(key, signal));
  } catch (e) {
    await discard();
    return { ok: false, reason: 'pairing-failed', error: errorName(e) };
  }
  const { signer, bunkerUri } = paired;
  const close = async (): Promise<void> => {
    try { await signer.close?.(); } catch { /* the attempt is over either way */ }
  };
  let giving: Promise<void> | null = null;
  /** The one commit of this attempt, once it has begun. `lost`: a give-up, an end or another key came first, and nothing was written. `failed`: the write threw with the session open, so it stored nothing. `unknown`: it threw after the session closed, so it may have stored. */
  let committing: Promise<'written' | 'lost' | 'failed' | 'unknown'> | null = null;
  const giveUp = (): Promise<void> => (giving ??= (async () => {
    const outcome = await committing;
    if (outcome === 'written' || outcome === 'unknown') return;
    await logoutAndClose(signer);
    await discard();
  })());
  // Accepted: the reminder is saved from this result, after the logout wait, so a kill inside those 5 seconds can leave a row unnamed.
  const gone = async (): Promise<PairAgainResult> => {
    await giveUp();
    return { ok: false, reason: 'pairing-failed', error: 'AbortError', disconnect };
  };
  const closedUnder = async (): Promise<PairAgainResult> => {
    await close();
    return { ok: false, reason: 'closed', disconnect };
  };
  if (signer.pubkey !== ctx.person) {
    await giveUp();
    return { ok: false, reason: 'different-identity', disconnect };
  }
  const commit = async (): Promise<'written' | 'lost' | 'failed' | 'unknown'> => {
    if (ended() || giving !== null || !(await stillMine().catch(() => false))) return 'lost';
    // Re-tested after the read: an end or a give-up that landed during it comes first. From the write on, nothing stops the commit.
    if (ended() || giving !== null) return 'lost';
    try {
      await writeSignerUri(ctx.ks, bunkerUri);
    } catch {
      // The native stores can throw Locked after the value was stored, when the profile closes during the write: with the session closed that is unknown, and the next open reads the slots and decides.
      return ctx.stillOpen() ? 'failed' : 'unknown';
    }
    return 'written';
  };
  /** A retry pressed while a commit is under way joins it. */
  const conclude = async (): Promise<PairAgainResult> => {
    const outcome = await (committing ??= commit());
    if (outcome === 'lost') return gone();
    if (outcome === 'unknown') return closedUnder();
    if (outcome === 'failed') {
      // The row it made is live and nothing points at it: given up, and named.
      await giveUp();
      return { ok: false, reason: 'pairing-failed', error: 'Unknown', disconnect };
    }
    if (!ctx.stillOpen()) {
      await close();
      return { ok: false, reason: 'closed' };
    }
    ctx.attach(signer, disconnect.clientPubkey);
    return { ok: true };
  };
  const check = async (): Promise<PairAgainResult> => {
    if (committing !== null) return conclude();
    if (giving !== null) return gone();
    if (!ctx.stillOpen()) return closedUnder();
    if (ended()) return gone();
    try {
      await untilEnded(ports.checkAllowAlways(signer), signal);
    } catch (e) {
      if (!ctx.stillOpen()) return closedUnder();
      const error = errorName(e);
      if (ended() || error === 'AbortError' || giving !== null) return gone();
      return { ok: false, reason: error === 'SignerRejected' ? 'allow-always-off' : 'signer-unreachable', disconnect, retry: check, cancel: giveUp };
    }
    if (!ctx.stillOpen()) return closedUnder();
    return conclude();
  };
  return check();
}
