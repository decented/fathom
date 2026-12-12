import { expect, it } from 'vitest';
import { createDeviceSetupSource } from './device-setup-source.svelte';
import { sourceCarriesOn } from './source-carries-on';

// The real controller, with effects run as soon as a new state shows, which is before its command counts as finished.
async function run(wraps: number, stuckAfter = Infinity) {
  let left = wraps, stages = 0, sends = 0, busyAnswers = 0, stalled = false, failed = false;
  const core = {
    inspectDeviceSetupSourcePreparations: async () => ({ kind: 'preparations', items: [reference] }),
    stageDeviceSetupSource: async () => { stages++; if (stages <= stuckAfter) left = Math.max(0, left - 32); await Promise.resolve(); return { kind: 'staged', pending: left }; },
  };
  const reference = { fact: 'f'.repeat(64), device: 'd'.repeat(64) };
  const controller = createDeviceSetupSource(core as never, { nowSeconds: () => 100 });
  await controller.inspect(); await controller.settled(); controller.select(reference as never);
  const carryOn = sourceCarriesOn({
    settled: () => controller.settled(),
    pending: () => { const now = controller.state; return now.phase === 'bound' && now.staged ? now.staged.pending : null; },
    prepare: async () => { const result = await controller.stage(); if (result.kind === 'refused' && result.reason === 'busy') busyAnswers++; },
    send: () => { sends++; }, canSend: () => true,
    stalled() { stalled = true; }, failed() { failed = true; },
  });
  await controller.stage();
  for (let i = 0; i < 2000 && !stalled; i++) { const now = controller.state; carryOn.step(now.phase === 'bound' ? now.staged : null); await Promise.resolve(); }
  return { get stages() { return stages; }, sends, busyAnswers, stalled, failed, carryOn, controller };
}

it('past one batch it prepares and sends by itself, with no press and no busy answer', async () => {
  expect(await run(100)).toMatchObject({ stages: 4, sends: 1, busyAnswers: 0, stalled: false, failed: false });
  expect(await run(10)).toMatchObject({ stages: 1, sends: 1, busyAnswers: 0, stalled: false });
});
it('stops and offers the button when preparation stops moving, and carries on after the press', async () => {
  const stuck = await run(100, 2);
  expect(stuck).toMatchObject({ sends: 0, stalled: true });
  const before = stuck.stages; stuck.carryOn.again(); await stuck.controller.settled(); await new Promise(resolve => setTimeout(resolve, 0));
  expect(stuck.stages).toBeGreaterThan(before);
});
