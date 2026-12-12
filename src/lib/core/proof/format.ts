import type { SignedEvent } from '../ports';

// The evidence bundle, format version 1 (spec 10 §4; layout decided in M7, docs/m7-evidence-bundle.md). One JSON file, `.fathom-proof`, built on the device and read by
// `/verify` with no network. It carries signed events as they were signed, the per-fact keys of what the person chose to show, and media with its file keys where chosen.
// Never a tier key, a root or a device key.

export const PROOF_FORMAT = 'fathom-proof';
export const PROOF_VERSION = 1;
export const PROOF_EXTENSION = '.fathom-proof';
/** What Android's save picker made of the name in earlier builds; the check still opens such a file. */
export const PROOF_EXTENSION_OLD = '.fathom-proof.json';
/** spec 10 §4: at most 100 MB including media (1 MB = 1024 × 1024 bytes here, the same unit the builder and the verifier use). */
export const PROOF_MAX_BYTES = 100 * 1024 * 1024;

/** Bounds the verifier holds a file to before doing any work, so a hostile file can't make it spin (decided in M7). The builder refuses anything past them too. */
export const PROOF_LIMITS = {
  name: 100,
  devices: 64,
  bindingVersions: 64,
  /** Batches across every device: ten years of daily batches on five devices fit. */
  batches: 20_000,
  links: 64,
  timestamps: 20_000,
  /** spec 06 §4 timestamp row: `ots` is at most 65,536 characters. */
  ots: 65_536,
  items: 2_000,
  factsPerItem: 1_000,
  facts: 50_000,
  media: 2_000,
  /** spec 06 §4: a fact's content is at most 262,144 characters. */
  factContent: 262_144,
  /** A 4461 holds at most 300 hashes of 64 hex (spec 03 §3); this is well above that. */
  batchContent: 32_768,
  tags: 8,
  tagLength: 128,
} as const;

/** The kinds of item a bundle carries (spec 10 §1: the timeline's entries, projects and to-dos). */
export type ProofItemType = 'entry' | 'project' | 'todo';
export const PROOF_ITEM_TYPES: readonly ProofItemType[] = ['entry', 'project', 'todo'];

/** A signed fact event and, when its text is shown, its per-fact key (spec 04 §2: 32 bytes, hex). */
export interface ProofFact {
  event: SignedEvent;
  key?: string;
}

export interface ProofDevice {
  /** The device pubkey. */
  device: string;
  /** Every version of the device's `device` fact (its binding, spec 02 §2), each with its per-fact key, so a verifier can read which device it is and any removal. */
  binding: ProofFact[];
  /** Every batch (4461) of the device's chain held, from 1 to the latest, forks included. */
  batches: SignedEvent[];
}

export interface ProofMedia {
  /** spec 07 §5: the ciphertext's SHA-256, the blob's address. */
  sha256: string;
  /** The per-file key (32 bytes, hex). */
  key: string;
  /** The encrypted blob, standard base64. */
  data: string;
}

export interface ProofItem {
  item: string;
  type: ProofItemType;
  /** Every revision held: the item's fact events in the person's vault. */
  facts: ProofFact[];
  /** Present only when the person chose to include media (spec 10 §4). */
  media?: ProofMedia[];
}

export interface ProofTimestamp {
  /** The batch id the proof is for. */
  batch: string;
  /** The OpenTimestamps proof, base64, as stored in the `timestamp` fact (spec 06 §4). */
  ots: string;
}

export interface ProofFile {
  format: typeof PROOF_FORMAT;
  version: typeof PROOF_VERSION;
  /** When the device made the file, Unix seconds: a display hint, as `created_at` is. */
  made: number;
  /** The person's pubkey. */
  person: string;
  /** The display name the person chose for this bundle. */
  name: string;
  devices: ProofDevice[];
  /** Guardian links (4465) from the person, for any batch a guardian signed (spec 10 §4). */
  links: SignedEvent[];
  timestamps: ProofTimestamp[];
  items: ProofItem[];
}

/** What the person chose (spec 10 §4): the items, each with its "show text" switch (default on) and its media switch. */
export interface ProofSelection {
  person: string;
  name: string;
  items: readonly { item: string; type: ProofItemType; showText: boolean; includeMedia: boolean }[];
}

/** What went in, for the screen after the export (spec 10 §4). */
export interface ProofSummary {
  items: number;
  disclosed: number;
  withheld: number;
  media: number;
  /** Media chosen but not on this device (never downloaded, or erased). */
  mediaMissing: number;
  unconfirmed: number;
  /** Items with versions left out because their device has no batch the person (or a linked guardian) signed. */
  leftOut: number;
  /** Chosen items left out altogether: none of their versions could go in, or more than an item can hold. */
  skipped: number;
  devices: number;
  guardians: number;
}

export type ProofBuildRefusal = 'closed' | 'no-items' | 'no-batches' | 'too-large' | 'unreadable';
export type ProofBuildResult = { ok: true; text: string; summary: ProofSummary } | { ok: false; reason: ProofBuildRefusal };

/** The file's text: the object as JSON, nothing added. */
export function encodeProof(file: ProofFile): string {
  return JSON.stringify(file);
}
