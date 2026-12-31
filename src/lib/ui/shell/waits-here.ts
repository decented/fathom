import type { Snapshot } from '../../core';
import { shell } from './shell.svelte';
import { type Waits, waitsFor } from './waits-line';

/** `waitsFor` for the open profile, for the frame and for a page that would say there is nothing at all. */
export const waitsHere = (snapshot: Snapshot | null): Waits | null => waitsFor(snapshot, shell.snap.profile, shell.finishingRestore);
