/** Spec 02 §3, the existing device after the words match: prepares every batch, then sends, with no more presses. `step` is called with each new prepared state, which a command
 * publishes before it counts as finished, so the next one waits for `settled`. Stops, reporting it, when preparation stops moving or a step fails. */
export function sourceCarriesOn(ports: {
  settled(): Promise<void>;
  /** What is left to prepare now, null when the screen is no longer on this step. */
  pending(): number | null;
  prepare(): unknown; send(): unknown; canSend(): boolean;
  stalled(): void; failed(): void;
}) {
  let last: number | null = null, seen: object | null = null, sendStarted = false;
  const prepare = async (before: number): Promise<void> => {
    try {
      await ports.settled();
      await ports.prepare();
      await ports.settled();
      const now = ports.pending();
      if (now !== null && now >= before) ports.stalled();
    } catch { ports.failed(); }
  };
  const send = async (): Promise<void> => { sendStarted = true; try { await ports.send(); } catch { ports.failed(); } };
  return {
    step(staged: { readonly pending: number } | null): void {
      if (staged === null || staged === seen) return;
      seen = staged;
      if (staged.pending > 0) {
        if (last !== null && staged.pending >= last) { ports.stalled(); return; }
        last = staged.pending; void prepare(staged.pending);
      } else if (ports.canSend() && !sendStarted) void send();
    },
    /** The person pressed to carry on after a stall. */
    again(): void { const now = ports.pending(); last = null; if (now !== null) { last = now; void prepare(now); } },
  };
}
