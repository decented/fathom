import { describe, expect, it } from 'vitest';
import { familyMakingKey } from './device-db';
import { memoryDeviceDb } from './device-db-memory';
import { clearFlow, heldDevices, type MakingFlow, noteFlow, readFamilyMaking, settingUpDevices, writeFamilyMaking } from './family-making';

// The plain device setting `family-making:<guardian profile id>` (spec 15 §3 "Family flows under way", 05 §4): kind, step and ids, never names.

const G = 'aa'.repeat(16);
const P1 = '11'.repeat(16);
const P2 = '22'.repeat(16);
const V = '33'.repeat(16);
const SAM = '44'.repeat(32);
const DEV = '55'.repeat(32);
const flow = (o: Partial<MakingFlow> = {}): MakingFlow => ({ kind: 'child-profile', step: 'begun', vault: null, child: SAM, profile: P1, device: null, alone: true, ...o });

describe('family-making', () => {
  it('reads none as an empty list, and records, moves and clears flows by kind and profile', async () => {
    const db = memoryDeviceDb();
    expect(await readFamilyMaking(db, G)).toEqual([]);
    await noteFlow(db, G, flow());
    await noteFlow(db, G, flow({ profile: P2 }));
    await noteFlow(db, G, { kind: 'add-child', step: 'started', vault: V, child: null, profile: null, device: null, alone: false });
    expect(await readFamilyMaking(db, G)).toHaveLength(3);
    await noteFlow(db, G, flow({ step: 'keyed', device: DEV }));
    expect((await readFamilyMaking(db, G))!.find((f) => f.profile === P1)).toMatchObject({ step: 'keyed', device: DEV });
    await noteFlow(db, G, { kind: 'add-child', step: 'recorded', vault: V, child: SAM, profile: null, device: null, alone: false });
    expect((await readFamilyMaking(db, G))!.filter((f) => f.kind === 'add-child')).toHaveLength(1); // one add-a-child at a time
    await clearFlow(db, G, { kind: 'child-profile', profile: P1 });
    expect((await readFamilyMaking(db, G))!.map((f) => f.profile)).toEqual([P2, null]);
    await clearFlow(db, G, { kind: 'add-child' });
    await clearFlow(db, G, { kind: 'child-profile', profile: P2 });
    expect(await db.setting(familyMakingKey(G))).toBeNull(); // nothing under way: no setting
  });

  it('keeps `alone` when a flow moves without saying (the child profile an add-a-child runs stays that)', async () => {
    const db = memoryDeviceDb();
    await noteFlow(db, G, flow({ alone: false }));
    const { alone: _a, ...moved } = flow({ step: 'listed' });
    void _a;
    await noteFlow(db, G, moved);
    expect((await readFamilyMaking(db, G))![0]).toMatchObject({ step: 'listed', alone: false });
  });

  it('serialises writes that interleave at their awaits', async () => {
    const db = memoryDeviceDb();
    await Promise.all([noteFlow(db, G, flow({ profile: P1 })), noteFlow(db, G, flow({ profile: P2 })), noteFlow(db, G, { kind: 'add-child', step: 'started', vault: V, child: null, profile: null, device: null, alone: false })]);
    expect(await readFamilyMaking(db, G)).toHaveLength(3);
  });

  it('holds ids only: no name appears in the stored text', async () => {
    const db = memoryDeviceDb();
    await noteFlow(db, G, flow({ step: 'rowed', device: DEV }));
    const raw = (await db.setting(familyMakingKey(G)))!;
    expect(Object.keys(JSON.parse(raw).flows[0]).sort()).toEqual(['alone', 'child', 'device', 'kind', 'profile', 'step', 'vault']);
  });

  it('reads an unreadable value as null (never as "nothing under way"), a bare profile id too (nothing earlier has shipped), and wipes an unreadable one on a clear', async () => {
    const db = memoryDeviceDb();
    for (const bad of ['{', '[]', '{"v":2,"flows":[]}', '{"v":1,"flows":[{"kind":"other","step":"x","vault":null,"child":null,"profile":null,"device":null,"alone":true}]}', '{"v":1,"flows":[{"kind":"add-child","step":"x","vault":"zz","child":null,"profile":null,"device":null,"alone":false}]}']) {
      await db.putSetting(familyMakingKey(G), bad);
      expect(await readFamilyMaking(db, G), bad).toBeNull();
    }
    await db.putSetting(familyMakingKey(G), P1);
    expect(await readFamilyMaking(db, G)).toBeNull();
    await db.putSetting(familyMakingKey(G), '{');
    await clearFlow(db, G, { kind: 'add-child' });
    expect(await db.setting(familyMakingKey(G))).toBeNull();
  });

  it('names the devices being set up, not a removal\'s', async () => {
    const db = memoryDeviceDb();
    await noteFlow(db, G, flow({ step: 'rowed', device: DEV }));
    await noteFlow(db, G, { kind: 'remove-child', step: 'begun', vault: null, child: null, profile: P2, device: 'e'.repeat(64) });
    expect(settingUpDevices(await readFamilyMaking(db, G))).toEqual([DEV]);
    expect(settingUpDevices(null)).toEqual([]);
    // What a recovery keeps: every profile's device and the ones being set up.
    await db.addProfile({ id: P1, person: SAM, device: 'f'.repeat(64), role: 'child', name: 'Sam', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 });
    expect([...(await heldDevices(db, G))].sort()).toEqual([DEV, 'f'.repeat(64)].sort());
  });

  it('is replaced whole for a new profile id', async () => {
    const db = memoryDeviceDb();
    await noteFlow(db, G, flow());
    await writeFamilyMaking(db, P2, [flow({ step: 'listed' })]);
    await writeFamilyMaking(db, G, []);
    expect(await db.setting(familyMakingKey(G))).toBeNull();
    expect(await readFamilyMaking(db, P2)).toHaveLength(1);
  });
});
