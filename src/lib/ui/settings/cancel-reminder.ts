import type { KeyStore } from '../../core';
import { shortNpub } from '../../app/first-run';
import { readAddChild } from '../../app/family';
import { readClientLinksKey } from '../../app/key-names';
import type { Waiting } from '../../app/scheduler';

// Giving up an add-a-child after the child's persona was paired (spec 01 §5, 17 S10). The pairing makes a connection in the child's My Signet, listed under
// Connections by the short npub of the guardian device's link client key. Fathom cannot end it, so the guardian is told which one to remove, through the
// stored disconnect reminder (setup/reminder.ts). Read before `cancelAddChild` clears the progress.

/**
 * The short npub to disconnect in the child's My Signet, or null when the persona was never paired (a cancel while the code was still on screen, or a child
 * added without links). The pairing leaves its mark as the kept link templates, which are saved the moment the persona has connected, before anything is asked of it.
 */
export async function pairedClientNpub(keyStore: KeyStore): Promise<string | null> {
  const p = await readAddChild(keyStore);
  if (p === null || p.links !== 'sign' || Object.keys(p.linkTimes).length === 0) return null;
  const key = await readClientLinksKey(keyStore);
  if (key === null) return null;
  key.secretKey.fill(0);
  return shortNpub(key.pubkey);
}

/** What `runAddChild` refuses with when the pairing reached a Signet that is not the child asked for (`wrong-persona`) or a person already in the family (`already-member`). Not `added-elsewhere`: the right child was paired, and another device added them meanwhile. */
const WRONG_PAIRING: ReadonlySet<string> = new Set(['wrong-persona', 'already-member']);

/** Whether the scheduler's entry for the add-a-child says the pairing reached the wrong person. */
export const isWrongPairing = (waiting: Pick<Waiting, 'detail'> | undefined): boolean => waiting?.detail !== undefined && WRONG_PAIRING.has(waiting.detail);

/**
 * The short npub to disconnect when the child-persona pairing connected the wrong person's Signet (spec 01 §5 step 2: the persona approved must be the one asked for;
 * 17 S10). The refusal comes after the connection was made, so that Signet lists the guardian device's link client key under Connections although nothing was signed
 * and no progress marks it. `waiting` is the scheduler's entry for the add-a-child; null when it does not say the pairing was wrong.
 */
export async function wrongPairingNpub(keyStore: KeyStore, waiting: Pick<Waiting, 'detail'> | undefined): Promise<string | null> {
  if (!isWrongPairing(waiting)) return null;
  const key = await readClientLinksKey(keyStore);
  if (key === null) return null;
  key.secretKey.fill(0);
  return shortNpub(key.pubkey);
}
