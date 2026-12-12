import type { OpenDialog } from './back-control';

/** The part of a `<dialog>` element that Back needs (so it can be tested without a page). */
export interface DialogLike {
  dispatchEvent(event: Event): boolean;
  close(): void;
}
export interface DialogRoot {
  querySelectorAll(selector: string): ArrayLike<DialogLike>;
}

/**
 * The modal dialog showing now, if any (every dialog in the app is a native `<dialog>` opened with `showModal`). Of several it is the last in the page, the one opened last. Closing it does what Escape does: the dialog gets its
 * `cancel` event, which a dialog can refuse, and then closes, so its own handler (Cancel, decline, hide) runs as it does for Escape.
 */
export function openDialogIn(root: DialogRoot): OpenDialog | null {
  const all = root.querySelectorAll('dialog[open]');
  const top = all.length > 0 ? all[all.length - 1]! : null;
  if (top === null) return null;
  return { close: () => { if (top.dispatchEvent(new Event('cancel', { cancelable: true }))) top.close(); } };
}
