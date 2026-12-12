import { storeContract, typedOutboxAndBlobMetadataContract } from './contract';
import { memoryStore } from './memory';
import { dbName, META, SCHEMA_VERSION } from './store';
import { describe, expect, it } from 'vitest';

const contracts = (name: string, make: Parameters<typeof storeContract>[1]) => { storeContract(name, make); typedOutboxAndBlobMetadataContract(name, make); };

contracts('memory', async () => memoryStore());

describe('dbName', () => {
  it('is fathom- plus the first 16 hex of the device pubkey (spec 05 §4)', () => {
    expect(dbName('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')).toBe('fathom-0123456789abcdef');
  });
  it('rejects a non-hex key', () => {
    expect(() => dbName('nope')).toThrow();
  });
});

describe('store constants', () => {
  it('has a schema version and distinct meta keys', () => {
    expect(SCHEMA_VERSION).toBe(3);
    expect(new Set(Object.values(META)).size).toBe(Object.values(META).length);
  });
});
