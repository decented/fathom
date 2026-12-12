import type { EndpointCodec } from '../../core/sync/outbox';
import { type NormalizedStorage, type StorageModeInput, normalizeStorage } from '../../app/storage-mode';
import suggested from '../../app/suggested-endpoints.json';
import { t } from '../t';

// The storage form's words and checks (spec 05 §1): the text areas hold one address per line; the same normalization the flow applies says what is wrong, before anything is
// saved or asked of the signer. Pure, so it is tested without a page.

/** The starting list that ships with Fathom (spec 05 §1): offered as editable text, never applied unseen. */
export const SUGGESTED_RELAYS: readonly string[] = suggested.relays;
export const SUGGESTED_MEDIA: readonly string[] = suggested.media;

export const linesOf = (text: string): string[] => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
export const textOf = (list: readonly string[]): string => list.join('\n');

export type FormProblem =
  | { id: 'storage.form.invalidRelay' | 'storage.form.invalidMedia'; address: string }
  | { id: 'storage.form.tooFewRelays' | 'storage.form.tooManyRelays' | 'storage.form.tooManyMedia' | 'storage.form.unsupported' | 'family.begin.notManaging' | 'family.begin.running' | 'sync.readOnly' | 'restore.finishing.held' | 'family.begin.generic'; address?: undefined };

/** The problem in words. */
export function problemText(p: FormProblem): string {
  return p.address === undefined ? t(p.id) : t(p.id, { address: p.address });
}

/** The message for a refusal from the flow or from the normalization; the two invalid reasons name the address. */
export function storageProblem(reason: string, value?: string): FormProblem {
  switch (reason) {
    case 'too-few-relays': return { id: 'storage.form.tooFewRelays' };
    case 'too-many-relays': return { id: 'storage.form.tooManyRelays' };
    case 'too-many-media': return { id: 'storage.form.tooManyMedia' };
    case 'invalid-relay': return { id: 'storage.form.invalidRelay', address: value ?? '' };
    case 'invalid-media': return { id: 'storage.form.invalidMedia', address: value ?? '' };
    case 'unsupported-mode': return { id: 'storage.form.unsupported' };
    case 'not-managing-guardian': return { id: 'family.begin.notManaging' };
    case 'running': return { id: 'family.begin.running' };
    case 'read-only': return { id: 'sync.readOnly' };
    case 'finishing-restore': return { id: 'restore.finishing.held' };
    default: return { id: 'family.begin.generic' };
  }
}

/** The mode-2 input the text areas make, and the first thing wrong with it (null when it can be asked for). */
export function checkForm(codec: EndpointCodec, relays: string, media: string): { input: StorageModeInput; problem: FormProblem | null } {
  const input: StorageModeInput = { mode: 2, relays: linesOf(relays), media: linesOf(media) };
  const r: NormalizedStorage = normalizeStorage(codec, input);
  return { input, problem: r.ok ? null : storageProblem(r.reason, r.value) };
}
