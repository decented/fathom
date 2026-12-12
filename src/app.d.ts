// See https://svelte.dev/docs/kit/types#app.d.ts
declare global {
  namespace App {
    interface PageState {
      calendarSave?: string;
      calendarFrom?: string | null;
      calendarShare?: string;
      /** A community event to copy into the family calendar (spec 09 §13): the follow and the event's key (a hash of its address). With `owner` and `item`, the family event copied from it, to review a change. No event text. */
      communityCopy?: { follow: string; event: string; owner?: string; item?: string };
    }
  }
  /** The app's version, from package.json at build time (vite.config.ts `define`). Settings, About shows it. */
  const __APP_VERSION__: string;
  /** Names one build, shared by the host and its ciphertext worker: derived from the source commit and the build settings, or the build time for uncommitted work (scripts/build-identity.mjs). */
  const __SYNC_BUILD__: string;
  /** The commit the build was made from (`-dirty` after it for uncommitted work), '' when unknown (vite.config.ts `define`, scripts/build-identity.mjs). About shows it. */
  const __SOURCE_COMMIT__: string;
}

export {};
