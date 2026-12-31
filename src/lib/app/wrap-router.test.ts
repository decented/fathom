import { describe, expect, it, vi } from 'vitest';
import type { Fathom } from '../core';
import { routeDeviceWrap, routeIdentityWrap, type WrapDependency } from './wrap-router';

type R = Record<string, unknown>;
function core(answers: { record?: R; epoch?: R; root?: R }, records = ['1'.repeat(64)]) {
  let index = 0;
  const calls: string[] = [];
  const fathom = {
    snapshot: () => ({ ledger: { record: { eventId: records[Math.min(index++, records.length - 1)] } } }),
    acceptDeviceRecordEnvelope: vi.fn(async (_wire: string, options: { expectedRecord: string }) => { calls.push(`record ${options.expectedRecord.slice(0, 1)}`); return answers.record ?? { kind: 'refused', reason: 'unsupported-inner' }; }),
    acceptDeviceEpochEnvelope: vi.fn(async (_wire: string, options: { expectedRecord: string }) => { calls.push(`epoch ${options.expectedRecord.slice(0, 1)}`); return answers.epoch ?? { kind: 'refused', reason: 'unsupported-inner' }; }),
    acceptDeviceRootEnvelope: vi.fn(async () => { calls.push('root'); return answers.root ?? { ok: false, reason: 'invalid-envelope' }; }),
  } as unknown as Fathom;
  return { fathom, calls };
}
const signal = new AbortController().signal;

describe('the device gift-wrap router (spec 05 §6 receive)', () => {
  it('accepts a record envelope first and stops there', async () => {
    const h = core({ record: { kind: 'accepted', change: 'advanced', recordId: 'x' } });
    expect(await routeDeviceWrap(h.fathom, 'wire', signal)).toEqual({ kind: 'done', as: 'record' });
    expect(h.calls).toEqual(['record 1']);
  });

  it('tries the epoch receiver with the record as it stands after the first try', async () => {
    const h = core({ epoch: { kind: 'accepted', added: 2, refold: 'ready' } }, ['1'.repeat(64), '2'.repeat(64)]);
    expect(await routeDeviceWrap(h.fathom, 'wire', signal)).toEqual({ kind: 'done', as: 'epoch' });
    expect(h.calls).toEqual(['record 1', 'epoch 2']);
  });

  it('then a device root delivery, then the device-setup hook', async () => {
    // The epoch opener reads a root delivery's 4462 and refuses its `type: "root"` body as another scope: the root receiver gets it.
    const root = core({ epoch: { kind: 'refused', reason: 'unsupported-scope' }, root: { ok: true, vaultId: 'v', rootFp: 'f' } });
    expect(await routeDeviceWrap(root.fathom, 'wire', signal)).toEqual({ kind: 'done', as: 'root' });
    expect(root.calls).toEqual(['record 1', 'epoch 1', 'root']);
    const setup = core({}), hook = vi.fn(async () => true);
    expect(await routeDeviceWrap(setup.fathom, 'wire', signal, hook)).toEqual({ kind: 'done', as: 'setup' });
    expect(hook).toHaveBeenCalledWith('wire', signal);
    expect(await routeDeviceWrap(core({}).fathom, 'wire', signal)).toEqual({ kind: 'done', as: 'none' });
  });

  it.each([
    ['a record waiting for its predecessor', { record: { kind: 'held', reason: 'missing-record' } }, 'record'],
    ['an epoch delivery waiting for its proof', { epoch: { kind: 'held', reason: 'missing-proof' } }, 'epoch'],
    ['an epoch delivery from a device not bound here yet', { epoch: { kind: 'refused', reason: 'sender-not-bound' } }, 'epoch'],
    ['a root delivery before the config that names its root', { root: { ok: false, reason: 'not-current' } }, 'root'],
    ['a busy session', { record: { kind: 'refused', reason: 'busy' } }, 'busy'],
    ['an epoch delivery this device is too full to judge', { epoch: { kind: 'refused', reason: 'store-too-large' } }, 'too-large'],
    ['a cancelled epoch acceptance', { epoch: { kind: 'refused', reason: 'cancelled' } }, 'busy'],
  ])('keeps %s for another try', async (_name, answers, as) => {
    expect(await routeDeviceWrap(core(answers as never).fathom, 'wire', signal)).toEqual({ kind: 'retry', as });
  });

  it.each([
    ['a record wrap that is not for this device', { record: { kind: 'refused', reason: 'not-addressed-to-device' } }],
    ['an epoch delivery too large itself', { epoch: { kind: 'refused', reason: 'scope-too-large' } }],
    ['a barred epoch delivery', { epoch: { kind: 'refused', reason: 'barred' } }],
    ['a root from a device that holds no root of the vault', { root: { ok: false, reason: 'sender-not-a-root-holder' } }],
    // A signer-only profile (02 §3) keeps no tier key and no root: refused and dropped, never kept for a retry.
    ['an epoch delivery to a signer-only device', { epoch: { kind: 'refused', reason: 'signer-only' } }],
    ['a root delivery to a signer-only device', { root: { ok: false, reason: 'signer-only' } }],
  ])('drops %s for good', async (_name, answers) => {
    expect(await routeDeviceWrap(core(answers as never).fathom, 'wire', signal)).toEqual({ kind: 'done', as: 'none' });
  });
});

