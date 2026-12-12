import type { Snapshot } from '../../core';
import { childFeatures } from './child-models';
import { modelSettings } from './model-access';

/**
 * Whether this profile can use an AI connection right now (spec 14 §10): one it holds itself (an adult's or guardian's, read for the calendar and the journal), or, for a child, one a guardian has assigned
 * (`childAssignment` copies the guardian's account into the child's own tier only then). Without one Fathom contacts no AI service for this profile, so the mode-1 sentence says nothing of one. A
 * connection in a form this version cannot use (`legacy`) is not one. Any usable connection counts, whatever it points at: the sentence errs towards naming the exception.
 */
export function aiConfigured(snapshot: Snapshot | null, person: string): boolean {
  if (!snapshot) return false;
  return (['event_read', ...childFeatures] as const).some((feature) => modelSettings(snapshot, person, feature).accounts.length > 0);
}
