import { goto } from '$app/navigation';
import { androidBack } from '../../platform/android/back';
import { openDialogIn } from './back-dialog';
import { type BackControl, createBackControl } from './back-control';
import type { BackShell } from './back-target';

/** Hardware Back on the Android app, started by the layout (loaded only by the Android build). The parent is opened as a tap on a link to it would open it, but replacing the entry: nothing the person left stays in the history for Back to return to. While a dialog is open Back closes it and does nothing else. */
export function startAndroidBack(read: () => { url: URL; shell: BackShell }): BackControl {
  const back = androidBack();
  const openDialog = () => openDialogIn(document);
  const control = createBackControl({
    bridge: {
      setEnabled: (enabled) => back.setBackEnabled({ enabled }),
      onPress: async (handler) => { const handle = await back.addListener('back', handler); return () => void handle.remove(); },
    },
    read,
    go: (href) => void goto(href, { replaceState: true }),
    openDialog,
  });
  // A dialog opening or closing changes what Back is (on Today it is the only time Back is ours), so the phone is told when one does.
  let showing = false;
  const watcher = new MutationObserver(() => {
    const now = openDialog() !== null;
    if (now === showing) return;
    showing = now;
    control.sync();
  });
  watcher.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
  return { sync: () => control.sync(), stop: () => { watcher.disconnect(); control.stop(); } };
}
