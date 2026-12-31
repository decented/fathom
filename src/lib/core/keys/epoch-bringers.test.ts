import { describe, expect, it } from 'vitest';
import { BRINGERS_PER_KEY, HELD_PER_DEVICE, HELD_PER_TIER, NO_BRINGERS, readBringers, broughtBy, type EpochBringers } from './epoch-bringers';
import { holdMessage, noteBringer, writeBringers } from './epoch-bringers-note';

const id = (n: number, tail = '0'): string => n.toString(16).padStart(63, '0') + tail, KEY = 'aa'.repeat(32), OTHER = 'bb'.repeat(32);
const noted = (from: EpochBringers['from']): EpochBringers => ({ from, held: [] });

describe('who brought each key', () => {
  it('names every device that sent the very key, starts afresh with another key, and keeps the mark of a set-up while the key stays', () => {
    let from = noteBringer({}, 'e1-00000001', KEY, id(1), { setUp: true });
    from = noteBringer(from, 'e1-00000001', KEY, id(2), { setUp: false }); from = noteBringer(from, 'e1-00000001', KEY, id(2), { setUp: false });
    expect(broughtBy(noted(from), 'e1-00000001', KEY)).toMatchObject({ devices: [id(1), id(2)], setUp: true });
    expect(broughtBy(noted(from), 'e1-00000001', OTHER)).toBeNull();
    from = noteBringer(from, 'e1-00000001', OTHER, id(3), { setUp: false });
    expect(broughtBy(noted(from), 'e1-00000001', OTHER)).toMatchObject({ devices: [id(3)], setUp: false });
  });
  it('has room for a few: one that doesn\'t count any more goes first', () => {
    let from: EpochBringers['from'] = {};
    for (let n = 0; n < BRINGERS_PER_KEY; n++) from = noteBringer(from, 'e1-00000001', KEY, id(n), { setUp: false });
    const gone = noteBringer(from, 'e1-00000001', KEY, id(100), { setUp: false, counts: (device) => device !== id(3) })['e1-00000001']!.devices;
    expect(gone).toHaveLength(BRINGERS_PER_KEY); expect(gone).not.toContain(id(3)); expect(gone).toContain(id(100));
  });
  it('is read back as written, with every place used', () => {
    let from: EpochBringers['from'] = {};
    for (let epoch = 1; epoch <= 512; epoch++) for (let n = 0; n < BRINGERS_PER_KEY; n++) from = noteBringer(from, `e${999_999_000 + epoch}-00000001`, KEY, id(n), { setUp: n === 0 });
    let value = noted(from); for (let n = 0; n < HELD_PER_TIER; n++) value = holdMessage(value, { id: id(n, 'f'), device: id(n), beside: n % 2 === 0 }, () => true);
    expect(readBringers(writeBringers(value))).toEqual(value);
  });
  it('says nothing where the item can\'t be read', () => {
    for (const raw of [null, new Uint8Array([1]), new TextEncoder().encode('{"v":1,"from":{},"held":[]}'), new TextEncoder().encode(`{"v":2,"devices":[],"from":{"e1-00000001":["${KEY}",[0],0]},"held":[]}`)]) expect(readBringers(raw)).toEqual(NO_BRINGERS);
  });
});

describe('the messages kept', () => {
  it('are the newest few of each device, whether it counts now or not', () => {
    let value = NO_BRINGERS; const other = { id: id(1, 'a'), device: id(1), beside: true };
    value = holdMessage(value, other, () => true);
    for (let n = 0; n < HELD_PER_DEVICE + 3; n++) value = holdMessage(value, { id: id(n, 'b'), device: id(2), beside: false }, (device) => device === id(1));
    expect(value.held).toHaveLength(HELD_PER_DEVICE + 1); expect(value.held[0]).toEqual(other); expect(value.held[1]!.id).toBe(id(3, 'b'));
  });
  it('those of devices that don\'t count go before the others once a tier\'s room is used up', () => {
    let value = NO_BRINGERS; const counts = (device: string): boolean => device === id(0);
    for (let n = 0; n <= HELD_PER_TIER; n++) value = holdMessage(value, { id: id(n, 'c'), device: id(n), beside: true }, counts);
    expect(value.held).toHaveLength(HELD_PER_TIER); expect(value.held[0]!.device).toBe(id(0)); expect(value.held.some((held) => held.device === id(1))).toBe(false);
  });
});
