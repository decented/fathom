import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { SignerRejected } from '../../../test/fake-signer';
import { type Family, familyOnRelay, finishRemoval, takes } from '../../../test/fixtures/family-on-relay';
import { beginRemoveDevice, DEVICE_REMOVAL_FLOW, readDeviceRemoval } from './device-removal';

// My Signet refuses the batch that a removal of one's own device waits for (spec 02 §4, 03 §3), whole app: it is asked for again only by a press of "Try again", and one is enough.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

describe('a removal whose batch My Signet refused', { timeout: 600_000 }, () => {
  it.each([['at once', 0], ['two days later, when a batch is due anyway', 48]] as const)('goes on after one press of "Try again" %s, and asks for nothing before it', async (_name, hours) => {
    const f = await familyOnRelay(`batch refused ${hours}`); open.push(f); const mum = await f.phone('mum'), laptop = f.laptop.pubkey, says = { batch: 'yes' as 'yes' | 'no', asked: 0 };
    const signer = mum.signer as unknown as { signEvent(t: { kind: number }): Promise<unknown> }, real = signer.signEvent.bind(signer);
    signer.signEvent = async (t) => { if (t.kind === 4461) { says.asked++; if (says.batch === 'no') throw new SignerRejected('no'); } return real(t); };
    await f.pass(20); const under = () => mum.session.withHost((h) => readDeviceRemoval(h.keyStore)), before = says.asked, waits = () => mum.session.state().scheduler.waiting.filter((x) => x.what === DEVICE_REMOVAL_FLOW).map((x) => `${x.reason} (${x.detail ?? ''})`);
    says.batch = 'no'; expect(await mum.session.withHost((h) => beginRemoveDevice(h, laptop))).toEqual({ ok: true }); await finishRemoval(f, mum, 1);
    for (let n = 0; n < 60 && !waits().some((x) => x.startsWith('signer-refused')); n++) { await f.pass(1); await setTimeout(20); } // what the app loads on first use takes real time
    expect({ waits: waits(), asked: says.asked - before }).toEqual({ waits: ['signer-refused (removal-batch-refused)'], asked: 1 });
    says.batch = 'yes'; for (let h = 0; h < hours; h++) await f.w.clock.advance(3_600_000);
    await f.pass(10); expect({ over: await under() === null, asked: says.asked - before }).toEqual({ over: false, asked: 1 });
    mum.session.retry(); for (let n = 0; n < 30 && await under() !== null; n++) { await f.pass(1); await setTimeout(20); }
    expect({ over: await under() === null, laptop: takes(mum, laptop) }).toEqual({ over: true, laptop: 'removed' });
  });
});
