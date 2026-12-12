import { HEX64 } from '../bytes';
import type { FactContent } from './content';

// A poster sits inside a media reference and could in principle nest further; a few levels is far past anything real.
const MAX_POSTER_DEPTH = 4;

function collect(ref: unknown, depth: number, out: Set<string>): void {
  if (typeof ref !== 'object' || ref === null || Array.isArray(ref)) return;
  const r = ref as { sha256?: unknown; poster?: unknown };
  // spec 07 §5: `sha256` is the ciphertext hash and the blob address. Hex is read case-blind so the barrier keeps a blob a
  // sloppy reference still names.
  if (typeof r.sha256 === 'string') {
    const h = r.sha256.toLowerCase();
    if (HEX64.test(h)) out.add(h);
  }
  if (depth < MAX_POSTER_DEPTH) collect(r.poster, depth + 1, out);
}

/**
 * Every blob hash an `entry` fact references (no other fact type has media, spec 06 §4): the `sha256` of each entry in `set.media[]` and of its nested `poster` (spec 07 §4-5).
 * Total: absent or odd shapes give no hashes and never throw. Unique, lowercase, 64 hex only.
 */
export function mediaRefs(content: FactContent): string[] {
  const out = new Set<string>();
  try {
    // spec 06 §4: only an `entry` has media, so no other fact type names a blob (a forged `media` on one is ignored).
    if (content?.type !== 'entry') return [];
    const media = content?.set?.media;
    if (!Array.isArray(media)) return [];
    for (const m of media) collect(m, 0, out);
  } catch {
    // A hostile getter or proxy reads as no references past this point.
  }
  return [...out];
}

function collectSized(ref: unknown, depth: number, out: Map<string, number>): void {
  if (typeof ref !== 'object' || ref === null || Array.isArray(ref)) return;
  const r = ref as { sha256?: unknown; size?: unknown; poster?: unknown };
  if (typeof r.sha256 === 'string') {
    const h = r.sha256.toLowerCase();
    // spec 06 §4: `size` is the ciphertext's length; a reference without a usable one cannot be fetched within a bound, so it is left out here.
    if (HEX64.test(h) && typeof r.size === 'number' && Number.isSafeInteger(r.size) && r.size > 0 && !out.has(h)) out.set(h, r.size);
  }
  if (depth < MAX_POSTER_DEPTH) collectSized(r.poster, depth + 1, out);
}

/**
 * The blobs an `entry` fact references with the ciphertext length its reference declares (spec 06 §4: `size` is the length of the bytes `sha256` covers), for
 * fetching a blob this device lacks (spec 05 §6). Like `mediaRefs`, total and unique; a reference without a positive safe-integer size is not listed.
 */
export function mediaRefSizes(content: FactContent): { sha256: string; size: number }[] {
  const out = new Map<string, number>();
  try {
    if (content?.type !== 'entry') return [];
    const media = content?.set?.media;
    if (!Array.isArray(media)) return [];
    for (const m of media) collectSized(m, 0, out);
  } catch {
    // A hostile getter or proxy reads as no references past this point.
  }
  return [...out].map(([sha256, size]) => ({ sha256, size }));
}
