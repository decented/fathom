import type { KeyStore } from '../../src/lib/core';
import type { Environment, EnvEvent, SessionKeyStore, WriterChannel, WriterMessage } from '../../src/lib/app/runtime-ports';

// Fakes for the runtime ports (spec 16 §1: no real timers, no browser). Shared by the runtime and scheduler tests.

export interface FakeEnv extends Environment {
  set(change: { visible?: boolean; online?: boolean }): void;
  emit(e: EnvEvent): void;
  listeners(): number;
}

export function fakeEnv(initial: { visible?: boolean; online?: boolean } = {}): FakeEnv {
  let visible = initial.visible ?? true;
  let online = initial.online ?? true;
  const fns = new Set<(e: EnvEvent) => void>();
  const emit = (e: EnvEvent): void => {
    for (const fn of [...fns]) fn(e);
  };
  return {
    visible: () => visible,
    online: () => online,
    subscribe(fn) {
      fns.add(fn);
      return () => {
        fns.delete(fn);
      };
    },
    emit,
    listeners: () => fns.size,
    set(change) {
      if (change.visible !== undefined && change.visible !== visible) {
        visible = change.visible;
        emit(visible ? 'visible' : 'hidden');
      }
      if (change.online !== undefined && change.online !== online) {
        online = change.online;
        emit(online ? 'online' : 'offline');
      }
    },
  };
}

/** The tabs' shared `BroadcastChannel`: a message reaches every other endpoint, never the sender, a microtask later. */
export function channelHub(): { endpoint(): WriterChannel & { posted: WriterMessage[] } } {
  const endpoints = new Set<{ fns: Set<(m: WriterMessage) => void> }>();
  return {
    endpoint() {
      const me = { fns: new Set<(m: WriterMessage) => void>() };
      endpoints.add(me);
      const posted: WriterMessage[] = [];
      return {
        posted,
        post(m) {
          posted.push(m);
          for (const other of endpoints) {
            if (other === me) continue;
            void Promise.resolve().then(() => {
              for (const fn of [...other.fns]) fn(m);
            });
          }
        },
        subscribe(fn) {
          me.fns.add(fn);
          return () => {
            me.fns.delete(fn);
          };
        },
      };
    },
  };
}

export interface FakeSessionKeys extends SessionKeyStore {
  locksCalled: number;
  /** The next `n` PIN unlocks throw `Busy` (a race with another tab, spec 14 §3). */
  busyNext: number;
  /** `destroy()` was called: the profile's values are gone (the inner store's `clear`, when it has one) and the object is dead. */
  destroyed: boolean;
}

/** A KeyStore that is locked until unlocked: grace mode, or a PIN. While locked, `get`, `put` and `delete` throw `Locked` (spec 14 §3). */
export function sessionKeys(inner: KeyStore, o: { pin?: string } = {}): FakeSessionKeys {
  let locked = true;
  const guard = (): void => {
    if (locked) {
      const e = new Error('the profile is locked');
      e.name = 'Locked';
      throw e;
    }
  };
  const ks: FakeSessionKeys = {
    locksCalled: 0,
    busyNext: 0,
    destroyed: false,
    async get(name) {
      guard();
      return inner.get(name);
    },
    async put(name, value) {
      guard();
      return inner.put(name, value);
    },
    async delete(name) {
      guard();
      return inner.delete(name);
    },
    isLocked: () => locked,
    async unlockGrace() {
      if (o.pin !== undefined) return false;
      locked = false;
      return true;
    },
    async unlockPin(pin) {
      if (ks.busyNext > 0) {
        ks.busyNext--;
        const e = new Error('another tab is changing this profile');
        e.name = 'Busy';
        throw e;
      }
      if (o.pin === undefined || pin !== o.pin) return false;
      locked = false;
      return true;
    },
    lock() {
      locked = true;
      ks.locksCalled++;
    },
    async destroy() {
      // Works while locked, like the real one (keystore.ts `destroy`): rows first, then the object is dead.
      (inner as KeyStore & { clear?(): void }).clear?.();
      ks.destroyed = true;
      locked = true;
    },
  };
  return ks;
}
