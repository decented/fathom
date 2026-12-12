import { describe, expect, it, vi } from 'vitest';
import { copyRecorder, type CopyOrigin } from './copy-origin';

const origin: CopyOrigin = {
  source: { follow: 'f1', address: `31922:${'a'.repeat(64)}:walk`, seenId: 'b'.repeat(64), seenCreatedAt: 77 },
  existing: { owner: 'fam', id: 'ev1' },
};

describe('what a capture review records once it is saved', () => {
  it('writes the copy link only for the origin the review was built with', async () => {
    const write = vi.fn(async () => true);
    const saved = copyRecorder(origin, write, () => 1234)!;
    await saved('fam', 'ev1');
    expect(write).toHaveBeenCalledWith({ owner: 'fam', event: 'ev1', follow: 'f1', address: origin.source.address, seenId: origin.source.seenId, seenCreatedAt: 77, seenAt: 1234 });
  });

  it('a review built from a share, a paste or a file has no origin, so it records nothing', () => {
    expect(copyRecorder(null, vi.fn())).toBeUndefined();
  });

  it('is fixed when the review is built: a later change of the screen\'s origin cannot redirect it', async () => {
    const write = vi.fn(async () => true);
    let screen: CopyOrigin | null = origin;
    const saved = copyRecorder(screen, write, () => 1)!;
    screen = null; // new input arrived
    await saved('fam', 'ev9');
    expect(write).toHaveBeenCalledTimes(1);
    expect(screen).toBeNull();
    expect(write.mock.calls[0]).toEqual([expect.objectContaining({ follow: 'f1', event: 'ev9' })]);
  });

  it('carries the source hash and end into the link, and tags the saved copy with its source key before the link is written', async () => {
    const order: string[] = [];
    const write = vi.fn(async () => { order.push('link'); return true; });
    const tag = vi.fn(async () => { order.push('tag'); });
    const tagged: CopyOrigin = { ...origin, source: { ...origin.source, key: '0f'.repeat(16), hash: 'c'.repeat(64), endsAt: 99 } };
    await copyRecorder(tagged, write, () => 5, tag)!('fam', 'ev1');
    expect(tag).toHaveBeenCalledWith('fam', 'ev1', '0f'.repeat(16));
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ sourceHash: 'c'.repeat(64), endsAt: 99, seenAt: 5 }));
    expect(order).toEqual(['tag', 'link']);
  });

  it('a failed tag never stops the link being written', async () => {
    const write = vi.fn(async () => true);
    const tagged: CopyOrigin = { ...origin, source: { ...origin.source, key: '0f'.repeat(16) } };
    await copyRecorder(tagged, write, () => 5, async () => { throw new Error('refused'); })!('fam', 'ev1');
    expect(write).toHaveBeenCalledTimes(1);
  });
});
