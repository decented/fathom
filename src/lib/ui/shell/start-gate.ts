// When the layout starts the app (spec 10 §5, 15 §7). The verifier is for anyone, on any device: visiting it opens no device database, no profile, no sync and no
// network, even on a device whose one profile has no lock (which the app would otherwise open at once). So the app starts only the first time the route is anywhere
// else; arriving on the verifier from inside the app leaves the open session as it was (verifying itself still uses no network).

/** Whether this route starts the app: every route but the verifier. */
export function startsApp(pathname: string): boolean {
  return pathname !== '/verify' && !pathname.startsWith('/verify/');
}

/** Calls `start` once, the first time `route` is given a path that starts the app. */
export function appStarter(start: () => void): { route(pathname: string): void; readonly started: boolean } {
  let started = false;
  return {
    route(pathname) {
      if (started || !startsApp(pathname)) return;
      started = true;
      start();
    },
    get started() {
      return started;
    },
  };
}
