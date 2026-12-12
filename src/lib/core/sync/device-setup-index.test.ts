import { describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { assembleDeviceSetupIndex, buildDeviceSetupIndexWires, deviceSetupPacketDigest, type DeviceSetupIndexPart } from './device-setup-index';
import { openDeviceSetupMessage } from './device-setup-message';
import { deviceSetupAuth } from './device-setup-auth';
import { verifyEvent } from 'nostr-tools/pure';

// Spec 02 §3, 06 §5 (e) (M4 task 6): the setup packet's index (ids of every packet wire, in order, tied by their digest) and the new device's own AUTH.
const f = makeFixtureFamily(), source = f.devices.mumPhone, target = f.devices.dadPhone, other = f.devices.samPhone;
const NOW = 1800000000, check = () => {};
const id = (n: number) => n.toString(16).padStart(64, '0');
const wire = (n: number) => JSON.stringify({ id: id(n) });
const build = (wires: readonly string[], seed = 'index') => buildDeviceSetupIndexWires({ device: source, recipient: target.pubkey, wires,
  rng: insecureSeededRng('setup-index-' + seed), clock: fixedClock(NOW), scope: new OpeningScope(), check });
const open = (built: string, device = target): DeviceSetupIndexPart => {
  const opened = openDeviceSetupMessage(built, device, new OpeningScope(), check);
  if (opened.kind !== 'index') throw Error('not an index');
  expect(opened.sender).toBe(source.pubkey);
  return { packet: opened.packet, part: opened.part, parts: opened.parts, ids: opened.ids, at: opened.inner.created_at };
};

describe('setup packet index', () => {
  it('names every wire id in order across parts, and only the new device opens it', () => {
    const wires = Array.from({ length: 1901 }, (_, n) => wire(n + 1)), built = build(wires);
    expect(built).toHaveLength(3);
    const parts = built.map(value => open(value));
    expect(parts.map(part => [part.part, part.parts, part.ids.length])).toEqual([[0, 3, 900], [1, 3, 900], [2, 3, 101]]);
    expect(new Set(parts.map(part => part.packet))).toEqual(new Set([deviceSetupPacketDigest(wires.map((_, n) => id(n + 1)))]));
    expect(assembleDeviceSetupIndex([...parts].reverse())).toEqual(wires.map((_, n) => id(n + 1)));
    expect(() => openDeviceSetupMessage(built[0]!, other, new OpeningScope(), check)).toThrow();
  });
  it('assembles nothing from an incomplete or tampered packet, and the newest complete one of several', () => {
    const one = build([wire(1), wire(2)]).map(value => open(value));
    const parts = build(Array.from({ length: 901 }, (_, n) => wire(n + 1))).map(value => open(value));
    expect(assembleDeviceSetupIndex(parts.slice(1))).toBeNull();
    expect(assembleDeviceSetupIndex([{ ...one[0]!, ids: [id(2), id(1)] }])).toBeNull();
    const newer = { ...one[0]!, at: NOW + 10 };
    expect(assembleDeviceSetupIndex([...parts, newer])).toEqual([id(1), id(2)]);
    expect(assembleDeviceSetupIndex([...parts, { ...one[0]!, at: NOW - 10 }])).toHaveLength(901);
  });
  it('refuses an empty packet, a repeated id or a wire that is not an event', () => {
    expect(() => build([])).toThrow(); expect(() => build([wire(1), wire(1)])).toThrow(); expect(() => build(['{"id":"x"}'])).toThrow();
  });
});

describe('new device setup AUTH', () => {
  it('signs only a NIP-42 AUTH for the given relay and challenge with the device key', async () => {
    const auth = deviceSetupAuth(target, () => NOW), signal = new AbortController().signal;
    const result = await auth({ endpoint: 'wss://relay.example', challenge: 'c1' }, signal);
    expect(result.kind).toBe('signed');
    const event = JSON.parse((result as { eventWire: string }).eventWire);
    expect(verifyEvent(event)).toBe(true);
    expect(event).toMatchObject({ kind: 22242, pubkey: target.pubkey, created_at: NOW, content: '', tags: [['relay', 'wss://relay.example'], ['challenge', 'c1']] });
  });
  it('refuses a bad challenge, endpoint, clock or a cancelled request', async () => {
    const signal = new AbortController().signal, cancelled = AbortSignal.abort();
    expect(await deviceSetupAuth(target, () => NOW)({ endpoint: 'wss://r.example', challenge: '' }, signal)).toMatchObject({ kind: 'unavailable' });
    expect(await deviceSetupAuth(target, () => NOW)({ endpoint: 'wss://r.example', challenge: 'x'.repeat(1025) }, signal)).toMatchObject({ kind: 'unavailable' });
    expect(await deviceSetupAuth(target, () => NOW)({ endpoint: 'https://r.example', challenge: 'c' }, signal)).toMatchObject({ kind: 'unavailable' });
    expect(await deviceSetupAuth(target, () => -1)({ endpoint: 'wss://r.example', challenge: 'c' }, signal)).toMatchObject({ kind: 'unavailable' });
    expect(await deviceSetupAuth(target, () => NOW)({ endpoint: 'wss://r.example', challenge: 'c' }, cancelled)).toMatchObject({ kind: 'unavailable', reason: 'cancelled' });
  });
});
