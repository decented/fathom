import { expect } from 'vitest';
import { runtimeOutboxFixture } from './runtime-outbox';
import { encryptMedia } from '../../src/lib/core/crypto/media';
import { insecureSeededRng } from '../../src/lib/core/ports';
import type { DispatchCandidate } from '../../src/lib/core/sync/outbox';

export const MEDIA = 'https://media.example';
export async function runtimeMediaFixture(cleanup: (() => Promise<unknown>)[], actor: 'mum' | 'dad' = 'mum', options: { recordMediaConsent?: boolean; mediaServers?: boolean } = {}) {
  const h = await runtimeOutboxFixture(cleanup, 2, { ...(options.recordMediaConsent === undefined ? {} : { recordMediaConsent: options.recordMediaConsent }) }), tab = h.tab(), session = await tab.open(actor);
  await h.mode(session.fathom(), 2, options.mediaServers !== false);
  const media = encryptMedia(Uint8Array.of(1, 2, 3, 4), insecureSeededRng('actual-runtime-media-choice'));
  const saved = await session.fathom().save({ vaultOwner: session.profile.person, tierName: 'private', content: { type: 'entry', item: 'ec'.repeat(16), op: 'create',
    set: { date: '2026-10-26', mode: 'write', text: 'Actual Runtime encrypted media', media: [{ media_id: 'cd'.repeat(16), type: 'photo', mime: 'image/jpeg',
      size: 4, sha256: media.sha256Hex, key: media.keyHex }] } }, blobs: [{ sha256: media.sha256Hex, bytes: media.ciphertext }] });
  expect(saved.ok).toBe(true); if (!saved.ok) throw Error(JSON.stringify(saved));
  const candidate: DispatchCandidate = { key: { type: 'blob', ref: media.sha256Hex }, endpoint: MEDIA,
    order: { type: 'blob', ref: media.sha256Hex, endpoint: MEDIA, createdAt: h.clock.nowSeconds() } };
  return { h, tab, session, media, event: saved.event,
    async prepare() { const port = session.fathom().outbox(), view = await port.read(); return port.prepare(candidate, view.configuration.revision); } };
}
