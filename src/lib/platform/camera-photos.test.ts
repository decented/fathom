import { afterEach, describe, expect, it, vi } from 'vitest';

const clear = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./android/camera', () => ({ androidCamera: () => ({ clear }) }));
import { clearCameraPhotos, readCameraPhoto } from './camera-photos';

afterEach(() => { vi.unstubAllEnvs(); clear.mockReset(); clear.mockImplementation(async () => undefined); });

/** A photo as the camera left it: its bytes come from the disk when they are read, and are gone once the original is deleted. */
function original(size = 3) {
  const order: string[] = [];
  const file = new File([new Uint8Array(size).fill(7)], 'photo-1.jpg', { type: 'image/jpeg' });
  const read = file.arrayBuffer.bind(file);
  file.arrayBuffer = async () => { order.push('read'); return read(); };
  clear.mockImplementation(async () => { order.push('clear'); file.arrayBuffer = () => Promise.reject(new DOMException('gone', 'NotFoundError')); return undefined; });
  return { file, order };
}

describe('the original of a photo taken with the camera', () => {
  it('is deleted on Android once it has been read, and the page keeps a copy in memory', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android');
    const { file, order } = original();
    const kept = await readCameraPhoto(file, 10);
    expect(order).toEqual(['read', 'clear']);
    expect([kept.name, kept.type, kept.size]).toEqual(['photo-1.jpg', 'image/jpeg', 3]);
    expect(new Uint8Array(await kept.arrayBuffer())).toEqual(new Uint8Array([7, 7, 7]));
  });
  it('is deleted after a failed read, and unread when it is over the limit', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android');
    const broken = original(), failure = new DOMException('unreadable', 'NotReadableError');
    broken.file.arrayBuffer = () => Promise.reject(failure);
    await expect(readCameraPhoto(broken.file, 10)).rejects.toBe(failure);
    expect(broken.order).toEqual(['clear']);
    const large = original(11);
    expect((await readCameraPhoto(large.file, 10)).size).toBe(11);
    expect(large.order).toEqual(['clear']);
  });
  it('a clean-up that fails is left to the sweep at the next start', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android');
    clear.mockRejectedValue(new Error('no plugin'));
    await expect(clearCameraPhotos()).resolves.toBeUndefined();
    expect(clear).toHaveBeenCalledTimes(1);
  });
  it('on the web and the desktop there is no copy to delete, and the file is passed on as it is', async () => {
    for (const target of ['web', 'desktop']) {
      vi.stubEnv('VITE_FATHOM_TARGET', target);
      const file = new File(['x'], 'poster.png', { type: 'image/png' });
      expect(await readCameraPhoto(file, 10)).toBe(file);
      await clearCameraPhotos();
    }
    expect(clear).not.toHaveBeenCalled();
  });
});
