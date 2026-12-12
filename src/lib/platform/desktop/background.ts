import { tauriInvoke } from './vault';

/** The owner's opt-in "Remind me when Fathom is closed", over the desktop shell (spec 14 §5, Desktop; plan M5 task 6; src-tauri/src/background.rs). The shell keeps the choice, the start-at-login entry and
 * the tray; this page only asks. No command takes a path. Only the desktop build loads this module. */

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface BackgroundStatus {
  /** A tray can be seen on this desktop (the appindicator library loads and a StatusNotifierWatcher is on the session bus). */
  readonly available: boolean;
  /** The saved choice. */
  readonly on: boolean;
  /** The start-at-login entry is there and not switched off (Hidden, X-GNOME-Autostart-enabled=false). Only meaningful when `on`: the person can take the entry out of their own Startup Applications. */
  readonly login: boolean;
}

/** The tray menu's two words, in the person's language. The shell checks them like the reminder words and saves them, so a start at login has them. */
export interface TrayWords { readonly open: string; readonly quit: string }

export interface DesktopBackground {
  status(): Promise<BackgroundStatus>;
  /** Turns the choice on (with the tray words) or off. On a desktop with no tray, on is refused with an error named `unavailable`. */
  set(on: boolean, words: TrayWords): Promise<BackgroundStatus>;
}

/** The shell's refusal as an error named by its code (`unavailable`, `invalid`, `failed`). */
function named(reason: unknown): Error {
  return Object.assign(new Error('The desktop shell refused a background change'), { name: typeof reason === 'string' ? reason : 'failed' });
}

function readStatus(value: unknown): BackgroundStatus {
  const status = value as { available?: unknown; on?: unknown; login?: unknown } | null;
  if (!status || typeof status.available !== 'boolean' || typeof status.on !== 'boolean' || typeof status.login !== 'boolean') throw new TypeError('Invalid background status');
  return { available: status.available, on: status.on, login: status.login };
}

export function desktopBackgroundOver(invoke: Invoke): DesktopBackground {
  return {
    async status() { return readStatus(await invoke('background_status').catch((e) => { throw named(e); })); },
    async set(on, words) {
      // Off needs no words; they are sent anyway only when on, so the shell never saves words for a choice that is off.
      const args = on ? { on, words: { open: words.open, quit: words.quit } } : { on };
      return readStatus(await invoke('background_set', args).catch((e) => { throw named(e); }));
    },
  };
}

/** The shell's background choice, or a `NotSupported` error outside the desktop shell. */
export function desktopBackground(win: Window = window): DesktopBackground { return desktopBackgroundOver(tauriInvoke(win)); }
