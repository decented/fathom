import { expect, it, vi } from 'vitest';
import type { ProfileSession } from '../../app/runtime';
import { createOrdinarySessions } from './ordinary-bindings';
import { createPhysicalRetirement } from './physical-retirement';
import { createSetupLifecycle } from './setup-lifecycle';

for (const mode of ['source', 'target'] as const) it.each(['captured', 'looked-up'] as const)(`fences %s missing-fact fetch before its getter during ${mode}`, async use => {
  const resources = createPhysicalRetirement(), work = createPhysicalRetirement(), life = createSetupLifecycle({ resources, work, stopOrdinary: async () => {}, retireSigners: async () => {}, renewOrdinary() {} });
  const command = vi.fn(() => ({ result: Promise.resolve({ kind: 'refused', reason: 'closed' }), settled: Promise.resolve(), cancel() {} }));
  const raw = { fetchMissingFacts: command } as unknown as ProfileSession, session = createOrdinarySessions(life, resources)(raw, life.epoch()), captured = session.fetchMissingFacts;
  const getter = vi.fn(() => command); Object.defineProperty(raw, 'fetchMissingFacts', { get: getter });
  const permission = { discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true } as const;
  const entry = mode === 'source' ? life.source(() => ({ close() {} })) : life.target(() => ({ close() {} }));
  try { await entry.ready; expect(() => use === 'captured' ? captured(permission) : session.fetchMissingFacts(permission)).toThrow(); expect(getter).not.toHaveBeenCalled(); expect(command).not.toHaveBeenCalled(); }
  finally { await entry.close(); }
  if (mode === 'target') { expect(() => captured(permission)).toThrow(); expect(getter).not.toHaveBeenCalled(); }
  else { session.fetchMissingFacts(permission); expect(getter).toHaveBeenCalledTimes(1); expect(command).toHaveBeenCalledOnce(); }
});
