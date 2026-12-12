import type { SessionSigner } from '../../app/runtime-ports';
import { signers, type SignerFactory } from '../setup/signers';
import type { createPhysicalRetirement } from './physical-retirement';
import type { createSetupLifecycle, OrdinaryEpoch } from './setup-lifecycle';

type Physical = ReturnType<typeof createPhysicalRetirement>;
type Lifecycle = ReturnType<typeof createSetupLifecycle>;

/** Root decoration for BOTH ordinary browser and test-build signer factories.
 * The browser adapter additionally owns actual SDK work behind its public caps.
 * These closures never enter the private camera/continuation fixed factories. */
export function createOrdinarySigners(life: Lifecycle, resources: Physical) {
  const connections = new Set<{ stop(): Promise<void> }>();
  const bind = (raw: SessionSigner, epoch: OrdinaryEpoch): SessionSigner => {
    const complete = resources.reserve(); let closed = false, actualClose: Promise<void> | null = null;
    const record = { stop(): Promise<void> {
      closed = true;
      if (actualClose) return actualClose;
      let yes!: () => void, no!: (error: unknown) => void;
      actualClose = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void actualClose.catch(() => {});
      try {
        const close = raw.close, actual = close?.call(raw);
        void Promise.resolve(actual).then(() => { connections.delete(record); complete(); yes(); }, error => { connections.delete(record); complete(true, error); no(error); });
      } catch (error) { connections.delete(record); complete(true, error); no(error); }
      return actualClose;
    } };
    connections.add(record);
    const request = <T>(start: () => Promise<T>): Promise<T> => {
      life.assertLive(epoch); if (closed) throw Object.assign(new Error('ordinary signer is closed'), { name: 'SignerUnavailable' });
      return resources.run(() => life.native(epoch, start));
    };
    try {
      const pubkey = life.native(epoch, () => raw.pubkey), scope = life.native(epoch, () => (raw as SessionSigner & { scope?: unknown }).scope), ownCheck = life.native(epoch, () => raw.checkAllowAlways), ownAllow = life.native(epoch, () => raw.allowOneScreen), ownAllowed = life.native(epoch, () => raw.screenAllowed), ownMark = life.native(epoch, () => raw.answeringMark);
      return Object.freeze({ pubkey, ...(scope === undefined ? {} : { scope }),
        ...(ownCheck === undefined ? {} : { checkAllowAlways: () => request(() => ownCheck.call(raw)) }),
        // The Android signer's mark that a person asked (spec 01 §2): plain memory, no call goes out. A connection with none has no such thing.
        ...(ownAllow === undefined ? {} : { allowOneScreen: () => ownAllow.call(raw) }),
        ...(ownAllowed === undefined ? {} : { screenAllowed: () => ownAllowed.call(raw) }),
        // The Android signer's "freshly answering" mark (batch 25, 01 §2): plain memory too. Unlisted here it would be dropped, and the lane would never see it.
        ...(ownMark === undefined ? {} : { answeringMark: () => ownMark.call(raw) }),
        signEvent: template => request(() => { const method = raw.signEvent; return method.call(raw, template); }),
        nip44: Object.freeze({
          encrypt: (peer: string, text: string) => request(() => { const port = raw.nip44, method = port.encrypt; return method.call(port, peer, text); }),
          decrypt: (peer: string, text: string) => request(() => { const port = raw.nip44, method = port.decrypt; return method.call(port, peer, text); }),
        }),
        // Best effort on a deliberate Remove or give-up (spec 01 §2); a signer with no logout has nothing to end.
        logout: () => request(async () => { const method = raw.logout; await method?.call(raw); }),
        // Preserve ordinary repeated-close responsiveness; the separate record
        // and resource slot still retain the original actual close completion.
        close: () => closed ? Promise.resolve() : record.stop(),
      } satisfies SessionSigner);
    } catch (error) { void record.stop().catch(() => {}); throw error; }
  };
  const adopt = async (raw: SessionSigner, epoch: OrdinaryEpoch): Promise<SessionSigner> => {
    const owned = bind(raw, epoch);
    try { life.assertLive(epoch); return owned; }
    catch (error) { try { await owned.close?.(); } catch { /* native resource retains actual cleanup hold */ } throw error; }
  };
  return Object.freeze({
    async factory(epoch: OrdinaryEpoch): Promise<SignerFactory> {
      life.assertLive(epoch); const factory = await signers(); life.assertLive(epoch);
      const nip55 = factory.nip55;
      return {
        ...(nip55 === undefined ? {} : { nip55: {
          status: () => resources.run(() => { life.assertLive(epoch); return life.native(epoch, () => nip55.status()); }),
          pair: (args: Parameters<typeof nip55.pair>[0]) => resources.run(async () => { life.assertLive(epoch); const paired = await life.native(epoch, () => nip55.pair(args)); return { ...paired, signer: await adopt(paired.signer, epoch) }; }),
          connect: (args: Parameters<typeof nip55.connect>[0]) => resources.run(async () => { life.assertLive(epoch); return adopt(await life.native(epoch, () => nip55.connect(args)), epoch); }),
        } }),
        pair: args => resources.run(async () => { life.assertLive(epoch); const paired = await life.native(epoch, () => factory.pair(args)); return { ...paired, signer: await adopt(paired.signer, epoch) }; }),
        pairBunker: args => resources.run(async () => { life.assertLive(epoch); const paired = await life.native(epoch, () => factory.pairBunker(args)); return { ...paired, signer: await adopt(paired.signer, epoch) }; }),
        reconnect: args => resources.run(async () => { life.assertLive(epoch); return adopt(await life.native(epoch, () => factory.reconnect(args)), epoch); }),
        checkAllowAlways: signer => resources.run(() => { life.assertLive(epoch); return life.native(epoch, () => factory.checkAllowAlways(signer)); }),
      };
    },
    async retire(): Promise<void> {
      let failed = false, failure: unknown;
      const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
      await Promise.all([...connections].map(record => record.stop().catch(latch)));
      try { const adapter = await import('../../platform/browser/signer'); await adapter.retireOrdinarySignerConnections(); }
      catch (error) { const complete = resources.reserve(); complete(true, error); latch(error); }
      if (failed) throw failure;
    },
  });
}
