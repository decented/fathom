import { afterEach, expect, it, vi } from 'vitest';
import { createPhysicalRetirement } from './physical-retirement';
import { bindPrivateSetupController } from './private-setup-controller.svelte';
import type { SetupRootMode } from './setup-lifecycle';
const release: (() => void)[] = [];
afterEach(() => { for (const unblock of release.splice(0)) unblock(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const outcome = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function fixture() {
  const resources = createPhysicalRetirement(); let mode: SetupRootMode = 'target'; const sdk = vi.fn();
  const raw = Object.freeze({ state: Object.freeze({ phase: 'pending', words: ['private'], qr: {}, uri: 'private', dialogue: {} }), start: vi.fn((options: { value: string }) => options.value), close: vi.fn(async () => {}) });
  const view = bindPrivateSetupController(raw, { kind: 'target', mode: () => mode, resources, checkSignerRetirement: sdk }); return { raw, view, resources, sdk, setMode: (value: SetupRootMode) => { mode = value; } };
}
it('guards a private Retry before caller option or controller method getters', () => {
  const h = fixture(), getter = vi.fn(() => 'unexpected'), options = { get value(): string { return getter(); } }; h.setMode('ordinary'); expect(() => h.view.start(options)).toThrowError(); expect(getter).not.toHaveBeenCalled(); expect(h.raw.start).not.toHaveBeenCalled();
});
it('a frozen private controller retains its actual receiver through the separate view', async () => {
  const h = fixture(); expect(Object.isFrozen(h.view)).toBe(true); expect(h.view.start({ value: 'actual' })).toBe('actual'); expect(h.raw.start).toHaveBeenCalledTimes(1); await h.view.close();
});
it('close publishes one actual owner before a reentrant cleanup getter', async () => {
  const resources = createPhysicalRetirement(), actual = vi.fn(async () => {}); let view!: { close(): Promise<void> };
  const raw = Object.freeze({ get close() { expect(view.close()).toBe(view.close()); return actual; } });
  view = bindPrivateSetupController(raw, { kind: 'target', mode: () => 'target', resources, checkSignerRetirement() {} }); const close = view.close(); expect(view.close()).toBe(close); await close; expect(actual).toHaveBeenCalledTimes(1); await resources.drain();
});
it('closing hides words and QR synchronously while actual cleanup remains owned', async () => {
  const h = fixture(), gate = deferred<void>(); release.push(() => gate.resolve()); h.raw.close.mockImplementation(() => gate.promise);
  let retired = false; const close = h.view.close().then(() => { retired = true; }); expect(h.view.state).toMatchObject({ phase: 'closing', words: null, qr: null, uri: null, dialogue: null });
  await tick(); expect(retired).toBe(false); gate.resolve(); await close; expect(h.view.state.phase).toBe('closed');
});
it.each([false, null, 0])('a physically settled private SDK failure %s holds Retry before actual dispatch', async cause => {
  const h = fixture(); h.sdk.mockImplementation(() => { throw cause; }); expect(() => h.view.start({ value: 'unused' })).toThrow(); expect(h.raw.start).not.toHaveBeenCalled();
  expect(await outcome(h.view.close())).toEqual({ error: cause }); expect(await outcome(h.resources.drain())).toEqual({ error: cause });
});
it('a controller remains stale after a later private mode matches its former ceremony', async () => {
  const h = fixture(); await h.view.close(); h.setMode('ordinary'); h.setMode('target'); expect(() => h.view.start({ value: 'unused' })).toThrowError(); expect(h.raw.start).not.toHaveBeenCalled();
});

it.each(['inspect', 'select', 'packet'] as const)('private source %s is fenced before method and selection getters', command => {
  const resources = createPhysicalRetirement(), method = vi.fn(), getter = vi.fn(() => method), fact = vi.fn(() => 'unused');
  const raw = Object.freeze({ get [command]() { return getter(); }, close: async () => {} });
  const view = bindPrivateSetupController(raw, { kind: 'source', mode: () => 'ordinary', resources, checkSignerRetirement() {} }) as unknown as Record<typeof command, (reference: unknown) => unknown>;
  expect(() => view[command]({ get fact() { return fact(); } })).toThrowError(); expect(getter).not.toHaveBeenCalled(); expect(method).not.toHaveBeenCalled(); expect(fact).not.toHaveBeenCalled();
});

it('private target preparation is fenced before method and caller reference getters',()=>{
  const resources=createPhysicalRetirement(), method=vi.fn(), getter=vi.fn(()=>method), profile=vi.fn(()=>'unused');
  const raw=Object.freeze({ get prepare(){return getter();},close:async()=>{} });
  const view=bindPrivateSetupController(raw,{ kind:'target',mode:()=> 'ordinary',resources,checkSignerRetirement(){} });
  expect(()=>view.prepare({ get profile(){return profile();} })).toThrowError();
  expect(getter).not.toHaveBeenCalled();expect(method).not.toHaveBeenCalled();expect(profile).not.toHaveBeenCalled();
});

it('private target hello is fenced before the method and caller signal getters', () => {
  const resources = createPhysicalRetirement(), method = vi.fn(), getter = vi.fn(() => method), signal = vi.fn();
  const raw = Object.freeze({ get hello() { return getter(); }, close: async () => {} });
  const view = bindPrivateSetupController(raw, { kind: 'target', mode: () => 'ordinary', resources, checkSignerRetirement() {} });
  expect(() => view.hello({ get signal() { return signal(); } })).toThrowError(); expect(getter).not.toHaveBeenCalled(); expect(method).not.toHaveBeenCalled(); expect(signal).not.toHaveBeenCalled();
});

it('private target transfer is fenced before method and caller signal getters', () => {
  const resources = createPhysicalRetirement(), getter = vi.fn(() => vi.fn()), signal = vi.fn();
  const raw = Object.freeze({ get transferHello() { return getter(); },close: async () => {} });
  const view = bindPrivateSetupController(raw,{ kind: 'target',mode: () => 'ordinary',resources,checkSignerRetirement() {} });
  expect(() => view.transferHello({ get signal() { return signal(); } })).toThrowError(); expect(getter).not.toHaveBeenCalled(); expect(signal).not.toHaveBeenCalled();
});

it('private source delivery is fenced before its method and caller signal getters', () => {
  const resources = createPhysicalRetirement(), method = vi.fn(), getter = vi.fn(() => method), signal = vi.fn();
  const raw = Object.freeze({ get send() { return getter(); }, close: async () => {} });
  const view = bindPrivateSetupController(raw, { kind: 'source', mode: () => 'ordinary', resources, checkSignerRetirement() {} });
  expect(() => view.send({ get signal() { return signal(); } })).toThrowError(); expect(getter).not.toHaveBeenCalled(); expect(method).not.toHaveBeenCalled(); expect(signal).not.toHaveBeenCalled();
});
