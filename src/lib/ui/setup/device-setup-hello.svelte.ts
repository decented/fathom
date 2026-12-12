import type { Timers } from '../../app/runtime-ports';
import { helloThrew } from './device-setup-held';

/** What the hello's send needs from the screen, read afresh at each try. */
export interface HelloSendPorts {
  controller: {
    transferHello(reference: { profile: string; reservation: string }): Promise<{ kind: string; reason?: string }>;
    readonly initialState: { readonly dialogue?: unknown } | null;
    readonly state: { readonly phase: string };
  };
  profile: string; reservation?: string; timers: Timers;
}

/**
 * The pending screen's hello send (Spec 06 §5 (a)). A busy refusal while another command settles is tried again after 250 ms, up to the given number of tries, for as long as the words
 * show. `pending` is true from the first try until the send has finished or given up, the 250 ms gaps between tries included, so a button gated on it cannot be enabled in a gap and
 * disabled again a moment later, where a press would be lost. `busy` is only while a try is in flight. `stop` (the screen closing) ends any wait and clears both.
 */
export function createHelloSend(ports: () => HelloSendPorts) {
  let busy = $state(false), pending = $state(false), failed = $state(false), keychain = $state(false), stopped = false, cancel = (): void => {};
  const send = async (tries: number): Promise<void> => {
    const { controller, profile, reservation, timers } = ports();
    if (!reservation || stopped) return;
    pending = true; busy = true; failed = false; keychain = false;
    let again = false;
    try {
      const result = await controller.transferHello({ profile, reservation });
      if (stopped) return;
      if (result.kind === 'refused' && result.reason === 'busy' && tries > 1 && controller.initialState?.dialogue) { cancel = timers.schedule(250, () => void send(tries - 1)); again = true; return; }
      if (result.kind === 'refused') failed = result.reason !== 'cancelled';
    } catch (error) { if (stopped) return; const threw = helloThrew(error, controller.state.phase); failed = threw.failed; keychain = threw.keychain; }
    finally { busy = false; if (!again) pending = false; }
  };
  return {
    get busy() { return busy; }, get pending() { return pending; }, get failed() { return failed; }, get keychain() { return keychain; },
    send,
    stop(): void { stopped = true; cancel(); busy = false; pending = false; },
  };
}
