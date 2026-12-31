/**
 * One thing shared to the app, while it is being fetched. The capture screen shows that it is on its way and offers nothing else to begin meanwhile, so a slow one can't
 * replace what the person typed; `stop` gives up on it, and what arrives after that is dropped.
 */
export class ShareIntake {
  pending = $state(false);
  /** How the last one ended, for the screen to say once. Null before the first, and again while another is on its way. */
  ended = $state<'arrived' | 'failed' | 'stopped' | null>(null);
  #turn = 0;

  stop(): void {
    this.#turn++;
    if (this.pending) this.ended = 'stopped';
    this.pending = false;
  }

  async accept<T>(fetch: () => Promise<T>, apply: (value: T) => unknown, failed: () => void): Promise<void> {
    const turn = ++this.#turn;
    this.pending = true;
    this.ended = null;
    let ended: 'arrived' | 'failed' = 'arrived';
    try {
      const value = await fetch();
      if (turn === this.#turn) await apply(value);
    } catch {
      ended = 'failed';
      if (turn === this.#turn) failed();
    } finally {
      if (turn === this.#turn) {
        this.ended = ended;
        this.pending = false;
      }
    }
  }
}
