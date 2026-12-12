import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export const calendarShare = registerPlugin<{
  open(input: { session: string }): Promise<void>;
  close(input: { session: string }): Promise<void>;
  pending(input: { session: string }): Promise<{ id?: string }>;
  discard(input: { session: string; id: string }): Promise<void>;
  take(input: { session: string; id: string }): Promise<{ mime: string; text?: string; bytes?: string }>;
  addListener(event: 'changed', listener: () => void): Promise<PluginListenerHandle>;
}>('FathomCapture');

const sessions = new WeakMap<object, string>();

/** Native sees an ephemeral token for this unlock, with no profile or person identifiers. */
export function shareSession(owner: object): string {
  let token = sessions.get(owner);
  if (!token) {
    token = crypto.randomUUID();
    sessions.set(owner, token);
  }
  return token;
}