describe('the identity gift-wrap router (spec 05 §6, 06 §5)', () => {
  const token = Object.freeze({}) as never;
  const identity = (answer: R) => ({ snapshot: () => ({ ledger: { record: { eventId: '1'.repeat(64) } } }), acceptIdentityWrap: vi.fn(async () => answer) } as unknown as Fathom);
  const about = { vaultId: 'v'.repeat(32), rootFp: 'f'.repeat(64) }, from = 'd'.repeat(64);
  const lock = { ...about, from }, helloOf = { ...about, n: 2, from };
  const hello = { kind: 'root-hello', verdict: { ok: true, vaultId: 'v'.repeat(32), rootFp: 'f'.repeat(64), n: 2 }, hello: helloOf };
  const record = { on: 'record' }, root = { on: 'root', ...about }, vault = { on: 'vault', vaultId: about.vaultId }, sender = { on: 'sender', device: from, vaultId: about.vaultId };

  it.each([
    ['an accepted record', { kind: 'record', result: { kind: 'accepted', change: 'advanced', recordId: 'x' } }, { kind: 'done', as: 'record' }],
    ['a record waiting for its predecessor', { kind: 'record', result: { kind: 'held', reason: 'missing-record' } }, { kind: 'retry', as: 'record', on: record }],
    ['an installed root lock', { kind: 'root', result: { ok: true, vaultId: 'v', rootFp: 'f' }, lock }, { kind: 'done', as: 'root' }],
    ['a root before the config naming it', { kind: 'root', result: { ok: false, reason: 'not-current' }, lock }, { kind: 'retry', as: 'root', on: root }],
    // Spec 05 §6: every judged refusal of a root lock can change (a binding or the record entry may still arrive), so it is a counted retry, never settled at once.
    ['a root from a device not (yet) bound to a root holder', { kind: 'root', result: { ok: false, reason: 'sender-not-a-root-holder' }, lock }, { kind: 'retry', as: 'root', on: sender }],
    ['a root while this device is not (yet) bound', { kind: 'root', result: { ok: false, reason: 'not-for-this-device' }, lock }, { kind: 'retry', as: 'root', on: record }],
    ['a root for a person not (yet) a root holder', { kind: 'root', result: { ok: false, reason: 'not-a-root-holder' }, lock }, { kind: 'retry', as: 'root', on: vault }],
    ['a root for a vault the record does not list (yet)', { kind: 'root', result: { ok: false, reason: 'unknown-vault' }, lock }, { kind: 'retry', as: 'root', on: vault }],
    ['a root lock that does not open as one', { kind: 'root', result: { ok: false, reason: 'invalid-envelope' }, lock }, { kind: 'done', as: 'none' }],
    ['a root lock to a signer-only device (discarded, never parked)', { kind: 'root', result: { ok: false, reason: 'signer-only' }, lock }, { kind: 'done', as: 'none' }],
    ['a hello to a guardian who does not manage', { kind: 'root-hello', verdict: { ok: false, reason: 'not-managing' }, hello: helloOf }, { kind: 'done', as: 'root-hello' }],
    ['a hello whose sender is not bound yet', { kind: 'root-hello', verdict: { ok: false, reason: 'sender-not-a-root-holder' }, hello: helloOf }, { kind: 'retry', as: 'root-hello', on: sender }],
    ['a root from a device the record does not list (yet)', { kind: 'root', result: { ok: false, reason: 'sender-not-listed' }, lock }, { kind: 'retry', as: 'root', on: record }],
    ['a hello from a device the record does not list (yet)', { kind: 'root-hello', verdict: { ok: false, reason: 'sender-not-listed' }, hello: helloOf }, { kind: 'retry', as: 'root-hello', on: record }],
    ['a hello before the successor note naming its root', { kind: 'root-hello', verdict: { ok: false, reason: 'root-not-named' }, hello: helloOf }, { kind: 'retry', as: 'root-hello', on: root }],
    ['a hello before its root\'s lock', { kind: 'root-hello', verdict: { ok: false, reason: 'root-not-held' }, hello: helloOf }, { kind: 'retry', as: 'root-hello', on: root, waiting: 'root-not-held' }],
    ['a hello no newer than the record', { kind: 'root-hello', verdict: { ok: false, reason: 'not-newer' }, hello: helloOf }, { kind: 'done', as: 'root-hello' }],
    ['a hello with a number no root can have', { kind: 'root-hello', verdict: { ok: false, reason: 'too-high' }, hello: helloOf }, { kind: 'done', as: 'root-hello' }],
    ['a kind not handled', { kind: 'none' }, { kind: 'done', as: 'none' }],
    ['a busy session', { kind: 'busy' }, { kind: 'retry', as: 'busy' }],
  ])('routes %s', async (_name, answer, route) => {
    expect(await routeIdentityWrap(identity(answer), token, signal)).toEqual(route);
  });

  it('hands a judged root hello to the managing guardian\'s record flow; a signer that does not sign stops the pass', async () => {
    const rootHello = vi.fn(async () => 'done' as const);
    expect(await routeIdentityWrap(identity(hello), token, signal, { rootHello })).toEqual({ kind: 'done', as: 'root-hello' });
    expect(rootHello).toHaveBeenCalledWith({ vaultId: 'v'.repeat(32), rootFp: 'f'.repeat(64), n: 2 }, signal);
    expect(await routeIdentityWrap(identity(hello), token, signal, { rootHello: async () => 'signer' })).toEqual({ kind: 'stop' });
    expect(await routeIdentityWrap(identity(hello), token, signal, { rootHello: async () => 'retry' })).toEqual({ kind: 'retry', as: 'root-hello', on: record });
    // One refused for its number is settled without being acted on, and only then is what was begun for it dropped; a drop that fails changes nothing.
    const at = { rootHello: vi.fn(async () => 'done' as const), dropRootHello: vi.fn(async () => { throw new Error('store'); }) }, refused = (reason: string) => identity({ kind: 'root-hello', verdict: { ok: false, reason }, hello: helloOf });
    expect(await routeIdentityWrap(refused('not-newer'), token, signal, at)).toEqual({ kind: 'done', as: 'root-hello' }); expect(at.dropRootHello).not.toHaveBeenCalled();
    expect(await routeIdentityWrap(refused('too-high'), token, signal, at)).toEqual({ kind: 'done', as: 'root-hello' }); expect(at.dropRootHello).toHaveBeenCalledTimes(1); expect(at.rootHello).not.toHaveBeenCalled();
    expect(await routeIdentityWrap(identity(hello), token, signal)).toEqual({ kind: 'retry', as: 'root-hello', on: record });
  });

  it('puts nothing to the managing guardian for a device the record doesn\'t list, and lays its hello aside, until the device is listed, once they have said no to it', async () => {
    const rootHello = vi.fn(async () => 'done' as const), unlisted = { kind: 'root-hello', verdict: { ok: false, reason: 'sender-not-listed' }, hello: helloOf }, no = new Set<string>();
    const hooks = { rootHello, declined: (device: string) => no.has(device) };
    no.add('e'.repeat(64)); // someone else's device
    expect(await routeIdentityWrap(identity(unlisted), token, signal, hooks)).toEqual({ kind: 'retry', as: 'root-hello', on: record });
    no.add(from);
    expect(await routeIdentityWrap(identity(unlisted), token, signal, hooks)).toEqual({ kind: 'retry', as: 'root-hello', on: { on: 'listed', device: from }, aside: true });
    expect(rootHello).not.toHaveBeenCalled();
    // A root lock from it is no question to anyone: it stays, in case the device is listed after all.
    expect(await routeIdentityWrap(identity({ kind: 'root', result: { ok: false, reason: 'sender-not-listed' }, lock }), token, signal, hooks)).toEqual({ kind: 'retry', as: 'root', on: record });
  });

  it('offers a device setup hello to the setup hook (task 6)', async () => {
    const setup = vi.fn(async (): Promise<'done' | 'none' | 'signer' | { on: WrapDependency }> => 'done');
    expect(await routeIdentityWrap(identity({ kind: 'setup', inner: '{}', from: 'd' }), token, signal, { setup })).toEqual({ kind: 'done', as: 'setup' });
    expect(setup).toHaveBeenCalledWith('{}', 'd', signal);
    expect(await routeIdentityWrap(identity({ kind: 'setup', inner: '{}', from: 'd' }), token, signal)).toEqual({ kind: 'done', as: 'none' });
    setup.mockResolvedValueOnce('none');
    expect(await routeIdentityWrap(identity({ kind: 'setup', inner: '{}', from: 'd' }), token, signal, { setup })).toEqual({ kind: 'done', as: 'none' });
    setup.mockResolvedValueOnce('signer');
    expect(await routeIdentityWrap(identity({ kind: 'setup', inner: '{}', from: 'd' }), token, signal, { setup })).toEqual({ kind: 'stop' });
    // A `devices` hello before the new device's binding arrived: a counted retry that waits on that binding.
    setup.mockResolvedValueOnce({ on: { on: 'sender', device: 'e', vaultId: 'v' } });
    expect(await routeIdentityWrap(identity({ kind: 'setup', inner: '{}', from: 'd' }), token, signal, { setup }))
      .toEqual({ kind: 'retry', as: 'setup', on: { on: 'sender', device: 'e', vaultId: 'v' } });
  });
});
