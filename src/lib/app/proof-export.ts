import { type Fathom, type Snapshot, utf8 } from '../core';
import { proofWarnings } from '../core/proof/collect';
import type { ProofBuildRefusal, ProofItemType, ProofSelection, ProofSummary } from '../core/proof/format';
import type { ProfileSession } from './runtime';

// Exporting an evidence bundle (spec 10 §4). The selection is explicit (a person, items, a "show text" switch per item that defaults to on, and a media switch per item), so a
// portfolio (10 §3 output 2) hands its own selection here (`portfolioProofSelection` in views/portfolio.ts, opened as `/timeline?proof=<portfolio id>`). The core session builds the file from what the device holds; nothing goes over the network.

export type ProofExportResult = { ok: true; bytes: Uint8Array; summary: ProofSummary } | { ok: false; reason: ProofBuildRefusal };

/**
 * spec 10 §4: before making the file, how many chosen items have a version not yet in a batch ("they'll show as unconfirmed"), and how many have versions from a device
 * with no batch the person (or a linked guardian) signed, which the file leaves out because nothing in it could tie them to the person.
 */
export function unconfirmedChosen(snap: Snapshot, person: string, items: readonly { item: string; type: ProofItemType }[]): { unconfirmed: number; leftOut: number } {
  return proofWarnings(snap, person, items);
}

/** Builds the bundle and gives its bytes (UTF-8 JSON), or why it can't be made. */
export async function makeProof(fathom: Fathom, selection: ProofSelection): Promise<ProofExportResult> {
  const built = await fathom.proofBundle(selection);
  return built.ok ? { ok: true, bytes: utf8(built.text), summary: built.summary } : built;
}

/**
 * Makes the file from what the open profile holds. It asks the session for its store alone: nothing here needs the signer or the family's keys, which a child's profile does
 * not have (its session refuses `withHost`), so a child makes the file as an adult does.
 */
export async function exportProof(session: Pick<ProfileSession, 'fathom'>, selection: ProofSelection): Promise<ProofExportResult> {
  return makeProof(session.fathom(), selection);
}

/** The default file name for a bundle made on `day` (`YYYY-MM-DD`), before its extension. */
export function proofFileName(day: string): string {
  return `fathom-evidence-${day}`;
}
