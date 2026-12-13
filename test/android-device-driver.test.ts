import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Phone } from './android-device/phone';

// No device or WebView required. In particular, never send a real adb command from this suite.
const execute = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: execute }));

type Mode = 'normal' | 'close-on-enable' | 'no-reply' | 'no-open' | 'close-on-action';
let modes: Mode[];
let sent: string[];
let driver: Phone;

class TestSocket {
  static readonly OPEN = 1;
  readonly mode = modes.shift() ?? 'normal';
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    if (this.mode !== 'no-open') queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(text: string): void {
    const { id, method } = JSON.parse(text) as { id: number; method: string };
    sent.push(method);
    if (this.mode === 'no-reply') return;
    queueMicrotask(() => {
      if (this.mode === 'close-on-enable' || (this.mode === 'close-on-action' && method === 'Runtime.evaluate')) this.close();
      else this.onmessage?.({ data: JSON.stringify({ id, result: {} }) });
    });
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
}

beforeEach(async () => {
  modes = [];
  sent = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.stubEnv('ANDROID_HOME', '/nonexistent-test-sdk');
  vi.stubEnv('ANDROID_SERIAL', 'virtual-device');
  vi.stubGlobal('WebSocket', TestSocket);
  vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => [{ type: 'page', url: 'https://localhost/', webSocketDebuggerUrl: 'ws://127.0.0.1:4000/' }] })));
  execute.mockReset().mockImplementation((_exe: string, args: string[]) => args.includes('pidof') ? '15' : '4000');
  const { Phone } = await import('./android-device/phone');
  driver = new Phone('unused');
});
afterEach(async () => {
  await driver.stop();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('Android test driver', () => {
  it.each(['close-on-enable', 'no-open', 'no-reply'] as const)('recovers before the first action if the initial connection fails (%s)', async (initial) => {
    modes = [initial, 'normal'];
    let attached = false;
    const ready = driver.attach().then(() => { attached = true; });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(attached).toBe(true);
    await ready;
    await driver.run('return true;');
    expect(sent.filter((s) => s === 'Runtime.evaluate')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends an outstanding action when the WebView closes, without sending it again', async () => {
    modes = ['close-on-action'];
    await driver.attach();
    const observed = vi.fn();
    const action = driver.run('return true;').catch(observed);
    await vi.advanceTimersByTimeAsync(100);
    expect(observed).toHaveBeenCalledOnce();
    expect(sent).toEqual(['Runtime.enable', 'Runtime.evaluate']);
    expect(vi.getTimerCount()).toBe(0);
    await action;
  });

  it('waits for a readable view hierarchy and taps only once', async () => {
    let dumps = 0;
    let taps = 0;
    execute.mockImplementation((_exe: string, args: string[]) => {
      if (args.includes('dump')) {
        if (++dumps === 1) throw new Error('The activity is still loading');
        return 'UI hierarchy dumped to: ' + args.at(-1);
      }
      if (args.includes('cat')) return '<node text="Restore" bounds="[10,0][70,30]"/>';
      if (args.includes('tap')) taps++;
      return '';
    });
    const result = driver.tap(/^Restore$/, 'Restore').then(() => true, () => false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(true);
    expect(dumps).toBe(2);
    expect(taps).toBe(1);
  });

  it('gives up if the replacement WebViews also disappear', async () => {
    modes = ['close-on-enable', 'close-on-enable', 'close-on-enable'];
    const attached = driver.attach().then(() => true, () => false);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await attached).toBe(false);
    expect(sent).toEqual(['Runtime.enable', 'Runtime.enable', 'Runtime.enable']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not use a stale screen dump if Android reports an error in its output', async () => {
    let dumps = 0;
    let reads = 0;
    const taps: string[][] = [];
    execute.mockImplementation((_exe: string, args: string[]) => {
      if (args.includes('dump')) {
        if (++dumps === 1) return 'ERROR: null root node returned';
        return 'UI hierarchy dumped to: ' + args.at(-1);
      }
      if (args.includes('cat')) {
        reads++;
        return dumps === 1
          ? '<node text="Restore" bounds="[0,0][10,10]"/>'
          : '<node text="Restore" bounds="[30,0][50,30]"/>';
      }
      if (args.includes('tap')) taps.push(args.slice(-2));
      return '';
    });
    const done = driver.tap(/^Restore$/, 'Restore');
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(reads).toBe(1);
    expect(taps).toEqual([['40', '15']]);
  });

  it('never repeats a tap when Android cannot confirm that it was sent', async () => {
    let taps = 0;
    execute.mockImplementation((_exe: string, args: string[]) => {
      if (args.includes('dump')) return 'UI hierarchy dumped to: ' + args.at(-1);
      if (args.includes('cat')) return '<node text="Save" bounds="[10,0][70,30]"/>';
      if (args.includes('tap')) { taps++; throw new Error('Delivery uncertain'); }
      return '';
    });
    await expect(driver.tap(/^Save$/, 'Save')).rejects.toThrow('Delivery uncertain');
    expect(taps).toBe(1);
  });

  it('only cleans up a screen dump that belongs to this driver', async () => {
    execute.mockImplementation((_exe: string, args: string[]) => {
      if (args.includes('dump')) return 'UI hierarchy dumped to: ' + args.at(-1);
      if (args.includes('cat')) return '<node text="Save" bounds="[10,0][70,30]"/>';
      return '';
    });
    await driver.stop();
    expect(execute).not.toHaveBeenCalled();
    await driver.tap(/^Save$/, 'Save');
    await driver.stop();
    const calls = execute.mock.calls.map((args) => args[1] as string[]);
    const file = calls.find((args) => args.includes('dump'))?.at(-1);
    expect(file).toMatch(/^\/data\/local\/tmp\/fathom-ui-[a-f0-9-]+\.xml$/);
    expect(calls.filter((args) => args.includes('rm')).map((args) => args.at(-1))).toEqual([file]);
  });
});
