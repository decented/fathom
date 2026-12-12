import { expect, it, vi } from 'vitest';
import { captureDeviceSetupIngressBatch } from './device-setup-ingress-batch';

it('captures immutable original occurrences before caller arrays can change', () => {
  const input = ['one', 'one', 'two'], batch = captureDeviceSetupIngressBatch(input, () => {});
  input[0] = 'changed'; input.push('late');
  expect(batch).toEqual({ wires: ['one', 'one', 'two'], bytes: 9 });
  expect(Object.isFrozen(batch)).toBe(true); expect(Object.isFrozen(batch.wires)).toBe(true);
});
it('counts actual UTF8 bytes including every duplicate occurrence', () => {
  expect(captureDeviceSetupIngressBatch(['é🙂', 'é🙂'], () => {}).bytes).toBe(12);
});
it('rejects array accessors without invoking caller getters', () => {
  const input = ['wire'], get = vi.fn(() => 'wire'); Object.defineProperty(input, '0', { enumerable: true, get });
  expect(() => captureDeviceSetupIngressBatch(input, () => {})).toThrow(); expect(get).not.toHaveBeenCalled();
});
it.each([[], new Array(2), [''], ['wire', 1], Object.assign(['wire'], { extra: 'hidden' })])('rejects malformed occurrence sets %#', value => {
  expect(() => captureDeviceSetupIngressBatch(value as string[], () => {})).toThrow();
});
it('rejects symbol and hidden properties rather than copying an alternate input image', () => {
  const symbol = ['wire'], hidden = ['wire']; Object.defineProperty(symbol, Symbol('extra'), { value: 'extra' });
  Object.defineProperty(hidden, 'extra', { value: 'extra' });
  for (const input of [symbol, hidden]) expect(() => captureDeviceSetupIngressBatch(input, () => {})).toThrow();
});
it('bounds occurrence count before consulting indexed descriptors', () => {
  expect(() => captureDeviceSetupIngressBatch(new Array<string>(16385).fill('wire'), () => {})).toThrowError(expect.objectContaining({ reason: 'scope-too-large' }));
  const input = new Array(16385), get = vi.fn(() => 'wire'); Object.defineProperty(input, '0', { get });
  expect(() => captureDeviceSetupIngressBatch(input, () => {})).toThrowError(expect.objectContaining({ reason: 'scope-too-large' }));
  expect(get).not.toHaveBeenCalled();
});
it('bounds individual UTF8 wires even when character count fits', () => {
  expect(() => captureDeviceSetupIngressBatch(['🙂'.repeat(262145)], () => {})).toThrowError(expect.objectContaining({ reason: 'scope-too-large' }));
});
it('charges duplicate occurrences before selection against the whole 8MiB bound', () => {
  const wire = 'x'.repeat(1024 * 1024);
  expect(captureDeviceSetupIngressBatch(new Array<string>(8).fill(wire), () => {}).bytes).toBe(8 * 1024 * 1024);
  expect(() => captureDeviceSetupIngressBatch(new Array<string>(9).fill(wire), () => {})).toThrowError(expect.objectContaining({ reason: 'scope-too-large' }));
});
it('preserves a falsy retirement failure through capture', () => {
  let calls = 0, failure: unknown = Symbol('unset');
  try { captureDeviceSetupIngressBatch(['wire'], () => { if (++calls === 5) throw 0; }); } catch (error) { failure = error; }
  expect(failure).toBe(0);
});
