import type { FamilyWorld } from '../fakes/family-world';
import { addChild, familyWorld, SAM } from '../fakes/family-world';
import { type Family, familyOnRelay, type Phone } from './family-on-relay';
import { verifySignedEvent, wireJson } from '../../src/lib/core';
import { ADD_GUARDIAN_FLOW, addGuardianStatus, beginAddGuardian, openInvites, runAddGuardian } from '../../src/lib/app/add-guardian';
import { readSetup, signIn } from '../../src/lib/app/first-run';
import { beginJoin, chooseJoin } from '../../src/lib/app/guardian-join';
import { decodeGuardianInvite, guardianInviteLink } from '../../src/lib/app/guardian-invite-link';
import type { ProfileRow } from '../../src/lib/app/profiles';
import { createRuntime } from '../../src/lib/app/runtime';
import { beginStorageMode, readStorageMode, runStorageMode, STORAGE_MODE_FLOW } from '../../src/lib/app/storage-mode';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { joinCheckAgain } from '../../src/lib/ui/setup/work-view';

// A family that came about in the app, nothing of it made by hand: Mum's first run, "Add a child" for Sam, sync turned on, the invitation, Dad's own first run by its link, and Mum's yes to Dad's space and phone.
// Each parent's app is a whole one of its own, on one relay and one clock. The relay, the signers, the stores and the clock are stand-ins.

const RELAY = 'wss://relay.example';

/** Minutes go by until `check` holds. */
async function when(f: Family, check: () => boolean | Promise<boolean>, what: string, most = 60): Promise<void> {
  for (let t = 0; t < most; t++) { if (await check()) return; await f.pass(1); }
  if (!await check()) throw new Error(`never became true: ${what}`);
}

export async function joinedFamily(cleanup: (() => unknown)[], seed: string) {
  // Only its relay, its clock and the two identities are used: what the made-up family wrote is gone before anybody reads.
  const f = await familyOnRelay(seed); f.relay.events.splice(0); cleanup.push(() => f.close());
  const { mum, dad } = f.sc.fx.people, w = f.w, d = familyWorld({ seed: `${seed} dad`, identity: dad.key, clock: w.clock, outboxEndpoints: browserEndpointCodec });

  async function opened(world: FamilyWorld, id: string): Promise<Phone> {
    const row = (await world.db.profile(id))!, runtime = createRuntime({ ...world.main.ports, loadOutboxTransport: async () => f.relay.transport() as never, monotonic: () => ({ boot: 'one', ms: w.clock.nowMs() }), onError: (e) => void f.errors.push(`${row.name}: ${String(e)}`),
      joinTransport: { readWraps: async ({ person }) => ({ wires: f.relay.events.filter((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === person)).map(wireJson), complete: true, ceiling: false }), sendHello: async ({ wire }) => f.relay.publish(verifySignedEvent(JSON.parse(wire) as unknown)!) } });
    cleanup.push(() => runtime.closeProfile());
    const session = await world.open(runtime, row); session.subscribeSyncStatus(() => undefined);
    // What the app has under way on every open of a guardian's profile (family-host.svelte.ts).
    session.wantListDevices(world.familyPorts); session.wantListGuardianVaults(world.familyPorts);
    return { session, runtime, row, db: world.db, key: { pubkey: row.device } } as unknown as Phone;
  }

  const m = await opened(w, (await w.setUpGuardian(undefined, { lock: false })).id), record = () => m.session.snapshot()!.records.at(-1)!;
  await addChild(w, m.session, 'sam', { ...SAM, profile: undefined }); const sam = w.persona('sam').key.pubkey;
  const on = await m.session.withHost((h) => beginStorageMode(h, { mode: 2, relays: [RELAY], media: [] }, browserEndpointCodec)); if (!on.ok) throw new Error(`sync: ${on.reason}`);
  m.session.addHostPending(STORAGE_MODE_FLOW, (h, s) => runStorageMode(h, w.familyPorts, s)); await when(f, async () => record().storage.mode === 2 && await m.session.withHost((h) => readStorageMode(h.keyStore)) === null, 'sync on');

  w.control.nextPersona = 'sam';
  const adding = await m.session.withHost((h) => beginAddGuardian(h, w.rng, { guardian: dad.pubkey, name: 'Dad', colour: 'blue' })); if (!adding.ok) throw new Error(`invite: ${adding.reason}`);
  m.session.addHostPending(ADD_GUARDIAN_FLOW, (h, s) => runAddGuardian(h, w.familyPorts, s)); await when(f, async () => await m.session.withHost((h) => addGuardianStatus(h)) === null, 'the invitation');
  const [invite] = await m.session.withHost((h) => openInvites(h, w.clock)); if (!invite) throw new Error('no invitation');

  const signed = await signIn(d.signInPorts, { onUri: () => undefined }); if (!signed.ok) throw new Error(`sign-in: ${signed.reason}`); const id = signed.profile.id;
  const begun = await beginJoin({ db: d.db, keyStoreFor: (p) => d.keyStoreFor(p) }, id, decodeGuardianInvite(guardianInviteLink('https://fathom.test', invite))!); if (!begun.ok) throw new Error(`join: ${begun.reason}`);
  const state = async () => readSetup((await d.db.profile(id)) as ProfileRow)?.state, his = await opened(d, id);
  // The screen's own timer looks again while there is nothing to join yet, and while Mum hasn't answered (JoinStep.svelte).
  const reached = (wanted: string, what: string) => when(f, async () => {
    if (await state() === wanted) return true;
    joinCheckAgain(his.session.state().scheduler.waiting.find((x) => x.what === 'first-run')?.detail ?? null, { refreshSetups: () => undefined, recheckWork: (work) => his.session.recheckPending(work) }); return false;
  }, what);
  his.session.wantFirstRun(); await reached('joinFound', 'the family found');
  const chosen = await his.session.withHost((h) => chooseJoin(d.db, h.keyStore, id, { style: 'journal', deviceLabel: 'Dad\'s phone', platform: 'web' })); if (!chosen.ok) throw new Error(`join: ${chosen.reason}`);
  his.session.wantFirstRun(); await reached('done', 'joined');
  await when(f, () => record().devices[dad.pubkey]?.includes(his.key.pubkey) === true, 'Dad\'s phone listed');
  /** Mum has seen nothing yet of what her app asks her from here on; what this returns is her yes to it. */
  const mumAway = (): (() => void) => { let back!: () => void; const seen = new Promise<boolean>((yes) => { back = () => yes(true); }); w.control.confirm = () => seen; return back; };
  return { f, mum: m, dad: his, sam, asked: w.confirms, mumAway, people: { mum: mum.pubkey, dad: dad.pubkey } };
}
