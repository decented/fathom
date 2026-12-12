import type { ClientKey, KeyStore } from '../core';
import { npubShort } from '../views/people';
import type { Disconnect } from './first-run';
import { readSessionKey, readSignerConnection, usingClientKey } from './key-names';
import type { SessionSigner } from './runtime-ports';

// A profile is going, so its row in My Signet needs a name for the reminder (spec 01 §4, 02 §4, 17 S10): the session key it was paired with, or, for a trial profile paired before there was one, its device key.
// And on a deliberate Remove or give-up, Fathom ends the row itself where it can (spec 01 §2, R8): NIP-46 `logout`, which My Signet honours from the client itself. Best effort and bounded, so a Signet that is asleep or a relay that is down never holds up a removal. Only ever on a session key: a trial profile's device key stays off the wire, and those rows are the owner's by hand.

/** How long reconnecting for a logout may hold up what the person asked for. The adapter's own `logout` is bounded the same way (platform/browser/signer.ts). */
export const LOGOUT_MS = 5_000;

/** Gives up a live connection: logs out, best effort, and closes. Never throws. */
export async function logoutAndClose(signer: Pick<SessionSigner, 'logout' | 'close'>): Promise<void> {
  try {
    await signer.logout?.();
  } catch { /* best effort */ }
  try {
    await signer.close?.();
  } catch { /* the connection is being given up either way */ }
}

async function logoutStored(client: ClientKey, bunkerUri: string, reconnect: (args: { client: ClientKey; bunkerUri: string; timeoutMs: number }) => Promise<SessionSigner>): Promise<void> {
  await logoutAndClose(await usingClientKey(client, (key) => reconnect({ client: key, bunkerUri, timeoutMs: LOGOUT_MS })));
}

/**
 * The connection a profile leaves behind, or null when Fathom cannot say, for the generic line: its KeyStore does not open in grace mode, or nothing in it reads. Call before the KeyStore is destroyed.
 * With `reconnect`, a usable stored connection also logs out. Never throws: neither naming the row nor ending it may stop a removal.
 */
export async function leavingConnection(
  keyStore: Pick<KeyStore, 'get'> & { unlockGrace(): Promise<boolean> },
  device: string,
  reconnect?: (args: { client: ClientKey; bunkerUri: string; timeoutMs: number }) => Promise<SessionSigner>,
): Promise<Disconnect | null> {
  const named = (clientPubkey: string | null): Disconnect | null => (clientPubkey === null ? null : { clientPubkey, shortNpub: npubShort(clientPubkey) });
  try {
    if (!(await keyStore.unlockGrace())) return null;
    const read = await readSignerConnection(keyStore);
    if (read.kind === 'connected') {
      const clientPubkey = read.client.pubkey;
      if (reconnect) await logoutStored(read.client, read.bunkerUri, reconnect).catch(() => undefined);
      else read.client.secretKey.fill(0);
      return named(clientPubkey);
    }
    // A NIP-55 connection has no client key, so there is no row to name or log out of: the generic line. My Signet keeps its grant by package name, under Apps, not Connections (17 S18).
    if (read.kind === 'nip55') return null;
    if (read.kind === 'pair-again') return named(read.why === 'no-session' ? device : read.oldClient);
    const unfinished = await readSessionKey(keyStore);
    unfinished?.secretKey.fill(0);
    return named(unfinished?.pubkey ?? null);
  } catch {
    return null;
  }
}
