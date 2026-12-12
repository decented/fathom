import { describe, expect, it, vi } from 'vitest';
import { insecureSeededRng } from '../../core/ports';
import { MEDIA_LIMITS, MediaError, processFile, type MediaDeps } from './media';

const rejected = (mime: string, failure: unknown) => ({ name: 'TEST-private-provider-name', mime, size: 16, read: vi.fn(async (): Promise<Uint8Array> => { throw failure; }) });
function ports() {
  const decode = vi.fn(), encodeJpeg = vi.fn(), audio = vi.fn(), video = vi.fn();
  const deps: MediaDeps = { rng: insecureSeededRng('unreadable-media'), images: { decode, encodeJpeg }, inspector: { audio, video } };
  return { deps, decode, encodeJpeg, audio, video };
}

describe('selected media that the provider cannot read', () => {
  it.each(['image/png', 'audio/webm', 'video/webm'])('classifies %s read refusal before decoding or inspection without exposing provider details', async mime => {
    const p = ports(), source = rejected(mime, new DOMException('TEST-private-provider-details', 'NotReadableError'));
    const error = await processFile(source, p.deps).catch(error => error);
    expect(error).toBeInstanceOf(MediaError);
    expect(error).toMatchObject({ code: 'ReadFailed', detail: {} });
    expect(String(error)).not.toContain('TEST-private-provider');
    expect(source.read).toHaveBeenCalledTimes(1);
    for (const call of [p.decode, p.encodeJpeg, p.audio, p.video]) expect(call).not.toHaveBeenCalled();
  });

  it('keeps existing typed cancellation and limit refusals', async () => {
    for (const error of [new MediaError('Cancelled'), new MediaError('TooLarge', { limit: 3 })]) {
      await expect(processFile(rejected('image/png', error), ports().deps)).rejects.toBe(error);
    }
  });

  it('rejects an oversized selection without attempting its failing read', async () => {
    const source = { ...rejected('image/png', new Error('must not read')), size: MEDIA_LIMITS.photoOriginalBytes + 1 };
    await expect(processFile(source, ports().deps)).rejects.toMatchObject({ code: 'TooLarge' });
    expect(source.read).not.toHaveBeenCalled();
  });
});
