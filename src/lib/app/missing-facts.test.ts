import { expect, it } from 'vitest';
import { captureMissingFactFetchPermission, captureMissingFactNeedDelta } from './missing-facts';

const approved = () => ({ discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true });
it('accepts exactly two own literal permissions, independently from comparison-only acknowledgement', () => {
  expect(captureMissingFactFetchPermission(approved(), () => true)).toBe(true);
  expect(captureMissingFactFetchPermission({ receiveMissingFactCiphertext: true, discloseHeldFactIdsAndTimes: true }, () => true)).toBe(true);
});
it.each([undefined, null, false, true, [], {}, { discloseHeldFactIdsAndTimes: true }, { receiveMissingFactCiphertext: true }, { ...approved(), receiveMissingFactCiphertext: 1 }, { ...approved(), endpoint: 'wss://relay.example' }, Object.create(approved()), { ...approved(), [Symbol('extra')]: true }])('refuses missing, inherited, nonliteral or widened fetch permission %j', input => {
  expect(captureMissingFactFetchPermission(input, () => true)).toBe(false);
});
it('rechecks admission after the first permission getter before reading the second', () => {
  let live = true, later = 0;
  const input = { get discloseHeldFactIdsAndTimes() { live = false; return true; }, get receiveMissingFactCiphertext() { later++; return true; } };
  expect(captureMissingFactFetchPermission(input, () => live)).toBe(false); expect(later).toBe(0);
});
it('does not reflect an already retired permission object or inspect a later getter after refusal', () => {
  const input = new Proxy(approved(), { ownKeys() { expect.fail('retired input reflected'); } });
  expect(captureMissingFactFetchPermission(input, () => false)).toBe(false);
  expect(captureMissingFactFetchPermission({ discloseHeldFactIdsAndTimes: false, get receiveMissingFactCiphertext() { return expect.fail('later permission read'); } }, () => true)).toBe(false);
});
it('owns the union of earlier and later need deltas without invoking an input iterator', () => {
  const previous = Object.freeze(['e1'.repeat(32)]), delta = ['e2'.repeat(32), 'e1'.repeat(32)]; delta[Symbol.iterator] = () => expect.fail('caller need iterator');
  const result = captureMissingFactNeedDelta(delta, previous, () => true); expect(result).toEqual({ kind: 'ready', ids: ['e1'.repeat(32), 'e2'.repeat(32)] });
  if (result.kind !== 'ready') throw Error('fixture'); delta[0] = 'e3'.repeat(32); expect(result.ids).toEqual(['e1'.repeat(32), 'e2'.repeat(32)]); expect(Object.isFrozen(result.ids)).toBe(true); expect(previous).toEqual(['e1'.repeat(32)]);
});
it('bounds the total union without replacing previous observations or returning a prefix', () => {
  const previous = Object.freeze(Array.from({ length: 256 }, (_, index) => index.toString(16).padStart(64, '0')));
  expect(captureMissingFactNeedDelta(['ff'.repeat(32)], previous, () => true)).toEqual({ kind: 'refused', reason: 'scope-too-large' }); expect(previous).toHaveLength(256);
  expect(captureMissingFactNeedDelta([previous[0]!], previous, () => true)).toEqual({ kind: 'ready', ids: previous });
  expect(captureMissingFactNeedDelta(Array(257).fill(previous[0]), [], () => true)).toEqual({ kind: 'refused', reason: 'scope-too-large' });
});
it.each([null, {}, Array(1), ['e'.repeat(63)], ['E'.repeat(64)], [false]])('refuses malformed need delta %j without mutating earlier observations', delta => {
  const previous = Object.freeze(['e1'.repeat(32)]); expect(captureMissingFactNeedDelta(delta, previous, () => true)).toEqual({ kind: 'refused', reason: 'invalid-input' }); expect(previous).toEqual(['e1'.repeat(32)]);
});
it('accepts an empty delta and checks retirement after indexed reflection before any later read', () => {
  expect(captureMissingFactNeedDelta([], ['e1'.repeat(32)], () => true)).toEqual({ kind: 'ready', ids: ['e1'.repeat(32)] });
  let current = true, later = 0; const delta = ['e1'.repeat(32), 'e2'.repeat(32)]; Object.defineProperty(delta, '0', { get() { current = false; return 'e1'.repeat(32); } }); Object.defineProperty(delta, '1', { get() { later++; return 'e2'.repeat(32); } });
  expect(captureMissingFactNeedDelta(delta, [], () => current)).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(later).toBe(0);
});
