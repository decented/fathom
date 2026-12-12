import { type BackShell, backTarget } from './back-target';

/** The two things the page asks of the phone about Back (platform/android/back.ts). */
export interface BackBridge {
  setEnabled(enabled: boolean): Promise<void>;
  /** Listens for a hardware Back press that the phone handed to the page; resolves to the function that stops listening. */
  onPress(handler: () => void): Promise<() => void>;
}

/** A modal dialog that is open: closing it is what its Cancel button or Escape does. */
export interface OpenDialog {
  close(): void;
}

export interface BackControl {
  /** Tells the phone whether Back is ours, if that changed since it was last told. Call on every navigation and every change of what the layout shows. */
  sync(): void;
  stop(): void;
}

/**
 * Hardware Back, web side (docs/android-trial.md, "Hardware Back"). The phone takes Back only while `backTarget` says the screen has a parent; the page switches that on and off as the screen changes, so the lock, the picker, the handover cover, the
 * device set-up frame and Today leave the app (or show the system's own animation) as Android does without us. A press the phone hands over is answered from what is showing at that moment: the same navigation as a tap on a link to the parent, replacing
 * the entry, so the screens' own leave rules apply; if there is no parent after all (the state changed between the last sync and the press) Back is given back to the phone, and the next press is Android's.
 * While a modal dialog is open Back is ours whatever the screen is (Today included), and a press closes the topmost dialog as its Cancel or Escape would and does nothing else; when it has closed, whether Back is ours is worked out again from the screen.
 */
export function createBackControl(deps: { bridge: BackBridge; read(): { url: URL; shell: BackShell }; go(href: string): void; openDialog?(): OpenDialog | null }): BackControl {
  const { bridge, read, go, openDialog } = deps;
  let told: boolean | null = false; // the phone starts with Back not ours; null: the last call failed, so what it holds is unknown
  let usable = true;
  let stopped = false;
  let stopListening: (() => void) | null = null;
  let chain: Promise<void> = Promise.resolve(); // the calls to the phone go one at a time, in order
  const queue = (fn: () => Promise<void>): void => { chain = chain.then(fn).catch(() => undefined); };
  const send = async (enabled: boolean): Promise<void> => {
    if (told === enabled) return;
    told = enabled;
    try { await bridge.setEnabled(enabled); } catch { told = null; }
  };
  const target = (): string | null => { const { url, shell } = read(); return backTarget(url, shell); };
  const wanted = (): boolean => (openDialog?.() ?? null) !== null || target() !== null;

  const listening = bridge.onPress(() => {
    if (stopped) return;
    const dialog = openDialog?.() ?? null;
    if (dialog !== null) {
      dialog.close();
      // The dialog is gone (or still there, if it kept itself open): say what Back is now.
      queue(() => send(wanted()));
      return;
    }
    const to = target();
    if (to === null) queue(() => send(false));
    else go(to);
  }).then((off) => { if (stopped) off(); else stopListening = off; }).catch(() => { usable = false; });

  return {
    sync() {
      // Back is switched on only once the press can be heard, and from what is showing when the call is made.
      if (!stopped) queue(async () => { await listening; if (usable && !stopped) await send(wanted()); });
    },
    stop() {
      stopped = true;
      stopListening?.();
      queue(() => send(false));
    },
  };
}
