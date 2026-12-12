import type { MessageId } from '../t';

// A message that must outlive a remount: choosing a style repaints the whole app (`{#key shell.painted}`, plan Task 12), so "Saved" is kept here (module
// scope) and read by the screen that comes back. Cleared when read once.
class Flash {
  message = $state<MessageId | null>(null);
  set(message: MessageId): void {
    this.message = message;
  }
  clear(): void {
    this.message = null;
  }
}
export const flash = new Flash();
