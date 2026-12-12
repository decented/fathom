import type { Snapshot } from '../../core';
import { shell } from '../shell/shell.svelte';

// The open profile's snapshot as Svelte state (the shell keeps the session; its snapshot changes on every commit and across the
// read-only to writer swap, spec 05 §4). Call it while a component initialises.

export function liveSnapshot(): { readonly value: Snapshot | null } {
  let snap = $state.raw<Snapshot | null>(null);
  $effect(() => {
    const session = shell.snap.session;
    snap = session?.snapshot() ?? null;
    if (session === null) return;
    return session.subscribeSnapshot((s) => (snap = s));
  });
  return {
    get value() {
      return snap;
    },
  };
}
