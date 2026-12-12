// A connection asked to make way for a newer one (spec 14 §7: a tab whose database a newer tab upgrades saves its drafts and asks to be reloaded).

/** How long a connection waits for its owner's `onVersionChange` before it closes anyway: the newer tab's upgrade must not wait on a stuck save. */
export const VERSION_CHANGE_GRACE_MS = 5000;

/** Tells the owner a newer connection wants the database, waits (a little) for it to save what it has, then closes. Never throws. */
export async function stepAside(db: IDBDatabase, notify: (() => void | Promise<void>) | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (notify) await Promise.race([Promise.resolve().then(notify), new Promise((resolve) => (timer = setTimeout(resolve, VERSION_CHANGE_GRACE_MS)))]);
  } catch {
    // The connection closes whatever the notice did.
  } finally {
    clearTimeout(timer);
    db.close();
  }
}
