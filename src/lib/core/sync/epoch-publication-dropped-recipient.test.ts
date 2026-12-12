import { afterEach, expect, test } from 'vitest';
import { prepareWrapOriginFixture } from '../../../../test/fixtures/wrap-origin';
import type { SessionOutbox } from './outbox-session';

// The epoch lane's `superseded` answer is only for this device's wrap of an older record head. A recipient that is no longer bound while the head stays
// the same must still be answered `recipient-not-ready` (epoch-publication.ts, the recipient match), never `superseded`: the head did not move.
const fixtures: Awaited<ReturnType<typeof prepareWrapOriginFixture>>[] = [];
afterEach(async () => { for (const h of fixtures.splice(0)) await h.close(); });

test('a recipient device removed with the record head unchanged is still `recipient-not-ready`, not `superseded`', async () => {
  const h = await prepareWrapOriginFixture(); fixtures.push(h);
  const port = h.core.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id, options = { expectedRecord: h.head, wrapId: h.epochRow.id, endpoint };
  expect(await port.inspectEpochPublication(options)).toMatchObject({ kind: 'current-epoch-evidence', recipient: h.s.fx.devices.dadPhone.pubkey });
  const received = await h.core.receive([h.s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0')]);
  expect(received.dropped).toEqual([]);
  expect(h.core.snapshot()!.ledger.devices.get(h.s.fx.devices.dadPhone.pubkey)!.cut).not.toBeNull();
  expect(h.core.snapshot()!.ledger.record.eventId).toBe(h.head);
  expect(await port.inspectEpochPublication(options)).toEqual({ kind: 'refused', reason: 'recipient-not-ready' });
  expect(await port.prepareEpochPublication(options)).toEqual({ kind: 'refused', reason: 'recipient-not-ready' });
});
