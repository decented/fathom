import { describe, expect, it } from 'vitest';
import { mediaConsentVersion } from './media-consent-record';

const id = (n: number) => n.toString(16).padStart(64, '0');
const m1 = 'https://media.one.example', m2 = 'https://media.two.example';
const two = (n: number, media: string[]) => ({ eventId: id(n), storage: { mode: 2 as const, relays: ['wss://a.example', 'wss://b.example'], media } });
const one = (n: number) => ({ eventId: id(n), storage: { mode: 1 as const } });

describe('media consent follows the family record (spec 05 §1)', () => {
  it('has no consent in mode 1, with no media server, or before a record', () => {
    expect(mediaConsentVersion([])).toBeNull();
    expect(mediaConsentVersion([one(1)])).toBeNull();
    expect(mediaConsentVersion([two(1, [])])).toBeNull();
  });
  it('is the record version that named the media list', () => {
    expect(mediaConsentVersion([two(1, [m1])])).toBe(id(1));
  });
  it('is kept by later versions that leave the media list alone, whatever its order', () => {
    expect(mediaConsentVersion([one(1), two(2, [m1, m2]), two(3, [m2, m1]), two(4, [m1, m2])])).toBe(id(2));
  });
  it('follows a changed media list to the version that made the change', () => {
    expect(mediaConsentVersion([two(1, [m1]), two(2, [m1]), two(3, [m1, m2]), two(4, [m1, m2])])).toBe(id(3));
  });
  it('starts again after a pass through mode 1 or a version with no media server', () => {
    expect(mediaConsentVersion([two(1, [m1]), one(2), two(3, [m1])])).toBe(id(3));
    expect(mediaConsentVersion([two(1, [m1]), two(2, []), two(3, [m1])])).toBe(id(3));
  });
  it('is lost when the newest version leaves mode 2 or drops the servers', () => {
    expect(mediaConsentVersion([two(1, [m1]), one(2)])).toBeNull();
    expect(mediaConsentVersion([two(1, [m1]), two(2, [])])).toBeNull();
  });
});
