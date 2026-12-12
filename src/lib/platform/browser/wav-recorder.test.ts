import { describe, expect, it } from 'vitest';
import { START_WAIT_MS, WavRecorder, type WavSource, type WavTimers } from './wav-recorder';

/** A source the test steers: blocks are pushed by hand, and `begin` / `end` settle when told to. */
function source(rate = 16_000, opts: { failBegin?: boolean } = {}) {
  const s = {
    onBlock: null as ((b: Float32Array) => void) | null,
    lost: null as (() => void) | null,
    ends: 0,
    beginGate: null as null | (() => void),
    tail: null as Float32Array | null,
  };
  const src: WavSource = {
    sampleRate: rate,
    onLost: (cb) => void (s.lost = cb),
    begin: (onBlock) => {
      s.onBlock = onBlock;
      if (opts.failBegin) return Promise.reject(new Error('no worklet'));
      return new Promise<void>((resolve) => void (s.beginGate = resolve));
    },
    end: async () => {
      s.ends++;
      if (s.tail) s.onBlock?.(s.tail); // the audio thread's last partial block
    },
  };
  return { s, src };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function collect(r: WavRecorder) {
  const out = { files: [] as Blob[], stops: 0, errors: 0 };
  r.ondataavailable = (e) => out.files.push(e.data);
  r.onstop = () => out.stops++;
  r.onerror = () => out.errors++;
  return out;
}

async function bytesOf(b: Blob): Promise<Uint8Array> {
  return new Uint8Array(await b.arrayBuffer());
}

describe('WAV recorder', () => {
  it('delivers one audio/wav file with a header that matches the samples, then stops', async () => {
    const { s, src } = source();
    const r = new WavRecorder(src);
    const out = collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(Float32Array.of(0, 0.5, -0.5));
    s.onBlock!(Float32Array.of(1));
    expect(r.keptBytes).toBe(8);
    r.stop();
    await flush();
    expect(out.files).toHaveLength(1);
    expect(out.stops).toBe(1);
    expect(r.mimeType).toBe('audio/wav');
    const file = out.files[0]!;
    expect(file.type).toBe('audio/wav');
    const bytes = await bytesOf(file);
    expect(bytes.length).toBe(44 + 8);
    const v = new DataView(bytes.buffer);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(36 + 8);
    expect(v.getUint32(24, true)).toBe(16_000);
    expect(v.getUint32(40, true)).toBe(8);
    expect([...new Int16Array(bytes.buffer, 44)]).toEqual([0, 16384, -16383, 32767]);
    expect(r.limitReached).toBe(false);
  });

  it("keeps the audio thread's last block (flushed when the recording ends) in the file", async () => {
    const { s, src } = source();
    s.tail = Float32Array.of(0.5, 0.5);
    const r = new WavRecorder(src);
    const out = collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(Float32Array.of(0.25));
    r.stop();
    await flush();
    expect(new DataView((await bytesOf(out.files[0]!)).buffer).getUint32(40, true)).toBe(6);
  });

  it('writes at 16 kHz from a 48 kHz context', async () => {
    const { s, src } = source(48_000);
    const r = new WavRecorder(src);
    const out = collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(new Float32Array(4800).fill(0.25));
    r.stop();
    await flush();
    const v = new DataView((await bytesOf(out.files[0]!)).buffer);
    expect(v.getUint32(24, true)).toBe(16_000);
    expect(v.getUint32(40, true)).toBe(1600 * 2);
    expect(r.rate).toBe(16_000);
  });

  it('stop() asked while the graph is still being built waits for it, and still delivers', async () => {
    const { s, src } = source();
    const r = new WavRecorder(src);
    const out = collect(r);
    r.start(1000);
    r.stop();
    expect(s.ends).toBe(0);
    s.beginGate!();
    await flush();
    expect(s.ends).toBe(1);
    expect(out.stops).toBe(1);
    expect(out.files).toHaveLength(0); // nothing was said: no file, only the stop (startRecording reports Empty)
  });

  it('stops once however often it is asked, and refuses to start twice or to stop before starting', async () => {
    const { s, src } = source();
    const r = new WavRecorder(src);
    const out = collect(r);
    expect(() => r.stop()).toThrow();
    r.start(1000);
    expect(() => r.start(1000)).toThrow();
    s.beginGate!();
    await flush();
    s.onBlock!(Float32Array.of(0.1));
    r.stop();
    r.stop();
    await flush();
    r.stop();
    expect(s.ends).toBe(1);
    expect(out.stops).toBe(1);
    expect(out.files).toHaveLength(1);
    s.onBlock!(Float32Array.of(0.1)); // a late block after the end is ignored
    expect(out.files).toHaveLength(1);
  });

  it('ends itself at the memory bound, keeping whole samples only, and says it hit the limit', async () => {
    const { s, src } = source();
    const r = new WavRecorder(src, 11); // 11 bytes of room: 5 whole samples
    const out = collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(new Float32Array(3).fill(0.5)); // 6 bytes
    expect(r.limitReached).toBe(false);
    s.onBlock!(new Float32Array(10).fill(0.5)); // would pass: 4 more bytes fit
    await flush();
    expect(r.limitReached).toBe(true);
    expect(r.keptBytes).toBe(10);
    expect(s.ends).toBe(1);
    expect(out.stops).toBe(1);
    const bytes = await bytesOf(out.files[0]!);
    expect(bytes.length).toBe(44 + 10);
    expect(new DataView(bytes.buffer).getUint32(40, true)).toBe(10);
    s.onBlock!(new Float32Array(100).fill(0.5)); // nothing more is kept
    expect(r.keptBytes).toBe(10);
  });

  it('a bound of exactly the data it gets does not count as hit', async () => {
    const { s, src } = source();
    const r = new WavRecorder(src, 6);
    collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(new Float32Array(3).fill(0.5));
    expect(r.limitReached).toBe(false);
    s.onBlock!(new Float32Array(1).fill(0.5));
    await flush();
    expect(r.limitReached).toBe(true);
  });

  it('when the audio is lost (tracks ended, engine stopped the context) it ends cleanly with what it has', async () => {
    const { s, src } = source();
    const r = new WavRecorder(src);
    const out = collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(Float32Array.of(0.1, 0.2));
    s.lost!();
    await flush();
    expect(s.ends).toBe(1);
    expect(out.stops).toBe(1);
    expect(out.files).toHaveLength(1);
    expect(out.errors).toBe(0);
  });

  it('a graph that cannot be built is an error, with no file and no stop', async () => {
    const { s, src } = source(16_000, { failBegin: true });
    const r = new WavRecorder(src);
    const out = collect(r);
    r.start(1000);
    await flush();
    expect(out.errors).toBe(1);
    expect(out.files).toHaveLength(0);
    expect(out.stops).toBe(0);
    expect(s.ends).toBe(1); // the audio device is let go
    expect(() => r.stop()).not.toThrow();
  });

  it('delivers nothing for a recording of pure digital silence (a muted microphone): startRecording then reports NothingRecorded', async () => {
    const { s, src } = source();
    const r = new WavRecorder(src);
    const out = collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(new Float32Array(16_000));
    r.stop();
    await flush();
    expect(out.files).toHaveLength(0);
    expect(out.stops).toBe(1);
    expect(out.errors).toBe(0);
    // One sample that is not zero is enough to keep it.
    const b = source();
    const rb = new WavRecorder(b.src);
    const outb = collect(rb);
    rb.start(1000);
    b.s.beginGate!();
    await flush();
    const block = new Float32Array(16_000);
    block[15_000] = 0.01;
    b.s.onBlock!(block);
    rb.stop();
    await flush();
    expect(outb.files).toHaveLength(1);
  });

  it('knows the exact length of what it kept', async () => {
    const { s, src } = source(48_000);
    const r = new WavRecorder(src);
    collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(new Float32Array(48_000 * 3).fill(0.1));
    expect(r.durationS).toBeCloseTo(3, 3);
  });

  it('says it was lost, not asked to stop, when its audio went away', async () => {
    const { s, src } = source();
    const r = new WavRecorder(src);
    collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    s.onBlock!(Float32Array.of(0.1, 0.2));
    expect(r.lost).toBe(false);
    s.lost!();
    expect(r.lost).toBe(true);
    // An ordinary stop first: a later loss report changes nothing.
    const b = source();
    const rb = new WavRecorder(b.src);
    collect(rb);
    rb.start(1000);
    b.s.beginGate!();
    await flush();
    b.s.onBlock!(Float32Array.of(0.1));
    rb.stop();
    b.s.lost!();
    expect(rb.lost).toBe(false);
  });
});

/** A clock the test moves by hand, for the start wait. */
function clock() {
  const w = { timers: [] as Array<{ fn: () => void; at: number; id: number }>, now: 0, next: 1, cleared: 0 };
  const timers: WavTimers = {
    setTimeout: (fn, ms) => {
      const id = w.next++;
      w.timers.push({ fn, at: w.now + ms, id });
      return id;
    },
    clearTimeout: (h) => {
      w.cleared++;
      w.timers = w.timers.filter((t) => t.id !== h);
    },
  };
  const advance = (ms: number): void => {
    w.now += ms;
    for (const t of w.timers.filter((x) => x.at <= w.now)) {
      w.timers = w.timers.filter((x) => x !== t);
      t.fn();
    }
  };
  return { w, timers, advance };
}

describe('WAV recorder: starting is bounded', () => {
  it('gives up when the graph never settles: the audio device is let go and the recording errors, so the microphone is released', async () => {
    const { s, src } = source();
    const c = clock();
    const r = new WavRecorder(src, undefined, c.timers);
    const out = collect(r);
    r.start(1000);
    r.stop(); // "I'm done" while it is still starting waits for the graph, and so is no way out
    await flush();
    c.advance(START_WAIT_MS - 1);
    await flush();
    expect(out.errors).toBe(0);
    c.advance(1);
    await flush();
    expect(out.errors).toBe(1);
    expect(s.ends).toBe(1);
    expect(out.files).toHaveLength(0);
    expect(out.stops).toBe(0);
    s.beginGate!(); // a late settle changes nothing
    await flush();
    expect(out.errors).toBe(1);
    expect(s.ends).toBe(1);
  });

  it('is no longer waiting once the first audio has come: the timer is cleared, and a long recording is not ended by it', async () => {
    const { s, src } = source();
    const c = clock();
    const r = new WavRecorder(src, undefined, c.timers);
    const out = collect(r);
    r.start(1000);
    s.beginGate!();
    await flush();
    expect(c.w.timers).toHaveLength(0);
    c.advance(10 * START_WAIT_MS);
    await flush();
    expect(out.errors).toBe(0);
    s.onBlock!(Float32Array.of(0.1));
    r.stop();
    await flush();
    expect(out.files).toHaveLength(1);
    expect(c.w.timers).toHaveLength(0);
  });

  it('clears the wait when the graph fails or the recording is stopped, and waits about five seconds', async () => {
    expect(START_WAIT_MS).toBe(5000);
    const failing = source(16_000, { failBegin: true });
    const c = clock();
    const r = new WavRecorder(failing.src, undefined, c.timers);
    const out = collect(r);
    r.start(1000);
    await flush();
    expect(out.errors).toBe(1);
    expect(c.w.timers).toHaveLength(0);
    c.advance(2 * START_WAIT_MS);
    await flush();
    expect(out.errors).toBe(1);
  });
});
